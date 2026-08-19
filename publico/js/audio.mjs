// Motor de audio. Dos subsistemas que solo comparten la línea temporal: la música ambiental
// (generativa, portada de paso-cero) y la alarma de cambio de fase.
//
// El principio que lo gobierna todo: **JS decide QUÉ va a sonar; el hilo de audio decide CUÁNDO**.
// Absolutamente todo se agenda con instantes absolutos de AudioContext.currentTime, que corre con
// el reloj de la tarjeta de sonido y es inmune a que el navegador estrangule los temporizadores.
import {
  crearPlanificador, generarRuidoMarron, crearAzar, AMBIENTE, ALARMA,
} from "/compartido/ambiente.mjs";
import { limitesPendientes, muroDe, reconstruirLinea } from "/compartido/linea-temporal.mjs";
import { estado, ahora } from "./estado.mjs";

// Cuánto futuro hay siempre agendado, y cada cuánto se intenta rellenar.
//
// Con la pestaña a la vista, 90 s sobran: aunque el navegador estrangule los temporizadores hasta
// un despertar por minuto, quedan 30 s de margen tras perder dos latidos seguidos.
const VENTANA_VISIBLE = 90;
// Oculta es otra historia, sobre todo en el móvil: al salir de la aplicación o bloquear la
// pantalla, el sistema puede congelar la página entera y entonces no hay quien rellene nada. Así
// que justo antes de irse se deja agendado mucho más futuro. Lo que ya está en el grafo suena
// aunque no se ejecute ni una línea de JS.
const VENTANA_OCULTA = 300;
const LATIDO_MS = 20_000;

// Calibración de salida. paso-cero pasaba TODO por un bus de x6.25; al portarlo hay que
// reponer ese factor, y aprovechamos para subir de verdad: la música pica en 0.93 antes del bus,
// así que x24 sobre el 0.025 del ambiente deja el máximo en ~0.60, con margen de sobra hasta el
// recorte. Y es un ambiente casi todo por debajo de 100 Hz, que se oye mucho más flojo de lo que
// dice su amplitud y que los altavoces de portátil recortan por abajo: necesita ese margen.
//
// La alarma va aparte y algo por debajo en amplitud, pero es una tríada en la zona de 200-400 Hz,
// donde el oído es mucho más sensible, así que corta por encima de la música sin esfuerzo.
const GANANCIA_MUSICA = 24;
const GANANCIA_ALARMA = 22;
// El búfer de ruido va normalizado a pico 1, así que esta constante es directamente su pico al
// 100 %. Su RMS es 13 dB menor que el pico (el ruido tiene mucho factor de cresta), de modo que
// 0.8 de pico son unos -14 dBFS reales: suficiente para tapar una conversación de fondo si se
// quiere, sin comerse el margen del limitador salvo en picos sueltos.
const GANANCIA_RUIDO = 0.8;
// Diez segundos en bucle. Del ruido marrón no se percibe la repetición —no tiene rasgos que
// reconocer— y así el búfer no pasa de unos pocos megas.
const SEGUNDOS_RUIDO = 10;

const ALMACEN = {
  musica: "pmd.sonido.musica",
  ruido: "pmd.sonido.ruido",
  alarma: "pmd.sonido.alarma",
  silencio: "pmd.sonido.silencio",
};

let ctx = null;
let buses = null;
let ambiente = null;
let ruido = null;
let temporizadorSalida = null;
let planificador = null;
let worker = null;
let salida = null;                    // { tipo: "elemento" | "directo", elemento? }
let accionesDeMedios = null;
const alarmasAgendadas = new Map();   // virtualMs -> [nodos]
let sesionVigente = null;
let alCambiarDesbloqueo = () => {};

// ---------------------------------------------------------------------------
// Preferencias
// ---------------------------------------------------------------------------

export function cargarPreferencias() {
  const leer = (clave, porDefecto) => {
    const valor = Number(localStorage.getItem(clave));
    return Number.isFinite(valor) && valor >= 0 && valor <= 1 ? valor : porDefecto;
  };
  estado.sonido.volumenMusica = leer(ALMACEN.musica, 0.7);
  estado.sonido.volumenRuido = leer(ALMACEN.ruido, 0);
  estado.sonido.volumenAlarma = leer(ALMACEN.alarma, 0.8);
  estado.sonido.silenciado = localStorage.getItem(ALMACEN.silencio) === "si";
}

