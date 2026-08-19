# Runbook de despliegue

Todo esto se ejecuta **en la Raspberry Pi**, desde la carpeta del repositorio.

## Qué hay y dónde

| Ruta | Qué es | ¿En Git? |
|---|---|---|
| `.env` | `BIND_ADDRESS`, `PUERTO`, `PUID`, `PGID`, `TZ`. Lo genera `install.sh`. | No |
| `data/pmd.sqlite` (+ `-wal`, `-shm`) | **Todos** los datos: sesiones, historial y plantillas. | No |
| `backups/data-<fecha>` | Copia automática antes de cada despliegue. Se conservan 10. | No |
| `data-fallida-<fecha>` | La base que se rechazó en un rollback. Se conserva para revisarla. | No |
| `.deploy.lock` | Fichero de bloqueo (`flock`). Impide dos despliegues a la vez. | No |

## Requisitos

- `git`, `docker`, `docker compose`, `tailscale` y `flock`.
- Docker utilizable **sin sudo** por tu usuario (`sudo usermod -aG docker $USER` y volver a
  entrar). Si no, todos los scripts fallarán en la comprobación previa.
- `tailscale ip -4` tiene que devolver una IPv4.

## Primera instalación

```bash
git clone https://github.com/Pablomg02/pmd-pomodoro.git
cd pmd-pomodoro
./scripts/install.sh
```

Si el 3000 ya está ocupado en la Pi —lo está, lo usa `pabloverso-web`— se elige otro puerto:

```bash
PUERTO=3100 ./scripts/install.sh
```

Queda escrito en `.env`, así que `deploy.sh` lo respeta después sin tener que repetirlo. Solo
cambia el lado del anfitrión: dentro del contenedor la aplicación escucha siempre en el 3000, y
por eso el healthcheck no depende de esto.

Lo que hace, por orden:

1. Toma el bloqueo `flock` sobre `.deploy.lock`.
2. Comprueba que es un repositorio Git, que Docker responde y que `compose.yaml` es válido.
3. **Se niega a seguir si ya hay un contenedor o si ya existe `data/pmd.sqlite`.** Para actualizar
   está `deploy.sh`; este script solo instala desde cero.
4. Lee `tailscale ip -4` y valida la dirección (rechaza `0.0.0.0` y `127.0.0.1`).
5. Escribe `.env` con `umask 077`. Si ya existe, comprueba que su `BIND_ADDRESS` coincide con la
   IP actual de Tailscale y falla si no —normalmente significa que la Pi cambió de dirección.
6. Crea `data/` y `backups/`, construye la imagen y arranca.
7. Sondea el healthcheck cada 5 s hasta 120 s. Si no llega a `healthy`, vuelca los últimos 100
   registros, para la aplicación y sale con error.

## Actualizar

```bash
./scripts/deploy.sh
```

1. Bloqueo, comprobaciones previas y **exige el árbol de trabajo limpio** y una rama con upstream.
2. Anota el commit actual y el id y la etiqueta de la imagen en marcha (hacen falta para el
   rollback).
3. `git pull --ff-only`. Si no hay commits nuevos, termina sin tocar nada.
4. **Construye antes de parar nada.** Si la versión nueva ni siquiera construye, el servicio no
   llega a interrumpirse.
5. Para la aplicación y copia `data/` a `backups/data-<fecha>`. Se para primero a propósito:
   copiar un SQLite en WAL mientras se escribe puede dar una base rota.
6. Arranca la nueva versión y espera al healthcheck.
7. Si algo falla, hace **rollback** (abajo). Si todo va bien, rota las copias dejando las 10 más
   recientes.

La única ventana de caída es entre el paso 5 y el 7: unos segundos.

Opciones:

- `--check`: comprueba que la aplicación está en marcha y saludable, sin modificar nada.
- `--no-pull`: reconstruye y despliega el commit local, sin consultar GitHub.

## Rollback automático

Si la versión nueva no llega a `healthy`:

1. Para la aplicación y aparta el `data/` sospechoso a `data-fallida-<fecha>`.
2. Restaura la copia recién hecha.
3. Vuelve al commit anterior y reconstruye —o, si el commit no había cambiado, reetiqueta la
   imagen anterior.
