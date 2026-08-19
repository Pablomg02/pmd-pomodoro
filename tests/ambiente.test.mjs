import test from "node:test";
import assert from "node:assert/strict";
import { crearPlanificador, crearAzar, NOTAS } from "../compartido/ambiente.mjs";

const todo = (planificador, horizonte) => planificador.eventosHasta(horizonte);

test("la misma semilla produce exactamente la misma música", () => {
  const a = todo(crearPlanificador({ semilla: 42 }), 300);
  const b = todo(crearPlanificador({ semilla: 42 }), 300);
  assert.deepEqual(a, b);
});

test("semillas distintas producen músicas distintas", () => {
  const a = todo(crearPlanificador({ semilla: 1 }), 300);
  const b = todo(crearPlanificador({ semilla: 2 }), 300);
  assert.notDeepEqual(a, b);
});

// Ésta es la propiedad que sostiene todo el diseño del audio: si rellenar en trozos diera un
// resultado distinto que rellenar de una vez, el estrangulamiento de temporizadores del navegador
// cambiaría la música según cuánto tardase en despertar la pestaña.
test("rellenar por trozos da lo mismo que rellenar de una vez", () => {
  const entero = todo(crearPlanificador({ semilla: 9 }), 600);

  const porTrozos = crearPlanificador({ semilla: 9 });
  const acumulado = { notas: [], armonias: [] };
  for (const horizonte of [50, 51, 120, 300, 301, 302, 600]) {
    const trozo = porTrozos.eventosHasta(horizonte);
    acumulado.notas.push(...trozo.notas);
    acumulado.armonias.push(...trozo.armonias);
  }
  assert.deepEqual(acumulado, entero);
});

test("volver a pedir el mismo horizonte no duplica nada", () => {
  const planificador = crearPlanificador({ semilla: 3 });
  planificador.eventosHasta(200);
  const repetido = planificador.eventosHasta(200);
  assert.deepEqual(repetido, { notas: [], armonias: [] });
});

test("las notas graves nunca se solapan", () => {
  // La duración máxima (5,3 s) es menor que el hueco mínimo entre inicios (5,4 s), así que el
  // bajo siempre está limpio: nunca hay dos fundamentales sonando a la vez.
  const { notas } = todo(crearPlanificador({ semilla: 11 }), 3600);
  assert.ok(notas.length > 300, "una hora de música debería dar cientos de notas");
  for (let i = 1; i < notas.length; i += 1) {
    const anterior = notas[i - 1];
    assert.ok(
      anterior.inicio + anterior.duracion <= notas[i].inicio,
      `la nota ${i - 1} invade la ${i}`,
    );
  }
});

test("los tiempos y duraciones caen en los rangos de paso-cero", () => {
  const { notas, armonias } = todo(crearPlanificador({ semilla: 5 }), 3600);
  for (const nota of notas) {
    assert.ok(nota.duracion >= 3.8 && nota.duracion <= 5.3, `duración ${nota.duracion}`);
    assert.ok(NOTAS.includes(nota.frecuencia));
  }
  for (let i = 1; i < notas.length; i += 1) {
    const hueco = notas[i].inicio - notas[i - 1].inicio;
    assert.ok(hueco >= 5.4 - 1e-9 && hueco <= 9.3 + 1e-9, `hueco ${hueco}`);
  }
  for (let i = 1; i < armonias.length; i += 1) {
    const hueco = armonias[i].inicio - armonias[i - 1].inicio;
    assert.ok(hueco >= 8.5 - 1e-9 && hueco <= 19 + 1e-9, `hueco de armonía ${hueco}`);
  }
});

test("la tabla de notas se recorre en orden y cíclicamente", () => {
  const { notas } = todo(crearPlanificador({ semilla: 8 }), 600);
  notas.forEach((nota, indice) => {
    assert.equal(nota.frecuencia, NOTAS[indice % NOTAS.length]);
  });
});

test("cada armonía se apoya en la nota grave vigente en su instante", () => {
  const { notas, armonias } = todo(crearPlanificador({ semilla: 13 }), 1800);
  for (const armonia of armonias) {
    const vigente = notas.filter((nota) => nota.inicio <= armonia.inicio).at(-1);
    assert.equal(armonia.base, vigente ? vigente.frecuencia : NOTAS[0]);
  }
});

test("las proporciones de armonía son las de paso-cero", () => {
  const { armonias } = todo(crearPlanificador({ semilla: 21 }), 7200);
  const vistas = new Set(armonias.map((a) => a.proporciones.join("/")));
  assert.deepEqual(
    [...vistas].sort(),
    ["2.6666666666666665", "4/5/6", "6", "8/10/12"].sort(),
  );
  for (const armonia of armonias) {
    const esperado = armonia.proporciones.length === 1
      ? 0.065
      : (armonia.proporciones[0] === 8 ? 0.019 : 0.024);
    assert.equal(armonia.nivel, esperado);
  }
});

test("crearAzar se mantiene en [0, 1)", () => {
  const azar = crearAzar(99);
  for (let i = 0; i < 5000; i += 1) {
    const valor = azar();
    assert.ok(valor >= 0 && valor < 1);
  }
});

// --- ruido marrón ----------------------------------------------------------

import { generarRuidoMarron } from "../compartido/ambiente.mjs";

const SR = 48000;

/**
 * Energía de la señal en una banda, por transformada directa (lenta, pero sin dependencias).
 *
 * La ventana de Hann no es opcional aquí: el ruido marrón tiene una cantidad enorme de energía
 * grave y, sin ventana, esa energía se derrama sobre los bins agudos y enmascara por completo lo
 * que se quiere medir. Sin ella, una atenuación real de -19 dB se mide como -11 dB.
 */