function guardarPreferencias() {
  localStorage.setItem(ALMACEN.musica, String(estado.sonido.volumenMusica));
  localStorage.setItem(ALMACEN.ruido, String(estado.sonido.volumenRuido));
  localStorage.setItem(ALMACEN.alarma, String(estado.sonido.volumenAlarma));
  localStorage.setItem(ALMACEN.silencio, estado.sonido.silenciado ? "si" : "no");
}

// ---------------------------------------------------------------------------
// Buses
// ---------------------------------------------------------------------------

function rampa(parametro, valor) {
  const t = ctx.currentTime;
  parametro.cancelScheduledValues(t);
  parametro.setValueAtTime(parametro.value, t);
  // 45 ms: lo justo para que no chasquee, como en paso-cero.
  parametro.linearRampToValueAtTime(valor, t + 0.045);
}

function crearBuses() {
  const maestro = ctx.createGain();
  const musica = ctx.createGain();
  const ruidoBus = ctx.createGain();
  const alarma = ctx.createGain();
  maestro.gain.value = estado.sonido.silenciado ? 0 : 1;
  musica.gain.value = estado.sonido.volumenMusica * GANANCIA_MUSICA;
  ruidoBus.gain.value = estado.sonido.volumenRuido * GANANCIA_RUIDO;
  alarma.gain.value = estado.sonido.volumenAlarma * GANANCIA_ALARMA;
  musica.connect(maestro);
  ruidoBus.connect(maestro);
  alarma.connect(maestro);

  // Red de seguridad, no un efecto. Con los niveles ya altos, una alarma cayendo justo sobre un
  // pico del drone sumaría por encima de 1 y recortaría, que suena a chasquido. El umbral está
  // puesto por encima del pico de la música sola (-2 dB frente a ~-4,4 dB), así que en marcha
  // normal el limitador ni se entera y el drone conserva su envolvente; solo actúa en esa suma.
  // De paso, el pequeño hueco que abre hace que la alarma destaque, que es lo que queremos.
  const limitador = ctx.createDynamicsCompressor();
  limitador.threshold.value = -2;
  limitador.knee.value = 0;
  limitador.ratio.value = 20;
  limitador.attack.value = 0.003;
  limitador.release.value = 0.25;
  maestro.connect(limitador);

  return { maestro, musica, ruido: ruidoBus, alarma, limitador };
}

/**
 * Conecta la salida. La ruta preferida NO es ctx.destination, sino un MediaStream reproducido por
 * un <audio> de verdad de la página.
 *
 * El motivo es el móvil. Un AudioContext colgado de ctx.destination no le dice al sistema que
 * esta página es un reproductor: al salir de la aplicación o bloquear la pantalla, Android le
 * retira el foco de sonido y la música se corta. Un elemento <audio> reproduciendo sí cuenta como
 * reproductor, obtiene el foco, aparece en la notificación del sistema y sobrevive a que la
 * pestaña pase a segundo plano.
 *
 * La latencia extra del MediaStream da igual: aquí no se sincroniza nada con la imagen.
 */
async function conectarSalida() {
  const elemento = document.getElementById("salida-audio");
  if (elemento && typeof ctx.createMediaStreamDestination === "function") {
    let destino = null;
    try {
      destino = ctx.createMediaStreamDestination();
      buses.limitador.connect(destino);
      elemento.srcObject = destino.stream;
      await elemento.play();
      salida = { tipo: "elemento", elemento };
      return;
    } catch {
      // Si el elemento no arranca nos quedaríamos sin ningún sonido, así que se deshace y se
      // vuelve a la ruta directa de siempre.
      try { if (destino) buses.limitador.disconnect(destino); } catch { /* no estaba conectado */ }
      elemento.srcObject = null;
    }
  }
  buses.limitador.connect(ctx.destination);
  salida = { tipo: "directo" };
}

/**
 * Suelta el foco de sonido del sistema, pero **después** del fundido. Pausar el elemento en el
 * acto cortaría en seco el fundido de salida, que es justo lo que no queremos oír.
 */
