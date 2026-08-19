# Convenciones de PMD-Pomodoro

## Reglas duras

- **Cero dependencias.** Ni de ejecución ni de desarrollo. Si algo hace falta, se escribe o no se
  hace. Es lo que permite que la imagen se construya en segundos en una Raspberry y que no haya
  nada que auditar ni actualizar.
- **Todo en español**: interfaz, comentarios, mensajes de error y nombres de variables y ficheros.
- **Nada de `innerHTML` con datos del usuario.** Solo `textContent`, `createElement` y `value`.
- El código de `compartido/` no puede importar nada ni tocar el DOM ni `node:*`: lo cargan los
  dos lados.

## Dónde va cada cosa

- `compartido/linea-temporal.mjs` — planes, fases y el eje virtual. **Toda** la lógica de tiempo
  vive aquí, y aquí es donde hay que probarla.
- `compartido/ambiente.mjs` — qué notas suenan y cuándo, y la generación del ruido marrón. Sin
  Web Audio, para que se pueda medir con `node:test`: la pendiente de 6 dB/octava, el filtrado de
  agudos y la ausencia de costura en el bucle son propiedades comprobadas, no impresiones.
- `src/db.mjs` — todo el SQL. Ningún otro fichero escribe consultas.
- `publico/js/audio.mjs` — la conversión de eventos a osciladores.

## El modelo de tiempo

Nadie cuenta el tiempo; se recalcula desde el reloj de pared. Si te ves escribiendo
`restante -= dt`, párate: el diseño entero está para no tener que hacer eso.

El avance automático de fase **no habla con el servidor**. Solo lo hacen las acciones explícitas
del usuario (crear, pausar, reanudar, saltar, terminar, descartar y la checklist).

## Audio en segundo plano

- Nunca `AudioContext.suspend()` para silenciar: se baja el bus maestro a 0. Suspenderlo le
  quitaría a la pestaña su condición de reproductor, que es justo lo que impide que el navegador
  la congele.
- **No conectes el bus maestro a `ctx.destination`** salvo como respaldo. La salida buena es el
  `MediaStream` que reproduce el `<audio id="salida-audio">`: es lo que da foco de sonido en
  Android. Si lo cambias, el sonido se cortará al bloquear la pantalla del móvil.
- La ventana de agendado se amplía al ocultar la pestaña. No la reduzcas «porque sobra»: es lo
  único que sostiene el audio si el sistema congela la página.
- Nada arranca ni para de golpe: todo lleva fundido. Y el elemento `<audio>` no se pausa hasta que
  el fundido ha terminado, o lo cortaría en seco.
- Nada se agenda con `setTimeout`: solo con instantes absolutos de `AudioContext.currentTime`.
- `rellenar()` tiene que seguir siendo idempotente. Es lo que permite llamarla desde cualquier
  disparador sin duplicar notas.

## Pruebas

`npm test` (o `node --test tests/*.test.mjs`). Lo que hay que probar de verdad es la lógica pura:
`tests/linea-temporal.test.mjs` y `tests/ambiente.test.mjs`. Las vistas se mantienen finas
justamente para no necesitar un DOM falso.
