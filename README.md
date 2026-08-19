# PMD-Pomodoro

Pomodoro personal, pensado para vivir en una Raspberry Pi y verse solo desde mi tailnet de
Tailscale. Configuras los turnos, apuntas lo que quieres hacer, y durante la sesión solo hay un
contador, la lista y música de fondo.

![sin capturas todavía](#)

## Qué hace

- **Configurador con dos pestañas.** *Básico* pide trabajo, descanso y repeticiones. *Avanzado*
  deja montar la lista de fases a mano, con nombres libres («trabajo duro», «descanso largo»).
  Básico no es otra cosa: es un generador de lo que Avanzado edita, y por eso la vista previa del
  plan se enseña en las dos.
- **Plantillas con nombre**, para no reconstruir la misma configuración cada tarde.
- **Checklist** que vive en las tres etapas: la escribes al configurar, la marcas y la editas
  durante la sesión, y todavía puedes retocarla en la pantalla de resumen antes de guardarla.
- **Contador exacto en segundo plano.** El tiempo se calcula siempre desde el reloj de pared, así
  que puedes minimizar, cambiar de pestaña o suspender el portátil y al volver la cuenta cuadra.
- **La sesión sobrevive a cerrar la pestaña.** El servidor guarda dónde ibas; al volver a entrar
  te pregunta si reanudar, guardarla o descartarla.
- **Música, ruido marrón y alarma.** La música ambiental está portada del menú de
  [paso-cero](https://github.com/Pablomg02/paso-cero) y suena aunque la pestaña esté de fondo. El
  ruido marrón se genera aparte, con su propio volumen, y va filtrado por arriba para que no
  resulte áspero. Al cambiar de fase avisa una alarma corta. Los tres deslizadores están ya en el
  configurador, con un botón para probar el sonido antes de empezar y otro para tocar la alarma
  suelta, que si no habría que esperar a un cambio de fase para saber cómo suena.
- **Todo entra y sale con fundido.** Nada arranca ni se corta de golpe.
- **Historial por días**, con los minutos trabajados de cada día y una gráfica de las últimas
  tres semanas.

## Cómo funciona por dentro

Cero dependencias: `node:http` y `node:sqlite` en el servidor, HTML/CSS/JS a pelo en el
navegador. No hay `npm install`, no hay paso de compilación y no hay ningún módulo nativo.

La pieza central es `compartido/linea-temporal.mjs`, que cargan **igual el servidor y el
navegador** (uno por ruta relativa, el otro como `/compartido/linea-temporal.mjs`). Una sola
implementación, y las pruebas de `node:test` prueban exactamente el código que corre en el
navegador.

### El modelo de tiempo

Nadie cuenta el tiempo. Se guardan cuatro anclas y la posición en la sesión es una función del
reloj:

```
transcurrido(ahora) = (ahora − iniciadaEn) − pausaAcumuladaMs − pausaViva + desfaseMs
```

Eso da un eje virtual que el plan parte en fases. De ahí salen, gratis, todas las propiedades que
se querían:

- **Pausar** no necesita ningún temporizador: `pausaViva` crece al mismo ritmo que el reloj, así
  que `transcurrido` se queda literalmente congelado.
- **Saltar de fase** es adelantar el reloj virtual justo lo que quedaba. No toca el plan ni
  reescribe nada.
- **Las transiciones de fase no son eventos que nadie tenga que registrar**, son la partición del
  eje. Si la pestaña estuvo cerrada seis horas y pasaron nueve cambios de fase, el estado sale
  correcto de un solo recorrido del plan.

Como saltar «regala» tiempo virtual que no se vivió, se lleva aparte `desfaseTrabajoMs`: el
historial nunca cuenta como trabajado un minuto que no se trabajó.

### El audio

El principio es que **JS decide qué va a sonar y el hilo de audio decide cuándo**. Todo se agenda
con instantes absolutos de `AudioContext.currentTime`, que es inmune a que el navegador estrangule
los temporizadores de una pestaña oculta (Chrome llega a un despertar por minuto).

- Un planificador con **90 s de ventana** rellenado cada 20 s desde un worker. Aunque se pierdan
  dos latidos seguidos quedan 30 s de margen, y `rellenar()` es idempotente, así que la llaman
  también el `visibilitychange`, el bucle del contador y cada acción del usuario.
- La **alarma se agenda por adelantado**: una vez llamado `start(t)`, el sonido ya está en el
  grafo y suena en el instante exacto aunque el hilo de JS esté congelado.
- **Silenciar baja el bus maestro a cero, nunca suspende el contexto.** Suspenderlo le quitaría a
  la pestaña su condición de reproductor, que es lo que la protege de que el navegador la congele.
- **La salida no va a `ctx.destination`**, sino a un `MediaStream` que reproduce un `<audio>` de
  verdad. Un `AudioContext` a secas no le dice al sistema que la página es un reproductor: en
  Android, al bloquear la pantalla, se le retira el foco de sonido y la música se corta. Con un
  elemento `<audio>` la página obtiene el foco, sale en la notificación del sistema y sobrevive a
  irse a segundo plano. Si el elemento no arranca, se cae con red a la ruta directa.
- **Media Session**: la notificación del sistema muestra la fase en curso y su botón de pausa
  pausa el pomodoro, no solo la música. Sin eso, pausar desde la pantalla de bloqueo dejaría las
  dos cosas descoordinadas.

## Navegadores

Está pensado para **Firefox**, en Ubuntu, Windows y Android.

| | Contador | Música y alarma de fondo |
|---|---|---|
| Pestaña en segundo plano (escritorio) | Exacto | Sí |
| Ventana minimizada u ordenador suspendido | Exacto al volver | Sí |
| Pestaña cerrada y reabierta | Exacto, retoma | — |
| Android, cambiando de aplicación o con la pantalla bloqueada | Exacto al volver | Sí, mientras el sistema mantenga el foco de sonido |

El contador nunca depende de temporizadores: se recalcula desde el reloj de pared, así que da
igual cuánto estrangule el navegador la pestaña. El audio sí, y por eso hay dos redes: todo se
agenda con instantes absolutos del reloj de la tarjeta de sonido —lo que ya está en el grafo suena
aunque no se ejecute ni una línea de JS—, y al ocultar la pestaña se amplía la ventana de 90 s a
**300 s**, por si el sistema congela la página.

> **Con el sonido silenciado, la garantía es menor.** Una pestaña que no emite audio sí puede
> acabar congelada, y entonces la alarma no sonará. El contador seguirá siendo exacto al volver.

La página se sirve por HTTP plano dentro de la tailnet, así que **no es un contexto seguro** y
las APIs que lo exigen no están disponibles (`crypto.randomUUID` cae a un respaldo propio, y las
notificaciones del navegador quedan descartadas). Si algún día hicieran falta, `tailscale serve`
puede poner HTTPS delante con un certificado del tailnet.

## En local

```bash
node src/server.mjs        # http://localhost:3000
npm test                   # node --test, sin dependencias
```

Requiere Node 24 o superior (en la 22 también funciona, avisando de que `node:sqlite` es
experimental). La base se crea sola en `data/pmd.sqlite`.

## En la Raspberry Pi

```bash
git clone https://github.com/Pablomg02/pmd-pomodoro.git
cd pmd-pomodoro
./scripts/install.sh
```

El instalador lee `tailscale ip -4`, escribe el `.env`, construye la imagen y espera al
healthcheck. Publica el puerto **solo** en la dirección de Tailscale. Para actualizar:

```bash
./scripts/deploy.sh          # git pull, build, copia de datos, healthcheck y rollback si falla
./scripts/deploy.sh --check  # solo comprobar que todo está listo
```

El runbook completo está en [deploy.md](deploy.md).

## Copias de seguridad

Los datos son un único fichero, `data/pmd.sqlite` (más sus `-wal` y `-shm`). `deploy.sh` hace una
copia en `backups/` antes de cada despliegue y conserva las diez últimas.

Para una copia a mano, **con el contenedor parado** (copiar un SQLite en WAL mientras se escribe
puede dar una base rota):

```bash
docker compose stop app
cp -a data "backups/data-$(date +%Y%m%d-%H%M%S)"
docker compose start app
```

## Seguridad

No hay autenticación, a propósito: la frontera es la tailnet. **No publiques este puerto en el
router ni lo ates a `0.0.0.0`.** Aun así el servidor valida todo lo que entra (topes de longitud,
cuerpos de 64 KB como máximo), sirve con una `Content-Security-Policy` estricta y nunca pinta
texto del usuario con `innerHTML`.

## Licencia

GPL-3.0-or-later.