function soltarSalida(esperaSegundos) {
  clearTimeout(temporizadorSalida);
  temporizadorSalida = setTimeout(() => {
    if (ambiente || ruido) return;          // ha vuelto a arrancar mientras se desvanecía
    if (salida?.tipo === "elemento") salida.elemento.pause();
  }, Math.max(0, esperaSegundos) * 1000 + 120);
}

/**
 * Vuelve a dar salida de sonido: cancela la suelta pendiente y reanuda el elemento si lo habíamos
 * pausado. Todo lo que vaya a sonar tiene que llamar a esto antes de agendar nada.
 */
function despertarSalida() {
  clearTimeout(temporizadorSalida);
  if (salida?.tipo === "elemento" && salida.elemento.paused) {
    salida.elemento.play().catch(() => {});
  }
}

/** Android puede pausar el elemento al quitarnos el foco de sonido; al volver, se reengancha. */
function reengancharSalida() {
  if (salida?.tipo === "elemento" && salida.elemento.paused) {
    salida.elemento.play().catch(() => {});
  }
  rellenar();
}

export function aplicarVolumenes() {
  guardarPreferencias();
  if (!buses) return;
  rampa(buses.maestro.gain, estado.sonido.silenciado ? 0 : 1);
  rampa(buses.musica.gain, estado.sonido.volumenMusica * GANANCIA_MUSICA);
  rampa(buses.ruido.gain, estado.sonido.volumenRuido * GANANCIA_RUIDO);
  // El ruido solo suena mientras hay ambiente, o sea, durante una sesión o una prueba. La
  // condición era solo "el deslizador está por encima de cero", y eso bastaba mientras el
  // contexto de audio no existiera hasta empezar a sonar algo; desde que "Probar la alarma"
  // puede crearlo sin arrancar el ambiente, tocar cualquier deslizador soltaba el ruido de la
  // nada y sin nada que lo parase.
  //
  // El búfer, además, solo se genera cuando de verdad se pide: son unos megas y un rato de CPU
  // que no tiene sentido gastar si nunca se sube el deslizador.
  if (ambiente && estado.sonido.volumenRuido > 0) arrancarRuido();
  else if (estado.sonido.volumenRuido === 0) pararRuido();
  rampa(buses.alarma.gain, estado.sonido.volumenAlarma * GANANCIA_ALARMA);
}

// ---------------------------------------------------------------------------
// Ambiente
// ---------------------------------------------------------------------------

function arrancarAmbiente() {
  if (ambiente) return;
  const t = ctx.currentTime;

  const maestro = ctx.createGain();
  const filtro = ctx.createBiquadFilter();
  const grave = ctx.createOscillator();
  const graveGan = ctx.createGain();
  const aire = ctx.createOscillator();
  const aireGan = ctx.createGain();
  const deriva = ctx.createOscillator();
  const derivaProf = ctx.createGain();

  maestro.gain.setValueAtTime(0.0001, t);
  maestro.gain.exponentialRampToValueAtTime(AMBIENTE.nivelMaestro, t + AMBIENTE.entradaMaestro);

  filtro.type = "lowpass";
  filtro.frequency.value = AMBIENTE.filtro.frecuencia;
  filtro.Q.value = AMBIENTE.filtro.q;

  grave.type = "sine";
  grave.frequency.value = AMBIENTE.drone.frecuencia;
  graveGan.gain.value = AMBIENTE.drone.ganancia;

  aire.type = "triangle";
  aire.frequency.value = AMBIENTE.aire.frecuencia;
  aire.detune.value = AMBIENTE.aire.desafine;
  aireGan.gain.value = AMBIENTE.aire.ganancia;

  // Una deriva lentísima del filtro (un ciclo cada 27 s) da movimiento sin marcar ningún pulso.
  deriva.type = "sine";
  deriva.frequency.value = AMBIENTE.deriva.frecuencia;
  derivaProf.gain.value = AMBIENTE.deriva.profundidad;

  deriva.connect(derivaProf).connect(filtro.frequency);
  grave.connect(graveGan).connect(filtro);
  aire.connect(aireGan).connect(filtro);
  filtro.connect(maestro).connect(buses.musica);
  for (const osc of [grave, aire, deriva]) osc.start(t);

  ambiente = { maestro, filtro, osciladores: [grave, aire, deriva] };
  if (estado.sonido.volumenRuido > 0) arrancarRuido();
  planificador = crearPlanificador({
    semilla: (Math.random() * 2 ** 32) >>> 0,
    inicio: t,
  });
  rellenar();
}