4. Arranca y vuelve a comprobar la salud.
5. Vuelve a la rama original y dice claramente si el rollback quedó completo o a medias.

Si dice **ROLLBACK INCOMPLETO**, no sigas tocando: la copia buena sigue en `backups/`.

> ⚠️ Un rollback restaura un `data/` anterior a la copia. Una sesión creada *después* del respaldo
> se perdería. Es un compromiso aceptado, pero conviene saberlo.

## Qué prueba y qué no prueba el healthcheck

`/api/salud` hace un `SELECT 1` contra la base, así que `healthy` significa «el proceso escucha
**y** la base está abierta y migrada». No dice nada sobre si la interfaz funciona: eso se
comprueba abriendo la página.

## Sobre la base de datos

- SQLite mediante `node:sqlite`, con `journal_mode = WAL`, `foreign_keys = ON` y
  `busy_timeout = 5000`.
- Las migraciones están escritas en `src/db.mjs` (`MIGRACIONES`) y se registran en la tabla
  `migraciones_esquema`. Cada una va en su transacción.
- **El arranque aborta** si la base viene de un código más nuevo, o si una versión de migración se
  renumeró o se reutilizó. Es preferible no arrancar a escribir sobre un esquema que no se
  entiende.

### Empezar con la base en blanco

Es el único caso en el que **no** debes usar `deploy.sh`:

```bash
docker compose stop app
cp -a data "backups/data-antes-de-borrar-$(date +%Y%m%d-%H%M%S)"
rm -f data/pmd.sqlite data/pmd.sqlite-wal data/pmd.sqlite-shm   # los tres, no solo el primero
docker compose start app
```

## Dónde se puede construir la imagen

Aquí **no** aplica la restricción de `pabloverso-web`, que obligaba a construir en la propia
Raspberry porque `better-sqlite3` es un módulo nativo y Next solo empaquetaba el binario de la
arquitectura donde se construía. Con `node:sqlite` no hay binario que copiar: va dentro del propio
ejecutable de Node.

Lo que sí sigue existiendo es la arquitectura de la imagen: `node:24-bookworm-slim` es
multiarquitectura y `docker build` elige la del anfitrión, así que una imagen hecha en un portátil
x86 no corre en `linux/arm64`. En la práctica:

- **Lo normal:** `git pull` + build en la Pi. Ahora tarda segundos, porque no hay `npm install`
  ni compilación.
- **Desde el portátil:** `docker buildx build --platform linux/arm64`.
- **Plan B sin Docker:** al no haber dependencias, `node src/server.mjs` funciona tal cual bajo
  una unidad de `systemd`. Es la vía de recuperación si Docker se estropea.

## HTTPS (opcional)

Por HTTP plano la página **no es un contexto seguro**, y las APIs del navegador que lo exigen no
están disponibles. Hoy no hace falta ninguna: la aplicación funciona entera por HTTP. Si en algún
momento se quisieran, por ejemplo, notificaciones del navegador, Tailscale puede poner HTTPS
delante con un certificado del propio tailnet:

```bash
sudo tailscale serve --bg 3000     # https://<nombre>.<tailnet>.ts.net
```

Eso deja la aplicación escuchando igual en `127.0.0.1:3000`; conviene entonces cambiar
`BIND_ADDRESS` a `127.0.0.1` para no publicarla también en claro.

## La hora de la Raspberry

Una Pi sin RTC ajusta la hora por NTP al arrancar y puede pegar un salto de horas. El cliente se
sincroniza con el reloj del servidor (toda respuesta lleva `ahoraMs`) y el contador nunca se pinta
hacia atrás, pero conviene tener `systemd-timesyncd` activo:

```bash
timedatectl status
sudo systemctl enable --now systemd-timesyncd
```

## Chuleta

```bash
./scripts/deploy.sh --check          # ¿está todo bien?
docker compose logs -f app           # registros en vivo
docker compose ps                    # estado y salud
docker compose restart app           # reiniciar sin desplegar
curl http://127.0.0.1:"${PUERTO:-3000}"/api/salud   # comprobar a mano
```
