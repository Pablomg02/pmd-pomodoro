import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// La base tiene que estar elegida antes de importar el servidor.
const DIR = mkdtempSync(join(tmpdir(), "pmd-api-"));
process.env.DATABASE_PATH = join(DIR, "prueba.sqlite");

const { crearServidor } = await import("../src/server.mjs");

const servidor = crearServidor();
await new Promise((listo) => servidor.listen(0, "127.0.0.1", listo));
const BASE = `http://127.0.0.1:${servidor.address().port}`;

test.after(() => {
  servidor.close();
  try { servidor.almacen.db.close(); } catch { /* da igual */ }
  rmSync(DIR, { recursive: true, force: true });
});

const pedir = (ruta, opciones = {}) => fetch(BASE + ruta, {
  ...opciones,
  headers: opciones.body ? { "Content-Type": "application/json" } : undefined,
});

const PLAN = [
  { nombre: "Trabajo", tipo: "trabajo", segundos: 1500 },
  { nombre: "Descanso", tipo: "descanso", segundos: 300 },
];

async function limpiar() {
  await pedir("/api/sesiones/activa", { method: "DELETE" });
}

// ---------------------------------------------------------------------------

test("GET /salud responde con la versión de esquema", async () => {
  const res = await pedir("/salud");
  assert.equal(res.status, 200);
  const cuerpo = await res.json();
  assert.equal(cuerpo.estado, "ok");
  assert.equal(cuerpo.esquema, 1);
  assert.ok(cuerpo.ahoraMs > 0, "toda respuesta lleva ahoraMs para sincronizar el reloj");
});

test("recorrido completo: crear, pausar, reanudar, saltar, terminar", async (t) => {
  t.after(limpiar);

  const creada = await pedir("/api/sesiones", {
    method: "POST",
    body: JSON.stringify({ plan: PLAN, checklist: [{ texto: "Escribir el plan" }] }),
  });
  assert.equal(creada.status, 201);
  const { sesion } = await creada.json();
  assert.equal(sesion.estado, "activa");
  assert.equal(sesion.linea.indice, 0);
  assert.equal(sesion.checklist.length, 1);
  assert.ok(sesion.checklist[0].id, "el servidor asigna id a las tareas sin él");

  const pausada = await (await pedir("/api/sesiones/activa/pausa", {
    method: "POST", body: JSON.stringify({ version: sesion.version }),
  })).json();
  assert.equal(pausada.sesion.linea.pausada, true);
  assert.notEqual(pausada.sesion.pausadaDesde, null);

  // Pausar dos veces es idempotente, no un error.
  const otraVez = await pedir("/api/sesiones/activa/pausa", {
    method: "POST", body: JSON.stringify({}),
  });
  assert.equal(otraVez.status, 200);

  const reanudada = await (await pedir("/api/sesiones/activa/reanudar", {
    method: "POST", body: JSON.stringify({}),
  })).json();
  assert.equal(reanudada.sesion.pausadaDesde, null);
  assert.equal(reanudada.sesion.linea.indice, 0);

  const saltada = await (await pedir("/api/sesiones/activa/saltar", {
    method: "POST", body: JSON.stringify({ indiceEsperado: 0 }),
  })).json();
  assert.equal(saltada.sesion.linea.indice, 1, "tras saltar estamos en el descanso");
  assert.equal(saltada.sesion.saltos, 1);
  assert.ok(saltada.sesion.desfaseTrabajoMs > 0, "el salto de una fase de trabajo se anota");
  assert.ok(saltada.sesion.linea.restanteMs > 299_000, "el descanso empieza entero");

  const terminada = await (await pedir("/api/sesiones/activa/terminar", {
    method: "POST",
    body: JSON.stringify({ items: [{ texto: "Escribir el plan", hecho: true }] }),
  })).json();
  assert.equal(terminada.sesion.estado, "terminada");
  assert.equal(terminada.sesion.checklist[0].hecho, true);
  assert.ok(terminada.sesion.trabajoMs < 5000, "casi no se trabajó: el salto no cuenta");
  assert.equal(terminada.sesion.completada, false);

  const historial = await (await pedir("/api/historial")).json();
  assert.equal(historial.sesiones.length, 1);
  assert.equal(historial.sesiones[0].id, sesion.id);
  assert.equal(historial.hayMas, false);

  await pedir(`/api/historial/${sesion.id}`, { method: "DELETE" });
});

test("solo puede haber una sesión activa", async (t) => {
  t.after(limpiar);
  await pedir("/api/sesiones", { method: "POST", body: JSON.stringify({ plan: PLAN }) });
  const segunda = await pedir("/api/sesiones", { method: "POST", body: JSON.stringify({ plan: PLAN }) });
  assert.equal(segunda.status, 409);
  assert.equal((await segunda.json()).error.codigo, "sesion_ya_activa");
});

test("la versión obsoleta da 409", async (t) => {
  t.after(limpiar);
  const { sesion } = await (await pedir("/api/sesiones", {
    method: "POST", body: JSON.stringify({ plan: PLAN }),
  })).json();
  const res = await pedir("/api/sesiones/activa/pausa", {
    method: "POST", body: JSON.stringify({ version: sesion.version + 99 }),
  });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.codigo, "version_obsoleta");
});

test("saltar con la fase desincronizada da 409", async (t) => {
  t.after(limpiar);
  await pedir("/api/sesiones", { method: "POST", body: JSON.stringify({ plan: PLAN }) });
  const res = await pedir("/api/sesiones/activa/saltar", {
    method: "POST", body: JSON.stringify({ indiceEsperado: 5 }),
  });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.codigo, "fase_desincronizada");
});