function pararAmbiente() {
  pararRuido();
  if (!ambiente) {
    soltarSalida(AMBIENTE.salidaMaestro);
    return;
  }
  const viejo = ambiente;
  ambiente = null;
  planificador = null;
  const t = ctx.currentTime;
  const fin = t + AMBIENTE.salidaMaestro;
  viejo.maestro.gain.cancelScheduledValues(t);
  viejo.maestro.gain.setValueAtTime(Math.max(0.0001, viejo.maestro.gain.value), t);
  viejo.maestro.gain.exponentialRampToValueAtTime(0.0001, fin);
  for (const osc of viejo.osciladores) osc.stop(fin + 0.03);
  soltarSalida(AMBIENTE.salidaMaestro);
}

/**
 * Arranca el ruido marrón en bucle. Los dos canales son paseos aleatorios independientes: en
 * auriculares eso lo abre y lo hace envolvente en vez de un punto en el centro de la cabeza.
 */
function arrancarRuido() {
  if (ruido || !ctx || ctx.state !== "running") return;

  const muestras = Math.floor(ctx.sampleRate * SEGUNDOS_RUIDO);
  const bufer = ctx.createBuffer(2, muestras, ctx.sampleRate);
  const semilla = (Math.random() * 2 ** 32) >>> 0;
  // La frecuencia de muestreo real importa: de ella dependen los coeficientes del paso bajo que
  // le quita los agudos.
  const opciones = { frecuenciaMuestreo: ctx.sampleRate };
  bufer.copyToChannel(generarRuidoMarron(muestras, crearAzar(semilla), opciones), 0);
  bufer.copyToChannel(
    generarRuidoMarron(muestras, crearAzar((semilla ^ 0x5bf03635) >>> 0), opciones), 1);

  const fuente = ctx.createBufferSource();
  fuente.buffer = bufer;
  fuente.loop = true;

  // Envolvente propia, aparte del deslizador: el ruido entra desvaneciéndose igual que el
  // ambiente, en vez de aparecer de golpe.
  const envolvente = ctx.createGain();
  envolvente.gain.setValueAtTime(0.0001, ctx.currentTime);
  envolvente.gain.exponentialRampToValueAtTime(1, ctx.currentTime + AMBIENTE.entradaMaestro);

  fuente.connect(envolvente).connect(buses.ruido);
  fuente.start();
  ruido = { fuente, envolvente };
}

function pararRuido() {
  if (!ruido) return;
  const { fuente, envolvente } = ruido;
  ruido = null;
  const ahoraCtx = ctx.currentTime;
  const fin = ahoraCtx + AMBIENTE.salidaMaestro;
  envolvente.gain.cancelScheduledValues(ahoraCtx);
  envolvente.gain.setValueAtTime(Math.max(0.0001, envolvente.gain.value), ahoraCtx);
  envolvente.gain.exponentialRampToValueAtTime(0.0001, fin);
  try { fuente.stop(fin + 0.03); } catch { /* ya estaba parado */ }
}

function agendarNota({ inicio, frecuencia, duracion }) {
  const voz = ctx.createOscillator();
  const ganancia = ctx.createGain();
  voz.type = "sine";
  voz.frequency.setValueAtTime(frecuencia, inicio);
  voz.frequency.exponentialRampToValueAtTime(frecuencia * AMBIENTE.nota.deriva, inicio + duracion);
  ganancia.gain.setValueAtTime(0.0001, inicio);
  ganancia.gain.linearRampToValueAtTime(AMBIENTE.nota.nivel, inicio + AMBIENTE.nota.ataque);
  ganancia.gain.setValueAtTime(AMBIENTE.nota.nivel, inicio + duracion * AMBIENTE.nota.sostenido);
  ganancia.gain.exponentialRampToValueAtTime(0.0001, inicio + duracion);
  // La melodía pasa POR el filtro: así queda velada y se funde con el drone.
  voz.connect(ganancia).connect(ambiente.filtro);
  voz.start(inicio);
  voz.stop(inicio + duracion + 0.05);
}

