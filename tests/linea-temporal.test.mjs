import test from "node:test";
import assert from "node:assert/strict";
import {
  planBasico, validarPlan, validarChecklist, duracionPlanMs,
  transcurridoEn, reconstruirLinea, muroDe, limitesPendientes, aplicarSalto,
  resumen, formatearDuracion, duracionLegible, LIMITES,
} from "../compartido/linea-temporal.mjs";

const T0 = 1_700_000_000_000;
const MIN = 60_000;

function sesion(plan, extra = {}) {
  return {
    creadaEn: T0,
    iniciadaEn: T0,
    pausaAcumuladaMs: 0,
    pausadaDesde: null,
    desfaseMs: 0,
    desfaseTrabajoMs: 0,
    saltos: 0,
    plan,
    ...extra,
  };
}

const PLAN_25_5 = planBasico({ trabajoSegundos: 1500, descansoSegundos: 300, repeticiones: 4 });

// ---------------------------------------------------------------------------

test("planBasico alterna y termina siempre en trabajo", () => {
  const plan = planBasico({ trabajoSegundos: 1500, descansoSegundos: 300, repeticiones: 4 });
  assert.equal(plan.length, 7); // T D T D T D T
  assert.equal(plan[0].tipo, "trabajo");
  assert.equal(plan.at(-1).tipo, "trabajo");
  assert.equal(plan.filter((f) => f.tipo === "trabajo").length, 4);
});

test("planBasico con una repetición es una sola fase", () => {
  const plan = planBasico({ trabajoSegundos: 600, descansoSegundos: 300, repeticiones: 1 });
  assert.deepEqual(plan, [{ nombre: "Trabajo", tipo: "trabajo", segundos: 600 }]);
});

test("estamos a mitad de la primera fase", () => {
  const s = sesion(PLAN_25_5);
  const linea = reconstruirLinea(s, T0 + 10 * MIN);
  assert.equal(linea.indice, 0);
  assert.equal(linea.restanteMs, 15 * MIN);
  assert.equal(linea.desbordada, false);
});

test("en el límite exacto ya estamos en la fase siguiente", () => {
  const s = sesion(PLAN_25_5);
  assert.equal(reconstruirLinea(s, T0 + 25 * MIN - 1).indice, 0);
  assert.equal(reconstruirLinea(s, T0 + 25 * MIN).indice, 1);
  assert.equal(reconstruirLinea(s, T0 + 25 * MIN).restanteMs, 5 * MIN);
});

test("nueve transiciones perdidas con la pestaña cerrada: el índice sale de un tirón", () => {
  // 6 fases completas (25+5+25+5+25+5 = 90 min) y 3 min de la séptima.
  const s = sesion(PLAN_25_5);
  const linea = reconstruirLinea(s, T0 + 93 * MIN);
  assert.equal(linea.indice, 6);
  assert.equal(linea.fase.tipo, "trabajo");
  assert.equal(linea.transcurridoEnFaseMs, 3 * MIN);
  assert.equal(linea.restanteMs, 22 * MIN);
});

test("pausada: el restante no depende de cuándo se pregunte", () => {
  const s = sesion(PLAN_25_5, { pausadaDesde: T0 + 10 * MIN });
  const restantes = [0, 1, 60, 3600, 86400 * 3].map(
    (segundos) => reconstruirLinea(s, T0 + 10 * MIN + segundos * 1000).restanteMs,
  );
  assert.deepEqual(new Set(restantes), new Set([15 * MIN]));
  assert.equal(reconstruirLinea(s, T0 + 10 * MIN).pausada, true);
});

test("reanudar tras tres días deja el contador donde estaba", () => {
  const pausadaDesde = T0 + 10 * MIN;
  const tresDias = 3 * 24 * 3600 * 1000;
  const reanudadaEn = pausadaDesde + tresDias;
  const s = sesion(PLAN_25_5, { pausaAcumuladaMs: tresDias, pausadaDesde: null });
  const linea = reconstruirLinea(s, reanudadaEn);
  assert.equal(linea.indice, 0);
  assert.equal(linea.restanteMs, 15 * MIN);
});

test("saltar equivale exactamente a adelantar el reloj hasta el límite", () => {
  const s = sesion(PLAN_25_5);
  const enSalto = T0 + 10 * MIN;
  const cambio = aplicarSalto(s, enSalto);
  assert.equal(cambio.desfaseMs, 15 * MIN);
  assert.equal(cambio.desfaseTrabajoMs, 15 * MIN); // era una fase de trabajo

  const saltada = { ...s, ...cambio };
  const linea = reconstruirLinea(saltada, enSalto);
  assert.equal(linea.indice, 1);
  assert.equal(linea.restanteMs, 5 * MIN); // el descanso entero, intacto
});

