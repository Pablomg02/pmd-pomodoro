// Planificador de la música ambiental, portado del "menu ambience" de paso-cero.
//
// Aquí NO hay Web Audio: esto solo decide qué notas suenan y cuándo. La conversión a osciladores
// vive en publico/js/audio.mjs. La separación es a propósito: así el planificador es una función
// determinista que se puede probar con node:test, y en particular se puede comprobar la propiedad
// que lo sostiene todo — rellenar en dos mitades produce exactamente lo mismo que rellenar de una
// vez, que es lo que garantiza que el estrangulamiento de temporizadores del navegador no altere
// la música.

// D2, F2, E2, C2, G2, D2. Se recorren en orden; lo que varía es cuándo entran.
export const NOTAS = [73.42, 87.31, 82.41, 65.41, 98, 73.42];

/** Generador con semilla (mulberry32). Con la misma semilla, la misma música. */
export function crearAzar(semilla) {
  let a = semilla >>> 0;
  return function azar() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Crea un planificador con dos relojes independientes (el bajo y los destellos de armonía),
 * ambos sobre el eje de tiempo del contexto de audio.
 *
 * `eventosHasta(horizonte)` devuelve solo lo que aún no había devuelto. Los cursores avanzan y
 * nunca retroceden, así que llamarla de más es inofensivo: por eso se puede invocar desde
 * cualquier cosa que despierte el hilo sin miedo a duplicar notas.
 */
export function crearPlanificador({ semilla = 1, inicio = 0 } = {}) {
  // Un generador por reloj, y no uno compartido: si los dos tirasen del mismo, el orden de las
  // tiradas dependería de por dónde se trocease el relleno y la música cambiaría según lo
  // deprisa que el navegador despertase a la pestaña. Cada flujo tiene que ser independiente.
  const azarNota = crearAzar(semilla);
  const azarArmonia = crearAzar((semilla ^ 0x9e3779b9) >>> 0);
  let cursorNota = inicio + 0.65;
  let cursorArmonia = inicio + 5 + azarArmonia() * 7;
  let indiceNota = 0;
  let notas = [];

  /** La nota grave que estará sonando en el instante `t`. */
  function frecuenciaBaseEn(t) {
    // En paso-cero la armonía leía una variable global mutable, algo que solo funciona si se
    // programa en el momento de sonar. Aquí programamos hasta 90 s por delante, así que hay que
    // buscar de verdad cuál será la nota grave vigente.
    let frecuencia = NOTAS[0];
    for (const nota of notas) {
      if (nota.inicio > t) break;
      frecuencia = nota.frecuencia;
    }
    return frecuencia;
  }

  return {
    eventosHasta(horizonte) {
      const nuevasNotas = [];
      const nuevasArmonias = [];

      // El bajo se rellena primero y con margen, porque la armonía necesita consultar qué nota
      // grave estará vigente en su propio instante.
      while (cursorNota < horizonte + 12) {
        const nota = {
          inicio: cursorNota,
          frecuencia: NOTAS[indiceNota % NOTAS.length],
          duracion: 3.8 + azarNota() * 1.5,
        };
        indiceNota += 1;
        notas.push(nota);
        nuevasNotas.push(nota);
        cursorNota += 5.4 + azarNota() * 3.9;
      }

      while (cursorArmonia < horizonte) {
        // El orden de las tiradas importa: es lo que hace el resultado reproducible.
        const duracion = 2.8 + azarArmonia() * 1.5;
        const esAcorde = azarArmonia() < 0.34;
        const quintaGrave = azarArmonia() < 0.28;
        const esAcordeAgudo = esAcorde && azarArmonia() < 0.45;
        const proporciones = esAcorde
          ? (esAcordeAgudo ? [8, 10, 12] : [4, 5, 6])
          : [quintaGrave ? 8 / 3 : 6];
        const nivel = esAcorde ? (esAcordeAgudo ? 0.019 : 0.024) : 0.065;

        nuevasArmonias.push({
          inicio: cursorArmonia,
          base: frecuenciaBaseEn(cursorArmonia),
          proporciones,
          nivel,
          duracion,
        });
        cursorArmonia += 8.5 + azarArmonia() * 10.5;
      }

      // Solo hace falta recordar el pasado reciente, para que la armonía pueda consultar su nota
      // grave. Se poda por número y no por tiempo: así el resultado tampoco depende del troceo.
      // 40 notas son unos cinco minutos, y la armonía nunca va más de 19 s por detrás del bajo.
      if (notas.length > 40) notas = notas.slice(-40);

      return { notas: nuevasNotas, armonias: nuevasArmonias };
    },
  };
}

// Parámetros de síntesis, tal cual están en paso-cero/game.js:1560-1697.
export const AMBIENTE = {
  drone: { frecuencia: 55, ganancia: 0.36 },
  aire: { frecuencia: 82.41, desafine: -7, ganancia: 0.15 },
  filtro: { frecuencia: 430, q: 0.45 },
  deriva: { frecuencia: 0.037, profundidad: 95 },
  // Tal cual en paso-cero. Allí este 0.025 pasaba después por un bus de salida de x6.25, y aquí
  // ese papel lo hacen GANANCIA_MUSICA y GANANCIA_ALARMA en publico/js/audio.mjs. Los números de
  // síntesis se dejan intactos para que se siga viendo que es la misma música.
  nivelMaestro: 0.025,
  entradaMaestro: 1.4,
  salidaMaestro: 0.72,
  nota: { nivel: 0.42, ataque: 1.15, sostenido: 0.58, deriva: 0.992 },
  armonia: { ataque: 0.85, sostenido: 0.58 },
};

// La alarma de cambio de fase: el victoryTone() de paso-cero (game.js:2022).
export const ALARMA = {
  frecuencias: [196, 293.66, 392],   // tríada de sol mayor
  separacion: 0.065,                 // las voces entran escalonadas
  desafineInicial: 1.025,            // entran un 2,5 % altas y bajan a tono
  caidaAfinacion: 0.16,
  nivel: 0.021,
  descuentoPorVoz: 0.002,
  caida: 0.22,
};

// ---------------------------------------------------------------------------
// Ruido marrón
// ---------------------------------------------------------------------------

/**
 * Genera un canal de ruido marrón preparado para reproducirse en bucle infinito.
 *
 * "Marrón" (o browniano, o rojo) es el ruido cuya potencia cae 6 dB por octava: un paseo
 * aleatorio integrando ruido blanco. Suena a cascada o a avión de fondo, sin el siseo agudo del
 * blanco, y por eso se usa para concentrarse.
 *
 * Dos detalles que hay que resolver o el bucle se nota:
 *
 *  1. **La costura.** El último valor de un paseo aleatorio no tiene por qué parecerse al
 *     primero, así que al empalmar el bucle habría un salto y se oiría un golpe cada vuelta. Se
 *     genera de más y se funde la cola sobre la cabeza con pesos de potencia constante
 *     (√w y √(1−w)): como los dos trozos no están correlacionados, sus potencias suman 1 y la
 *     mezcla no baja de volumen por el medio.
 *  2. **La deriva.** El paseo se aleja del cero y ese continuo se come margen sin oírse. El
 *     factor de fuga del acumulador ya lo contiene, y además se le resta la media al final.
 *
 * Y encima se le quitan agudos con un paso bajo. Caer 6 dB por octava no basta para que resulte
 * agradable: lo que se percibe como agresivo está entre 1 y 4 kHz, justo donde el oído es más
 * sensible, y ahí todavía queda energía de sobra para molestar. Con 600 Hz y tres polos esa zona
 * se hunde unos 19 dB (y 34 dB en 2-4 kHz) mientras que por debajo de 500 Hz no se toca nada. Al
 * normalizar después, el grave incluso gana unos 3 dB, así que queda más lleno y menos áspero.
 */
export function generarRuidoMarron(
  muestras,
  azar,
  { fundido = 4096, corteHz = 600, polos = 3, frecuenciaMuestreo = 48000 } = {},
) {
  const solape = Math.min(fundido, Math.floor(muestras / 4));
  const total = muestras + solape;
  const crudo = new Float32Array(total);

  // El divisor entre 1.02 es una fuga: sin ella el paseo aleatorio se iría a la deriva sin
  // límite. Actúa como un filtro paso alto muy suave que deja la señal centrada.
  let anterior = 0;
  for (let i = 0; i < total; i += 1) {
    const blanco = azar() * 2 - 1;
    anterior = (anterior + 0.02 * blanco) / 1.02;
    crudo[i] = anterior;
  }

  if (corteHz != null && polos > 0) {
    // Paso bajo de un polo, en cascada. El estado arranca en el último valor porque el búfer se
    // reproduce en bucle: para el filtro, el final es lo que viene justo antes del principio.
    const a = 1 - Math.exp((-2 * Math.PI * corteHz) / frecuenciaMuestreo);
    for (let paso = 0; paso < polos; paso += 1) {
      let anteriorFiltrado = crudo[total - 1];
      for (let i = 0; i < total; i += 1) {
        anteriorFiltrado += a * (crudo[i] - anteriorFiltrado);
        crudo[i] = anteriorFiltrado;
      }
    }
  }

  const salida = new Float32Array(muestras);
  salida.set(crudo.subarray(0, muestras));
  for (let i = 0; i < solape; i += 1) {
    const w = i / solape;
    salida[i] = crudo[i] * Math.sqrt(w) + crudo[muestras + i] * Math.sqrt(1 - w);
  }

  let suma = 0;
  for (let i = 0; i < muestras; i += 1) suma += salida[i];
  const media = suma / muestras;

  let pico = 0;
  for (let i = 0; i < muestras; i += 1) {
    salida[i] -= media;
    const absoluto = Math.abs(salida[i]);
    if (absoluto > pico) pico = absoluto;
  }

  // Normalizado a pico 1: así el nivel real lo fija una sola constante en audio.mjs y no depende
  // de la suerte que haya tenido este paseo aleatorio en concreto.
  if (pico > 0) {
    for (let i = 0; i < muestras; i += 1) salida[i] /= pico;
  }
  return salida;
}
