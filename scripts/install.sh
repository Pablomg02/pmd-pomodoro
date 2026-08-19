#!/usr/bin/env bash

set -Eeuo pipefail

readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly PROJECT_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
readonly HEALTH_TIMEOUT_SECONDS=120
readonly DB_FILE="pmd.sqlite"
# El puerto del anfitrión. Se puede fijar por entorno si el 3000 ya está ocupado:
#   PUERTO=3100 ./scripts/install.sh
PUERTO="${PUERTO:-3000}"
readonly PUERTO

usage() {
  cat <<'EOF'
Uso: ./scripts/install.sh

Prepara y arranca PMD-Pomodoro por primera vez en la Raspberry Pi.
Si el puerto 3000 ya está ocupado: PUERTO=3100 ./scripts/install.sh
La IP se obtiene de Tailscale y la aplicación no se expone en otras interfaces.
EOF
}

log() {
  printf '\n==> %s\n' "$1"
}

fail() {
  printf '\nERROR: %s\n' "$1" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "No se encuentra el comando '$1'."
}

read_env_value() {
  local requested_key="$1"
  local key=""
  local value=""

  while IFS='=' read -r key value; do
    if [[ "$key" == "$requested_key" ]]; then
      value="${value%$'\r'}"
      value="${value#\"}"
      value="${value%\"}"
      printf '%s' "$value"
      return 0
    fi
  done < "$PROJECT_DIR/.env"

  return 1
}

wait_for_healthy_app() {
  local elapsed=0
  local container_id=""
  local status=""

  while (( elapsed < HEALTH_TIMEOUT_SECONDS )); do
    container_id="$(docker compose ps -q app 2>/dev/null || true)"
    if [[ -n "$container_id" ]]; then
      status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_id" 2>/dev/null || true)"
      case "$status" in
        healthy)
          return 0
          ;;
        exited|dead)
          return 1
          ;;
      esac
    fi

    sleep 5
    elapsed=$((elapsed + 5))
  done

  return 1
}

if (( $# > 0 )); then
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      fail "Este instalador no acepta la opción: $1"
      ;;
  esac
fi

require_command git
require_command docker
require_command tailscale
require_command flock

[[ "$PUERTO" =~ ^[0-9]+$ ]] && (( PUERTO >= 1 && PUERTO <= 65535 )) || \
  fail "PUERTO no es un puerto válido: $PUERTO"

cd "$PROJECT_DIR"
exec 9>"$PROJECT_DIR/.deploy.lock"
flock -n 9 || fail "Ya hay una instalación o despliegue en curso."

log "Comprobaciones previas"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || fail "Esta carpeta no es un repositorio Git."
docker info >/dev/null 2>&1 || fail "Docker no está disponible para este usuario."
docker compose version >/dev/null 2>&1 || fail "Docker Compose no está disponible."

existing_container="$(docker compose ps -q --all app 2>/dev/null || true)"
[[ -z "$existing_container" ]] || \
  fail "Ya existe un contenedor de PMD-Pomodoro. Usa ./scripts/deploy.sh para actualizarlo."

[[ ! -f "$PROJECT_DIR/data/$DB_FILE" ]] || \
  fail "Ya existe una base de datos. No se sobrescribirá; revisa deploy.md para recuperarla."

mapfile -t tailscale_addresses < <(tailscale ip -4)
[[ ${#tailscale_addresses[@]} -gt 0 ]] || fail "Tailscale no ha proporcionado ninguna IPv4."
readonly TAILSCALE_ADDRESS="${tailscale_addresses[0]}"

[[ "$TAILSCALE_ADDRESS" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || \
  fail "Tailscale ha devuelto una dirección inesperada: $TAILSCALE_ADDRESS"
[[ "$TAILSCALE_ADDRESS" != "0.0.0.0" && "$TAILSCALE_ADDRESS" != "127.0.0.1" ]] || \
  fail "La dirección de Tailscale no es válida para el despliegue."

if [[ -f "$PROJECT_DIR/.env" ]]; then
  configured_address="$(read_env_value BIND_ADDRESS || true)"
  [[ -n "$configured_address" ]] || fail ".env no contiene BIND_ADDRESS."
  [[ "$configured_address" == "$TAILSCALE_ADDRESS" ]] || \
    fail ".env usa $configured_address, pero la IP actual de Tailscale es $TAILSCALE_ADDRESS."
  configured_port="$(read_env_value PUERTO || true)"
  if [[ -z "$configured_port" ]]; then
    # Un .env escrito a mano, o creado por una versión anterior de este script, puede no tener
    # PUERTO. Hay que añadirlo: si no, deploy.sh volvería al 3000 en la siguiente actualización
    # aunque la instalación funcionase.
    printf 'PUERTO=%s\n' "$PUERTO" >> "$PROJECT_DIR/.env"
    log "Se conserva el .env existente y se le añade PUERTO=$PUERTO"
  elif [[ "$configured_port" != "$PUERTO" ]]; then
    fail ".env usa el puerto $configured_port, pero se ha pedido el $PUERTO. Edítalo o bórralo."
  else
    log "Se conserva el archivo .env existente"
  fi
else
  log "Creando .env para la interfaz de Tailscale $TAILSCALE_ADDRESS"
  umask 077
  {
    printf '# Generado por scripts/install.sh\n'
    printf 'BIND_ADDRESS=%s\n' "$TAILSCALE_ADDRESS"
    printf 'PUERTO=%s\n' "$PUERTO"
    printf 'PUID=%s\n' "$(id -u)"
    printf 'PGID=%s\n' "$(id -g)"
    printf 'TZ=%s\n' "$(cat /etc/timezone 2>/dev/null || echo Europe/Madrid)"
  } > "$PROJECT_DIR/.env"
fi

# Mejor descubrir ahora que el puerto está pillado que después de construir la imagen y con el
# contenedor a medio crear, que es un estado del que hay que salir a mano con `docker compose down`.
if (exec 3<>"/dev/tcp/$TAILSCALE_ADDRESS/$PUERTO") 2>/dev/null; then
  # El descriptor se abre y se cierra dentro del subshell: aquí no hay nada que cerrar, y un
  # `exec 3>&-` sobre un descriptor que no existe es justo el tipo de orden que, con `set -e`,
  # puede tumbar el script sin decir una palabra.
  fail "El puerto $PUERTO ya está ocupado en $TAILSCALE_ADDRESS. Elige otro: PUERTO=3100 ./scripts/install.sh"
fi

mkdir -p "$PROJECT_DIR/data" "$PROJECT_DIR/backups"
[[ -w "$PROJECT_DIR/data" ]] || fail "El usuario actual no puede escribir en data/."
docker compose config --quiet || fail "La configuración de Docker Compose no es válida."

log "Construyendo la aplicación"
docker compose build

log "Arrancando PMD-Pomodoro por primera vez"
if ! docker compose up -d; then
  docker compose logs --tail=100 app >&2 || true
  fail "No se pudo arrancar la aplicación."
fi

log "Esperando el healthcheck durante un máximo de ${HEALTH_TIMEOUT_SECONDS}s"
if ! wait_for_healthy_app; then
  docker compose logs --tail=100 app >&2 || true
  docker compose stop app >/dev/null 2>&1 || true
  fail "La aplicación no ha superado el healthcheck y se ha detenido."
fi

docker compose ps
log "Instalación completada"
printf 'Abre http://%s:%s desde un dispositivo conectado a tu tailnet.\n' "$TAILSCALE_ADDRESS" "$PUERTO"
printf 'Para futuras versiones ejecuta: ./scripts/deploy.sh\n'