test("saltar un descanso no ensucia el contador de trabajo", () => {
  const s = sesion(PLAN_25_5, { desfaseMs: 15 * MIN, desfaseTrabajoMs: 15 * MIN, saltos: 1 });
  const cambio = aplicarSalto(s, T0 + 10 * MIN); // estamos en el descanso, quedan 5 min
  assert.equal(cambio.desfaseMs, 20 * MIN);
  assert.equal(cambio.desfaseTrabajoMs, 15 * MIN); // sin cambios
  assert.equal(cambio.saltos, 2);
});

test("saltos encadenados llegan al final del plan", () => {
  let s = sesion(PLAN_25_5);
  for (let i = 0; i < PLAN_25_5.length; i += 1) {
    const cambio = aplicarSalto(s, T0);
    assert.notEqual(cambio, null, `el salto ${i} debería ser posible`);
    s = { ...s, ...cambio };
  }
  const linea = reconstruirLinea(s, T0);
  assert.equal(linea.desbordada, true);
  assert.equal(aplicarSalto(s, T0), null, "no se puede saltar una sesión desbordada");
});

test("saltar estando en pausa mantiene la pausa y el restante correcto", () => {
  const s = sesion(PLAN_25_5, { pausadaDesde: T0 + 10 * MIN });
  const cambio = aplicarSalto(s, T0 + 10 * MIN + 5 * 3600_000); // 5 h después de pausar
  assert.equal(cambio.desfaseMs, 15 * MIN); // el restante congelado, no el real
  const saltada = { ...s, ...cambio };
  const linea = reconstruirLinea(saltada, T0 + 10 * MIN + 6 * 3600_000);
  assert.equal(linea.pausada, true);
  assert.equal(linea.indice, 1);
  assert.equal(linea.restanteMs, 5 * MIN);
});

test("desbordada: excedente y fin implícito exactos", () => {
  const s = sesion(PLAN_25_5);
  const total = duracionPlanMs(PLAN_25_5); // 115 min
  const linea = reconstruirLinea(s, T0 + total + 90 * MIN);
  assert.equal(linea.desbordada, true);
  assert.equal(linea.indice, null);
  assert.equal(linea.excedenteMs, 90 * MIN);
  assert.equal(linea.finImplicitoMs, T0 + total); // no el momento de reabrir la pestaña
});

test("un reloj que retrocede no hace retroceder la sesión", () => {
  const s = sesion(PLAN_25_5);
  const linea = reconstruirLinea(s, T0 - 10 * MIN);
  assert.equal(linea.transcurridoMs, 0);
  assert.equal(linea.indice, 0);
});

test("muroDe es la inversa exacta de transcurridoEn", () => {
  const casos = [
    sesion(PLAN_25_5),
    sesion(PLAN_25_5, { pausaAcumuladaMs: 7 * MIN }),
    sesion(PLAN_25_5, { desfaseMs: 12 * MIN, desfaseTrabajoMs: 12 * MIN }),
    sesion(PLAN_25_5, { pausaAcumuladaMs: 3 * MIN, desfaseMs: 40 * MIN }),
  ];
  for (const s of casos) {
    for (const virtual of [0, 1, 1000, 25 * MIN, 60 * MIN, duracionPlanMs(PLAN_25_5)]) {
      assert.equal(transcurridoEn(s, muroDe(s, virtual)), virtual);
    }
  }
});

test("limitesPendientes devuelve solo lo que queda por delante", () => {
  const s = sesion(PLAN_25_5);
  const limites = limitesPendientes(s, 27 * MIN); // dentro de la fase 1 (descanso)
  assert.equal(limites[0].indice, 1);
  assert.equal(limites[0].virtualMs, 30 * MIN);
  assert.equal(limites.at(-1).virtualMs, duracionPlanMs(PLAN_25_5));
  assert.equal(limitesPendientes(s, duracionPlanMs(PLAN_25_5)).length, 0);
});

// --- resumen ---------------------------------------------------------------

test("resumen de una sesión completa cuenta solo el trabajo", () => {
  const s = sesion(PLAN_25_5);
  const total = duracionPlanMs(PLAN_25_5);
  const r = resumen(s, T0 + total);
  assert.equal(r.completada, true);
  assert.equal(r.vividoMs, total);
  assert.equal(r.trabajoMs, 100 * MIN); // 4 × 25
  assert.equal(r.fasesConsumidas.length, 7);
  assert.ok(r.fasesConsumidas.every((f) => f.completa));
});