function agendarArmonia({ inicio, base, proporciones, nivel, duracion }) {
  proporciones.forEach((proporcion, i) => {
    const frecuencia = base * proporcion;
    const voz = ctx.createOscillator();
    const ganancia = ctx.createGain();
    voz.type = "sine";
    voz.frequency.setValueAtTime(frecuencia, inicio);
    voz.frequency.exponentialRampToValueAtTime(frecuencia * (0.997 + i * 0.00035), inicio + duracion);
    ganancia.gain.setValueAtTime(0.0001, inicio);
    ganancia.gain.linearRampToValueAtTime(nivel, inicio + AMBIENTE.armonia.ataque + i * 0.1);
    ganancia.gain.setValueAtTime(nivel, inicio + duracion * AMBIENTE.armonia.sostenido);
    ganancia.gain.exponentialRampToValueAtTime(0.0001, inicio + duracion);
    // La armonía RODEA el filtro, para que los destellos agudos se oigan brillantes.
    voz.connect(ganancia).connect(ambiente.maestro);
    voz.start(inicio);
    voz.stop(inicio + duracion + 0.05);
  });
}

// ---------------------------------------------------------------------------
// Alarma
// ---------------------------------------------------------------------------

/** Convierte un instante de reloj de pared al eje del contexto de audio. */
function aEjeAudio(instanteMuroMs) {
  // El cálculo directo siempre vale; solo arrastra el error de la latencia de salida, que son
  // milisegundos.
  const directo = ctx.currentTime + (instanteMuroMs - ahora()) / 1000;

  const marca = ctx.getOutputTimestamp?.();
  if (marca && marca.contextTime > 0 && marca.performanceTime > 0) {
    // getOutputTimestamp da la correspondencia exacta entre los dos relojes. Pero su
    // implementación no es igual de fiable en todos los navegadores, así que solo nos fiamos si
    // el resultado se parece al cálculo directo: más de dos segundos de diferencia significa que
    // algo va mal, y es preferible una alarma unos milisegundos desviada que una a destiempo.
    const muroDeLaMarca = performance.timeOrigin + marca.performanceTime;
    const preciso = marca.contextTime + (instanteMuroMs - muroDeLaMarca) / 1000;
    if (Math.abs(preciso - directo) < 2) return preciso;
  }
  return directo;
}

function agendarAlarma(cuando) {
  const nodos = [];
  ALARMA.frecuencias.forEach((frecuencia, i) => {
    const inicio = cuando + i * ALARMA.separacion;
    const voz = ctx.createOscillator();
    const ganancia = ctx.createGain();
    voz.type = "triangle";
    voz.frequency.setValueAtTime(frecuencia * ALARMA.desafineInicial, inicio);
    voz.frequency.exponentialRampToValueAtTime(frecuencia, inicio + ALARMA.caidaAfinacion);
    const nivel = ALARMA.nivel - i * ALARMA.descuentoPorVoz;
    ganancia.gain.setValueAtTime(0.0001, inicio);
    ganancia.gain.linearRampToValueAtTime(nivel, inicio + 0.012);
    ganancia.gain.exponentialRampToValueAtTime(0.0001, inicio + ALARMA.caida);
    voz.connect(ganancia).connect(buses.alarma);
    voz.start(inicio);
    voz.stop(inicio + ALARMA.caida + 0.05);
    nodos.push(voz);
  });
  return nodos;
}

function cancelarAlarmas() {
  for (const nodos of alarmasAgendadas.values()) {
    for (const nodo of nodos) {
      try { nodo.stop(0); } catch { /* ya había sonado */ }
    }
  }
  alarmasAgendadas.clear();
}

// ---------------------------------------------------------------------------
// El relleno: el corazón del asunto
// ---------------------------------------------------------------------------

/**
 * Agenda todo lo que caiga dentro de la ventana. Es IDEMPOTENTE — los cursores solo avanzan— así
 * que se puede llamar desde cualquier cosa que despierte el hilo sin miedo a duplicar sonidos.
 * Por eso la llaman el latido del worker, el visibilitychange, el bucle de la cuenta atrás y
 * cada acción del usuario: si un disparador falla, otro cubre.
 */