test("la checklist se guarda y se recupera", async (t) => {
  t.after(limpiar);
  await pedir("/api/sesiones", { method: "POST", body: JSON.stringify({ plan: PLAN }) });
  const res = await pedir("/api/sesiones/activa/checklist", {
    method: "PUT",
    body: JSON.stringify({ items: [{ id: "a", texto: "Uno", hecho: true }, { texto: "  " }] }),
  });
  assert.equal(res.status, 200);
  const { sesion } = await res.json();
  assert.equal(sesion.checklist.length, 1, "las tareas vacías se descartan");
  assert.deepEqual(sesion.checklist[0], { id: "a", texto: "Uno", hecho: true });
});

test("sin sesión activa, GET devuelve 204 y las acciones 404", async () => {
  assert.equal((await pedir("/api/sesiones/activa")).status, 204);
  const res = await pedir("/api/sesiones/activa/pausa", { method: "POST", body: "{}" });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.codigo, "sin_sesion");
});

test("plantillas: crear, listar y borrar", async () => {
  const creada = await pedir("/api/plantillas", {
    method: "POST", body: JSON.stringify({ nombre: "  Estudio profundo  ", plan: PLAN }),
  });
  assert.equal(creada.status, 201);
  const { plantilla } = await creada.json();
  assert.equal(plantilla.nombre, "Estudio profundo");

  const { plantillas } = await (await pedir("/api/plantillas")).json();
  assert.ok(plantillas.some((p) => p.id === plantilla.id));

  const sinNombre = await pedir("/api/plantillas", {
    method: "POST", body: JSON.stringify({ nombre: "   ", plan: PLAN }),
  });
  assert.equal(sinNombre.status, 400);

  assert.equal((await pedir(`/api/plantillas/${plantilla.id}`, { method: "DELETE" })).status, 204);
  assert.equal((await pedir(`/api/plantillas/${plantilla.id}`, { method: "DELETE" })).status, 404);
});

test("un plan inválido no crea sesión", async () => {
  const res = await pedir("/api/sesiones", { method: "POST", body: JSON.stringify({ plan: [] }) });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.codigo, "plan_invalido");
  assert.equal((await pedir("/api/sesiones/activa")).status, 204);
});

test("protecciones del cuerpo de la petición", async () => {
  const sinTipo = await fetch(`${BASE}/api/sesiones`, { method: "POST", body: "{}" });
  assert.equal(sinTipo.status, 415);

  const roto = await pedir("/api/sesiones", { method: "POST", body: "{no es json" });
  assert.equal(roto.status, 400);

  const enorme = await pedir("/api/sesiones", {
    method: "POST", body: JSON.stringify({ relleno: "x".repeat(70 * 1024) }),
  });
  assert.equal(enorme.status, 413);
});

test("métodos no permitidos anuncian Allow", async () => {
  const res = await pedir("/api/sesiones", { method: "DELETE" });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "POST");
});

test("estado inicial en un solo viaje", async () => {
  const cuerpo = await (await pedir("/api/estado")).json();
  assert.ok("sesion" in cuerpo);
  assert.ok(Array.isArray(cuerpo.plantillas));
});

test("terminar tras pausar no cuenta el rato del resumen", async (t) => {
  t.after(limpiar);
  const { sesion } = await (await pedir("/api/sesiones", {
    method: "POST", body: JSON.stringify({ plan: PLAN }),
  })).json();

  await pedir("/api/sesiones/activa/pausa", {
    method: "POST", body: JSON.stringify({ version: sesion.version }),
  });
  const trabajadoAlPausar = Date.now() - sesion.iniciadaEn;

  // El usuario se queda un rato repasando la checklist antes de guardar.
  await new Promise((sigue) => setTimeout(sigue, 250));

  const { sesion: cerrada } = await (await pedir("/api/sesiones/activa/terminar", {
    method: "POST", body: JSON.stringify({ items: [] }),
  })).json();

  assert.ok(
    cerrada.trabajoMs < trabajadoAlPausar + 100,
    `el tiempo del resumen no debe contar: ${cerrada.trabajoMs} vs ${trabajadoAlPausar}`,
  );
  assert.ok(cerrada.vividoMs < 200, `vividoMs congelado en la pausa: ${cerrada.vividoMs}`);
  await pedir(`/api/historial/${cerrada.id}`, { method: "DELETE" });
});

test("una sesión pausada más de 24 h se archiva sola al volver", async (t) => {
  t.after(limpiar);
  const { sesion } = await (await pedir("/api/sesiones", {
    method: "POST", body: JSON.stringify({ plan: PLAN }),
  })).json();

  // Se falsea el ancla directamente en la base: es la única forma de viajar en el tiempo.
  const haceDosDias = Date.now() - 48 * 3600_000;
  servidor.almacen.db
    .prepare("UPDATE sesiones SET iniciada_en = ?, pausada_desde = ? WHERE id = ?")
    .run(haceDosDias, haceDosDias + 600_000, sesion.id);

  // Un GET no debe tocar nada: sigue siendo seguro, solo la marca como caducada.
  const antes = await (await pedir("/api/sesiones/activa")).json();
  assert.equal(antes.sesion.caducada, true);

  // La primera escritura sí reconcilia, y así deja crear una sesión nueva.
  const nueva = await pedir("/api/sesiones", { method: "POST", body: JSON.stringify({ plan: PLAN }) });
  assert.equal(nueva.status, 201, "la sesión zombi ya no bloquea el hueco");

  const { sesiones } = await (await pedir("/api/historial")).json();
  const archivada = sesiones.find((s) => s.id === sesion.id);
  assert.ok(archivada, "la sesión abandonada acaba en el historial");
  assert.equal(archivada.trabajoMs, 600_000, "cuenta hasta el instante en que se pausó, no hasta hoy");
  await pedir(`/api/historial/${sesion.id}`, { method: "DELETE" });
});