test("resumen a mitad de fase cuenta la parte hecha", () => {
  const s = sesion(PLAN_25_5);
  const r = resumen(s, T0 + 40 * MIN); // 25 trabajo + 5 descanso + 10 de trabajo
  assert.equal(r.trabajoMs, 35 * MIN);
  assert.equal(r.vividoMs, 40 * MIN);
  assert.equal(r.fasesConsumidas.at(-1).completa, false);
});

test("resumen no cuenta como trabajado el tiempo que se saltó", () => {
  // Trabaja 10 min de los 25 y salta; luego deja correr el descanso entero.
  let s = sesion(PLAN_25_5);
  s = { ...s, ...aplicarSalto(s, T0 + 10 * MIN) };
  const r = resumen(s, T0 + 15 * MIN); // 5 min de reloj real más: el descanso
  assert.equal(r.trabajoMs, 10 * MIN, "solo los 10 min realmente trabajados");
  assert.equal(r.vividoMs, 15 * MIN, "el tiempo de reloj, sin el regalo del salto");
  assert.equal(r.saltos, 1);
});

test("resumen descuenta las pausas del tiempo vivido", () => {
  const s = sesion(PLAN_25_5, { pausaAcumuladaMs: 20 * MIN });
  const r = resumen(s, T0 + 30 * MIN); // 30 de reloj, 20 en pausa => 10 vividos
  assert.equal(r.vividoMs, 10 * MIN);
  assert.equal(r.trabajoMs, 10 * MIN);
  assert.equal(r.pausaTotalMs, 20 * MIN);
});

test("resumen de una sesión cerrada mientras estaba en pausa", () => {
  const s = sesion(PLAN_25_5, { pausadaDesde: T0 + 10 * MIN });
  const r = resumen(s, T0 + 10 * MIN + 3600_000); // cerrada una hora después de pausar
  assert.equal(r.trabajoMs, 10 * MIN);
  assert.equal(r.pausaTotalMs, 3600_000);
});

test("resumen de una sesión desbordada no pasa del plan", () => {
  const s = sesion(PLAN_25_5);
  const total = duracionPlanMs(PLAN_25_5);
  const r = resumen(s, T0 + total + 5 * 3600_000);
  assert.equal(r.trabajoMs, 100 * MIN);
  assert.equal(r.fasesConsumidas.length, 7);
});

// --- validación ------------------------------------------------------------

test("validarPlan rechaza lo inválido y sanea lo demás", () => {
  assert.throws(() => validarPlan([]), /al menos una fase/);
  assert.throws(() => validarPlan(null), /al menos una fase/);
  assert.throws(() => validarPlan([{ segundos: 0 }]), /fase 1/);
  assert.throws(() => validarPlan([{ segundos: 1.5 }]), /fase 1/);
  assert.throws(() => validarPlan([{ segundos: 99999 }]), /fase 1/);
  assert.throws(() => validarPlan(Array(41).fill({ segundos: 60 })), /más de 40 fases/);

  const [fase] = validarPlan([{ nombre: "  Foco  ", tipo: "raro", segundos: 60 }]);
  assert.deepEqual(fase, { nombre: "Foco", tipo: "trabajo", segundos: 60 });
  assert.equal(validarPlan([{ tipo: "descanso", segundos: 60 }])[0].nombre, "Descanso");
  assert.equal(validarPlan([{ nombre: "x".repeat(200), segundos: 60 }])[0].nombre.length, LIMITES.maxLongitudNombre);
});

test("validarChecklist descarta lo vacío y conserva los identificadores", () => {
  const items = validarChecklist([
    { id: "abc", texto: " Escribir ", hecho: 1 },
    { texto: "   " },
    { texto: "Revisar" },
  ]);
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], { id: "abc", texto: "Escribir", hecho: true });
  assert.equal(items[1].hecho, false);
  assert.ok(items[1].id.length > 0);
  assert.deepEqual(validarChecklist(null), []);
  assert.throws(() => validarChecklist(Array(61).fill({ texto: "x" })), /más de 60/);
});

// --- formato ---------------------------------------------------------------

test("formatearDuracion", () => {
  assert.equal(formatearDuracion(0), "0:00");
  assert.equal(formatearDuracion(1), "0:01", "el segundo en curso se muestra entero");
  assert.equal(formatearDuracion(59_000), "0:59");
  assert.equal(formatearDuracion(60_000), "1:00");
  assert.equal(formatearDuracion(3_600_000), "1:00:00");
  assert.equal(formatearDuracion(-500), "0:00");
});

test("duracionLegible", () => {
  assert.equal(duracionLegible(25 * MIN), "25 min");
  assert.equal(duracionLegible(60 * MIN), "1 h");
  assert.equal(duracionLegible(85 * MIN), "1 h 25 min");
});