export function rellenar() {
  if (!ctx || ctx.state !== "running") return;

  const ventana = document.hidden ? VENTANA_OCULTA : VENTANA_VISIBLE;

  if (ambiente && planificador) {
    const { notas, armonias } = planificador.eventosHasta(ctx.currentTime + ventana);
    for (const nota of notas) agendarNota(nota);
    for (const armonia of armonias) agendarArmonia(armonia);
  }

  if (!sesionVigente || sesionVigente.pausadaDesde != null) return;

  // Las alarmas de los cambios de fase que caigan dentro de la ventana. Una vez llamado
  // start(t), el sonido ya está en el grafo: sonará en el instante exacto aunque el hilo de JS
  // esté completamente congelado. Es la única forma de que el aviso sea fiable de fondo.
  const linea = reconstruirLinea(sesionVigente, ahora());
  if (linea.desbordada) return;

  const horizonteMuro = ahora() + ventana * 1000;
  for (const limite of limitesPendientes(sesionVigente, linea.transcurridoMs)) {
    if (alarmasAgendadas.has(limite.virtualMs)) continue;
    const instante = muroDe(sesionVigente, limite.virtualMs);
    if (instante > horizonteMuro) break;
    const cuando = aEjeAudio(instante);
    if (cuando < ctx.currentTime) continue;   // ya pasó mientras estábamos dormidos
    alarmasAgendadas.set(limite.virtualMs, agendarAlarma(cuando));
  }
}

// ---------------------------------------------------------------------------
// Media Session: los controles del sistema
// ---------------------------------------------------------------------------

/**
 * Conecta los botones de reproducción del sistema (pantalla de bloqueo, notificación, teclas de
 * medios del teclado) con la pausa del pomodoro. No es un adorno: sin esto, darle a "pausa" en la
 * pantalla de bloqueo callaría la música mientras el pomodoro sigue corriendo, y las dos cosas
 * quedarían descoordinadas.
 */
export function fijarAccionesDeMedios(acciones) {
  accionesDeMedios = acciones;
  if (!navigator.mediaSession?.setActionHandler) return;
  try {
    navigator.mediaSession.setActionHandler("play", () => accionesDeMedios?.reanudar());
    navigator.mediaSession.setActionHandler("pause", () => accionesDeMedios?.pausar());
  } catch { /* el navegador no admite estas acciones */ }
}

/** Refleja la fase en la notificación del sistema: en el móvil se lee sin desbloquear. */
export function actualizarMediaSession(sesion, linea) {
  const medios = navigator.mediaSession;
  if (!medios) return;

  if (!sesion || !linea || linea.desbordada) {
    medios.playbackState = sesion ? "paused" : "none";
    return;
  }
  try {
    medios.metadata = new MediaMetadata({
      title: linea.fase.nombre,
      artist: `Fase ${linea.indice + 1} de ${sesion.plan.length}`,
      album: "PMD-Pomodoro",
    });
  } catch { /* MediaMetadata no disponible */ }
  medios.playbackState = linea.pausada ? "paused" : "playing";
}

// ---------------------------------------------------------------------------
// Ciclo de vida
// ---------------------------------------------------------------------------

export function estaDesbloqueado() {
  return ctx != null && ctx.state === "running";
}

/** Solo se puede llamar desde un gesto del usuario: los navegadores no permiten otra cosa. */
export async function desbloquear() {
  if (!ctx) {
    const Contexto = window.AudioContext || window.webkitAudioContext;
    if (!Contexto) return false;
    ctx = new Contexto();
    buses = crearBuses();
  }
  if (ctx.state === "suspended") {
    try { await ctx.resume(); } catch { return false; }
  }
  // La salida se engancha con el contexto ya en marcha: si se llamase a play() con el contexto
  // suspendido, el elemento arrancaría reproduciendo silencio y el sistema podría no darnos el
  // foco de sonido, que es justo lo que venimos a buscar.
  if (!salida) await conectarSalida();

  const listo = ctx.state === "running";
  estado.sonido.desbloqueado = listo;
  alCambiarDesbloqueo();
  if (listo && sesionVigente) empezarLatido();
  return listo;
}

