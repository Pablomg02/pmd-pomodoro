#!/usr/bin/env bash

set -Eeuo pipefail

readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly PROJECT_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
readonly HEALTH_TIMEOUT_SECONDS=120
readonly COPIAS_A_CONSERVAR=10

CHECK_ONLY=false
PULL_CHANGES=true
APP_WAS_STOPPED=false
NEW_APP_STARTED=false
ORIGINAL_BRANCH=""
PREVIOUS_IMAGE_ID=""
PREVIOUS_IMAGE_REF=""

usage() {
  cat <<'EOF'
Uso: ./scripts/deploy.sh [opción]

Opciones:
  --check     Comprueba que la Raspberry está lista sin modificar nada.
  --no-pull   Reconstruye y despliega el commit local sin consultar GitHub.
  -h, --help  Muestra esta ayuda.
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

restore_service_after_signal() {
  printf '\nDespliegue interrumpido.\n' >&2
  if [[ "$APP_WAS_STOPPED" == true && "$NEW_APP_STARTED" == false ]]; then
    printf 'Intentando arrancar de nuevo la versión anterior...\n' >&2
    docker compose start app >/dev/null 2>&1 || true
  fi
  exit 130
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

# En una tarjeta SD las copias sin límite acaban llenándola.
rotar_copias() {
  local sobrantes=()
  mapfile -t sobrantes < <(
    find "$PROJECT_DIR/backups" -maxdepth 1 -type d -name 'data-*' -printf '%f\n' 2>/dev/null \
      | sort -r | tail -n "+$((COPIAS_A_CONSERVAR + 1))"
  )
  local nombre=""
  for nombre in "${sobrantes[@]}"; do
    [[ -n "$nombre" ]] || continue
    rm -rf -- "$PROJECT_DIR/backups/$nombre"
    printf 'Copia antigua eliminada: %s\n' "$nombre"
  done
}

rollback() {
  local previous_commit="$1"
  local backup_path="$2"
  local failed_data_path="$3"
  local deployed_commit="$4"
  local rollback_ok=true

  log "La nueva versión no está saludable; iniciando rollback"
  docker compose logs --tail=100 app >&2 || true
  docker compose stop app >/dev/null 2>&1 || true

  if [[ -d "$PROJECT_DIR/data" ]]; then
    if ! mv "$PROJECT_DIR/data" "$failed_data_path"; then
      printf 'No se pudo conservar la base fallida en %s.\n' "$failed_data_path" >&2
      rollback_ok=false
    fi
  fi

  if [[ "$rollback_ok" == true ]] && ! cp -a "$backup_path" "$PROJECT_DIR/data"; then
    printf 'No se pudo restaurar la copia %s.\n' "$backup_path" >&2
    rollback_ok=false
  fi

  if [[ "$rollback_ok" == true && "$previous_commit" != "$deployed_commit" ]]; then
    if ! git checkout --detach "$previous_commit" >/dev/null 2>&1; then
      printf 'No se pudo recuperar el commit anterior %s.\n' "$previous_commit" >&2
      rollback_ok=false
    elif ! docker compose build; then
      printf 'No se pudo reconstruir la versión anterior.\n' >&2
      rollback_ok=false
    fi
  elif [[ "$rollback_ok" == true ]]; then
    if [[ -z "$PREVIOUS_IMAGE_ID" || -z "$PREVIOUS_IMAGE_REF" ]]; then
      printf 'No se pudo identificar la imagen Docker anterior.\n' >&2
      rollback_ok=false
    elif ! docker image tag "$PREVIOUS_IMAGE_ID" "$PREVIOUS_IMAGE_REF"; then
      printf 'No se pudo restaurar la etiqueta de la imagen Docker anterior.\n' >&2
      rollback_ok=false
    fi
  fi

  if [[ "$rollback_ok" == true ]]; then
    if ! docker compose up -d --no-build --force-recreate; then
      printf 'No se pudo arrancar la versión anterior.\n' >&2
      rollback_ok=false
    elif ! wait_for_healthy_app; then
      printf 'La versión anterior tampoco ha superado el healthcheck.\n' >&2
      rollback_ok=false
    fi
  fi

  if [[ -n "$ORIGINAL_BRANCH" ]]; then
    git checkout "$ORIGINAL_BRANCH" >/dev/null 2>&1 || true
  fi

  if [[ "$rollback_ok" == true ]]; then
    printf '\nRollback completado. La aplicación vuelve a ejecutar %s.\n' "$previous_commit" >&2
    printf 'La base rechazada se conserva en %s.\n' "$failed_data_path" >&2
  else
    printf '\nROLLBACK INCOMPLETO. No hagas más cambios y revisa los mensajes anteriores.\n' >&2
    printf 'La copia previa sigue disponible en %s.\n' "$backup_path" >&2
  fi

  exit 1
}

while (( $# > 0 )); do
  case "$1" in
    --check)
      CHECK_ONLY=true
      ;;
    --no-pull)
      PULL_CHANGES=false
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      fail "Opción desconocida: $1"
      ;;
  esac
  shift
done

require_command git
require_command docker
require_command flock

cd "$PROJECT_DIR"
exec 9>"$PROJECT_DIR/.deploy.lock"
flock -n 9 || fail "Ya hay otro despliegue en curso."
trap restore_service_after_signal INT TERM

log "Comprobaciones previas"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || fail "Esta carpeta no es un repositorio Git."
docker info >/dev/null 2>&1 || fail "Docker no está disponible para este usuario."
docker compose version >/dev/null 2>&1 || fail "Docker Compose no está disponible."
docker compose config --quiet || fail "compose.yaml no es válido."

if [[ -n "$(git status --porcelain --untracked-files=normal)" ]]; then
  git status --short >&2
  fail "El repositorio tiene cambios locales. Guárdalos o descártalos antes de desplegar."
fi

ORIGINAL_BRANCH="$(git symbolic-ref --quiet --short HEAD || true)"
if [[ "$PULL_CHANGES" == true ]]; then
  [[ -n "$ORIGINAL_BRANCH" ]] || fail "El repositorio está en detached HEAD; selecciona la rama de despliegue."
  git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' >/dev/null 2>&1 || \
    fail "La rama '$ORIGINAL_BRANCH' no tiene una rama remota configurada."
fi

printf 'Repositorio: %s\n' "$PROJECT_DIR"
printf 'Commit:      %s\n' "$(git rev-parse --short HEAD)"
printf 'Rama:        %s\n' "${ORIGINAL_BRANCH:-detached HEAD}"
docker compose ps

if [[ "$CHECK_ONLY" == true ]]; then
  check_container_id="$(docker compose ps -q app 2>/dev/null || true)"
  [[ -n "$check_container_id" ]] || fail "La aplicación no está en ejecución."
  check_status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$check_container_id" 2>/dev/null || true)"
  [[ "$check_status" == "healthy" ]] || fail "La aplicación no está saludable: $check_status."
  log "Comprobación terminada: el servidor está listo para desplegar"
  exit 0
fi

readonly PREVIOUS_COMMIT="$(git rev-parse HEAD)"

previous_container_id="$(docker compose ps -q app 2>/dev/null || true)"
[[ -n "$previous_container_id" ]] || \
  fail "La aplicación no está en ejecución. Usa el procedimiento de primera instalación."
PREVIOUS_IMAGE_ID="$(docker inspect --format '{{.Image}}' "$previous_container_id")"
PREVIOUS_IMAGE_REF="$(docker inspect --format '{{.Config.Image}}' "$previous_container_id")"

if [[ "$PULL_CHANGES" == true ]]; then
  log "Descargando cambios de GitHub"
  git pull --ff-only

  readonly NEW_COMMIT="$(git rev-parse HEAD)"
  if [[ "$NEW_COMMIT" == "$PREVIOUS_COMMIT" ]]; then
    log "No hay cambios nuevos; no es necesario desplegar"
    exit 0
  fi
else
  readonly NEW_COMMIT="$PREVIOUS_COMMIT"
fi

# Construir ANTES de parar nada: si la nueva versión ni siquiera compila, el servicio no se
# llega a interrumpir.
log "Construyendo la versión $NEW_COMMIT"
docker compose build

readonly DEPLOY_TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
readonly BACKUP_PATH="$PROJECT_DIR/backups/data-$DEPLOY_TIMESTAMP"
readonly FAILED_DATA_PATH="$PROJECT_DIR/data-fallida-$DEPLOY_TIMESTAMP"

# La copia se hace con el contenedor parado: copiar un SQLite en WAL mientras se escribe puede
# dar una base rota.
log "Deteniendo la aplicación y creando la copia $BACKUP_PATH"
docker compose stop app
APP_WAS_STOPPED=true

if ! mkdir -p "$PROJECT_DIR/backups"; then
  docker compose start app >/dev/null 2>&1 || true
  APP_WAS_STOPPED=false
  fail "No se pudo crear el directorio de copias. La versión anterior se ha vuelto a arrancar."
fi

if ! cp -a "$PROJECT_DIR/data" "$BACKUP_PATH"; then
  docker compose start app >/dev/null 2>&1 || true
  APP_WAS_STOPPED=false
  fail "No se pudo crear la copia. La versión anterior se ha vuelto a arrancar."
fi

log "Arrancando la nueva versión"
if docker compose up -d; then
  NEW_APP_STARTED=true
else
  rollback "$PREVIOUS_COMMIT" "$BACKUP_PATH" "$FAILED_DATA_PATH" "$NEW_COMMIT"
fi

log "Esperando el healthcheck durante un máximo de ${HEALTH_TIMEOUT_SECONDS}s"
if ! wait_for_healthy_app; then
  rollback "$PREVIOUS_COMMIT" "$BACKUP_PATH" "$FAILED_DATA_PATH" "$NEW_COMMIT"
fi

rotar_copias

docker compose ps
log "Despliegue completado: $PREVIOUS_COMMIT -> $NEW_COMMIT"
printf 'Copia anterior: %s\n' "$BACKUP_PATH"