function energiaEnBanda(muestras, desdeHz, hastaHz, sr = SR) {
  const n = 8192;
  const trozo = muestras.subarray(0, n);
  const ventana = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    ventana[i] = trozo[i] * 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
  }

  const desdeK = Math.max(1, Math.round((desdeHz * n) / sr));
  const hastaK = Math.min(n / 2, Math.round((hastaHz * n) / sr));
  let energia = 0;
  for (let k = desdeK; k < hastaK; k += 1) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i += 1) {
      const angulo = (-2 * Math.PI * k * i) / n;
      re += ventana[i] * Math.cos(angulo);
      im += ventana[i] * Math.sin(angulo);
    }
    energia += re * re + im * im;
  }
  return energia / (hastaK - desdeK);
}

test("el ruido marrón cae unos 6 dB por octava", () => {
  // Ésta es la propiedad que lo distingue: el blanco es plano y el rosa cae 3 dB/octava. Que la
  // potencia se divida entre cuatro al doblar la frecuencia es lo que le quita el siseo agudo.
  // Se mide sin el paso bajo, que es un retoque de gusto aparte y se comprueba en la prueba
  // siguiente.
  const b = generarRuidoMarron(SR * 2, crearAzar(4), { corteHz: null });
  const baja = energiaEnBanda(b, 100, 200);
  const media = energiaEnBanda(b, 200, 400);
  const alta = energiaEnBanda(b, 400, 800);

  const caidaDb = (a, c) => 10 * Math.log10(a / c);
  const primera = caidaDb(baja, media);
  const segunda = caidaDb(media, alta);

  assert.ok(primera > 4 && primera < 8, `caída de la primera octava: ${primera.toFixed(1)} dB`);
  assert.ok(segunda > 4 && segunda < 8, `caída de la segunda octava: ${segunda.toFixed(1)} dB`);
});

test("el bucle no tiene costura audible", () => {
  const b = generarRuidoMarron(SR * 4, crearAzar(6));

  // El salto al empalmar el final con el principio tiene que quedar por debajo del mayor salto
  // que ya ocurre dentro del búfer; si no, se oiría un golpe seco en cada vuelta.
  const salto = Math.abs(b[0] - b[b.length - 1]);
  let mayorInterno = 0;
  for (let i = 1; i < b.length; i += 1) {
    mayorInterno = Math.max(mayorInterno, Math.abs(b[i] - b[i - 1]));
  }
  assert.ok(salto <= mayorInterno,
    `la costura salta ${salto.toFixed(4)} y el mayor salto normal es ${mayorInterno.toFixed(4)}`);
});

test("sale normalizado, centrado y sin deriva", () => {
  const b = generarRuidoMarron(SR * 2, crearAzar(8));

  let pico = 0;
  let suma = 0;
  let sumaCuadrados = 0;
  for (const v of b) {
    pico = Math.max(pico, Math.abs(v));
    suma += v;
    sumaCuadrados += v * v;
  }
  assert.ok(Math.abs(pico - 1) < 1e-6, `pico ${pico}`);
  assert.ok(Math.abs(suma / b.length) < 1e-3, "el continuo se ha quitado");

  // Con tanto factor de cresta, el RMS queda muy por debajo del pico. Se comprueba porque de ese
  // número depende la calibración de GANANCIA_RUIDO en audio.mjs.
  const rms = Math.sqrt(sumaCuadrados / b.length);
  assert.ok(rms > 0.12 && rms < 0.35, `RMS ${rms.toFixed(3)}`);
});

test("misma semilla, mismo ruido", () => {
  assert.deepEqual(generarRuidoMarron(2048, crearAzar(5)), generarRuidoMarron(2048, crearAzar(5)));
  assert.notDeepEqual(generarRuidoMarron(2048, crearAzar(5)), generarRuidoMarron(2048, crearAzar(6)));
});

test("el paso bajo se lleva los agudos y respeta el cuerpo", () => {
  const opciones = { corteHz: 600, polos: 3 };
  const crudo = generarRuidoMarron(SR * 2, crearAzar(4), { corteHz: null });
  const suave = generarRuidoMarron(SR * 2, crearAzar(4), opciones);

  const compara = (desde, hasta) =>
    10 * Math.log10(energiaEnBanda(suave, desde, hasta) / energiaEnBanda(crudo, desde, hasta));

  // Por debajo del corte no se toca nada: el ruido tiene que seguir teniendo cuerpo.
  assert.ok(compara(60, 120) > 0, `el grave no debe perder energía: ${compara(60, 120).toFixed(1)} dB`);
  assert.ok(compara(250, 500) > -2, `250-500 Hz casi intacto: ${compara(250, 500).toFixed(1)} dB`);

  // Y arriba, donde el oído es más sensible y el ruido resulta agresivo, se hunde.
  assert.ok(compara(1000, 2000) < -12, `1-2 kHz: ${compara(1000, 2000).toFixed(1)} dB`);
  assert.ok(compara(2000, 4000) < -25, `2-4 kHz: ${compara(2000, 4000).toFixed(1)} dB`);
});

test("suavizado también da un bucle sin costura", () => {
  const b = generarRuidoMarron(SR * 2, crearAzar(7));
  const salto = Math.abs(b[0] - b[b.length - 1]);
  let mayorInterno = 0;
  for (let i = 1; i < b.length; i += 1) {
    mayorInterno = Math.max(mayorInterno, Math.abs(b[i] - b[i - 1]));
  }
  assert.ok(salto <= mayorInterno,
    `la costura salta ${salto.toFixed(5)} y el mayor salto normal es ${mayorInterno.toFixed(5)}`);
});