function empezarLatido() {
  despertarSalida();
  arrancarAmbiente();
  if (!worker) {
    try {
      // Worker clásico a propósito: el fichero no importa nada, así que no hay motivo para
      // depender del soporte de workers-módulo.
      worker = new Worker("/js/reloj-worker.js");
      worker.onmessage = () => rellenar();
    } catch {
      // Sin worker seguimos vivos: quedan el resto de disparadores de rellenar().
      worker = null;
    }
  }
  worker?.postMessage({ tipo: "arrancar", ms: LATIDO_MS });
  rellenar();
}

/** Le dice al motor sobre qué sesión tiene que agendar alarmas. */
export function seguirSesion(sesion) {
  const cambiaLaLinea = !sesion || !sesionVigente
    || sesion.id !== sesionVigente.id
    || sesion.version !== sesionVigente.version;

  sesionVigente = sesion;

  if (cambiaLaLinea) {
    // Pausar, reanudar o saltar mueve todos los límites futuros: las alarmas ya agendadas
    // apuntan a instantes que ya no existen. Si no se cancelasen, al saltar sonaría el aviso de
    // la fase que ya no vas a terminar.
    cancelarAlarmas();
  }

  if (!sesion) {
    pararAmbiente();
    cancelarAlarmas();
    worker?.postMessage({ tipo: "parar" });
    actualizarMediaSession(null, null);
    return;
  }
  actualizarMediaSession(sesion, reconstruirLinea(sesion, ahora()));
  if (estaDesbloqueado()) empezarLatido();
}

/**
 * Arranca el ambiente sin que haya sesión, para poder ajustar el volumen desde el configurador.
 * Si luego se empieza una sesión, la música sigue sonando sin cortarse: arrancarAmbiente() no
 * hace nada si ya está en marcha.
 */
export function arrancarPrueba() {
  if (!estaDesbloqueado()) return false;
  empezarLatido();
  return true;
}

export function pararPrueba() {
  pararAmbiente();
  worker?.postMessage({ tipo: "parar" });
}

/**
 * Toca la alarma una vez, ahora mismo. Es la única de las tres pistas que no se puede ajustar a
 * oído mientras se mueve el deslizador: la música y el ruido están sonando, pero la alarma solo
 * aparece en el cambio de fase, y esperar veinticinco minutos para saber si está muy alta no es
 * forma de ajustarla.
 *
 * No se apunta en alarmasAgendadas a propósito: ese mapa es el registro de los avisos de la
 * sesión, y una prueba no debe contarse allí ni cancelarse al pausar o saltar.
 */
export function probarAlarma() {
  if (!estaDesbloqueado()) return false;
  despertarSalida();
  // Un margen pequeño: si la salida venía pausada, el elemento tarda unos milisegundos en dar
  // muestras y se perdería el ataque de la primera voz.
  const margen = 0.15;
  agendarAlarma(ctx.currentTime + margen);
  // Y se vuelve a soltar la salida cuando la alarma ha terminado, salvo que haya algo sonando:
  // soltarSalida() ya comprueba el ambiente y el ruido antes de pausar nada.
  const cola = ALARMA.separacion * (ALARMA.frecuencias.length - 1) + ALARMA.caida;
  soltarSalida(margen + cola);
  return true;
}

export function haySonidoEnMarcha() {
  return ambiente != null;
}

export function alCambiarEstadoDeAudio(fn) {
  alCambiarDesbloqueo = fn;
}

export function iniciarAudio() {
  cargarPreferencias();

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      // Última oportunidad antes de que el sistema pueda congelarnos: se agenda la ventana larga.
      rellenar();
      return;
    }
    // Algunos navegadores suspenden el contexto al ocultar la pestaña; y al volver conviene
    // rellenar ya, sin esperar al siguiente latido.
    if (ctx?.state === "suspended") ctx.resume().then(reengancharSalida, () => {});
    else reengancharSalida();
  });
}

// Silenciar es bajar el bus maestro a 0, NUNCA suspender el contexto ni desconectar nodos: una
// pestaña que emite audio audible queda a salvo del estrangulamiento agresivo y de que el
// navegador la congele, que es justo lo que mantiene vivo al planificador.
export function alternarSilencio() {
  estado.sonido.silenciado = !estado.sonido.silenciado;
  aplicarVolumenes();
  return estado.sonido.silenciado;
}
