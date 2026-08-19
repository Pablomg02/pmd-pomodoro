import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abrirBase, crearAlmacen, VERSION_ESQUEMA } from "../src/db.mjs";

function baseTemporal(t) {
  const dir = mkdtempSync(join(tmpdir(), "pmd-db-"));
  const ruta = join(dir, "prueba.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return ruta;
}

const PLAN = [{ nombre: "Trabajo", tipo: "trabajo", segundos: 1500 }];

test("las migraciones son idempotentes", (t) => {
  const ruta = baseTemporal(t);
  const primera = abrirBase(ruta);
  const aplicadas = primera.prepare("SELECT COUNT(*) AS n FROM migraciones_esquema").get().n;
  primera.close();

  const segunda = abrirBase(ruta);
  assert.equal(segunda.prepare("SELECT COUNT(*) AS n FROM migraciones_esquema").get().n, aplicadas);
  segunda.close();
});

test("aborta si la base viene de un código más nuevo", (t) => {
  const ruta = baseTemporal(t);
  const db = abrirBase(ruta);
  db.prepare("INSERT INTO migraciones_esquema (version, nombre, aplicada_en) VALUES (?, ?, ?)")
    .run(VERSION_ESQUEMA + 5, "del_futuro", Date.now());
  db.close();

  assert.throws(() => abrirBase(ruta), /versión \d+.*solo conoce/s);
});

test("el índice único impide dos sesiones activas", (t) => {
  const almacen = crearAlmacen(abrirBase(baseTemporal(t)));
  const comun = { plan: PLAN, checklist: [], origen: "basico", duracionPlanMs: 1_500_000 };
  almacen.crearSesion({ ...comun, ahora: Date.now() });
  assert.throws(() => almacen.crearSesion({ ...comun, ahora: Date.now() }), /UNIQUE|constraint/i);
  almacen.db.close();
});

test("guardarAnclas devuelve null si la versión no cuadra", (t) => {
  const almacen = crearAlmacen(abrirBase(baseTemporal(t)));
  const sesion = almacen.crearSesion({
    plan: PLAN, checklist: [], origen: "basico", duracionPlanMs: 1_500_000, ahora: Date.now(),
  });

  const ok = almacen.guardarAnclas(sesion, { pausadaDesde: Date.now() }, Date.now());
  assert.notEqual(ok, null);
  assert.equal(ok.version, sesion.version + 1);

  // Reintentar con la versión vieja: alguien se nos adelantó.
  assert.equal(almacen.guardarAnclas(sesion, { pausadaDesde: null }, Date.now()), null);
  almacen.db.close();
});

test("el historial pagina y avisa de si hay más", (t) => {
  const almacen = crearAlmacen(abrirBase(baseTemporal(t)));
  const ahora = Date.now();
  for (let i = 0; i < 5; i += 1) {
    const sesion = almacen.crearSesion({
      plan: PLAN, checklist: [], origen: "basico", duracionPlanMs: 1_500_000, ahora: ahora + i,
    });
    almacen.cerrarSesion(sesion, {
      estado: "terminada",
      checklist: [],
      resumen: {
        terminadaEn: ahora + i + 1000, vividoMs: 1000, trabajoMs: 1000,
        pausaTotalMs: 0, completada: false,
      },
      ahora,
    });
  }
  const primera = almacen.historial({ limite: 2 });
  assert.equal(primera.sesiones.length, 2);
  assert.equal(primera.hayMas, true);
  // Orden descendente por inicio.
  assert.ok(primera.sesiones[0].iniciadaEn > primera.sesiones[1].iniciadaEn);

  const ultima = almacen.historial({ limite: 10, antesDe: primera.sesiones[1].iniciadaEn });
  assert.equal(ultima.hayMas, false);
  assert.equal(ultima.sesiones.length, 3);
  almacen.db.close();
});
