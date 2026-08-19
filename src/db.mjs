// Capa de datos sobre node:sqlite. Todo el SQL vive aquí: si algún día hay que cambiar de motor,
// es el único fichero que se toca.
//
// Diferencias con better-sqlite3 que hay que tener presentes (pabloverso-web usa aquel):
//   - no existe db.transaction(fn): hay que escribir BEGIN IMMEDIATE / COMMIT / ROLLBACK a mano;
//   - no se pueden vincular booleanos, hay que pasar 1 / 0.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

// ---------------------------------------------------------------------------
// Migraciones
// ---------------------------------------------------------------------------

// Las versiones no se renumeran ni se reutilizan jamás: el arranque aborta si detecta que la
// base viene de un código más nuevo, porque es preferible no arrancar a escribir sobre un
// esquema que no entendemos.
const MIGRACIONES = [
  {
    version: 1,
    nombre: "esquema_inicial",
    aplicar(db) {
      db.exec(`
        CREATE TABLE sesiones (
          id                   TEXT    PRIMARY KEY NOT NULL,
          estado               TEXT    NOT NULL CHECK (estado IN ('activa','terminada','descartada')),
          origen               TEXT    NOT NULL DEFAULT 'basico',
          plan_json            TEXT    NOT NULL,
          checklist_json       TEXT    NOT NULL DEFAULT '[]',
          creada_en            INTEGER NOT NULL,
          iniciada_en          INTEGER NOT NULL,
          pausa_acumulada_ms   INTEGER NOT NULL DEFAULT 0,
          pausada_desde        INTEGER,
          desfase_ms           INTEGER NOT NULL DEFAULT 0,
          desfase_trabajo_ms   INTEGER NOT NULL DEFAULT 0,
          saltos               INTEGER NOT NULL DEFAULT 0,
          duracion_plan_ms     INTEGER NOT NULL,
          version              INTEGER NOT NULL DEFAULT 1,
          terminada_en         INTEGER,
          vivido_ms            INTEGER,
          trabajo_ms           INTEGER,
          completada           INTEGER NOT NULL DEFAULT 0,
          actualizada_en       INTEGER NOT NULL
        );

        -- Solo puede haber una sesión activa. Dentro del subconjunto filtrado la clave es
        -- constante, así que SQLite admite como mucho una fila.
        CREATE UNIQUE INDEX sesiones_una_activa ON sesiones(estado) WHERE estado = 'activa';
        CREATE INDEX sesiones_historial ON sesiones(iniciada_en DESC) WHERE estado = 'terminada';

        CREATE TABLE plantillas (
          id        TEXT PRIMARY KEY NOT NULL,
          nombre    TEXT NOT NULL,
          plan_json TEXT NOT NULL,
          creada_en INTEGER NOT NULL,
          usada_en  INTEGER
        );
      `);
    },
  },
];

const VERSION_ESQUEMA = MIGRACIONES.at(-1).version;

function migrar(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS migraciones_esquema (
    version INTEGER PRIMARY KEY,
    nombre  TEXT NOT NULL,
    aplicada_en INTEGER NOT NULL
  )`);

  const aplicadas = new Map(
    db.prepare("SELECT version, nombre FROM migraciones_esquema").all().map((f) => [f.version, f.nombre]),
  );

  const maxAplicada = Math.max(0, ...aplicadas.keys());
  if (maxAplicada > VERSION_ESQUEMA) {
    throw new Error(
      `La base de datos está en la versión ${maxAplicada} y este código solo conoce hasta la ` +
      `${VERSION_ESQUEMA}. Actualiza el código o restaura una copia anterior.`,
    );
  }

  for (const migracion of MIGRACIONES) {
    const nombrePrevio = aplicadas.get(migracion.version);
    if (nombrePrevio != null) {
      if (nombrePrevio !== migracion.nombre) {
        throw new Error(
          `La migración ${migracion.version} se aplicó como "${nombrePrevio}" y ahora se llama ` +
          `"${migracion.nombre}". Las versiones no se reutilizan.`,
        );
      }
      continue;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      migracion.aplicar(db);
      db.prepare("INSERT INTO migraciones_esquema (version, nombre, aplicada_en) VALUES (?, ?, ?)")
        .run(migracion.version, migracion.nombre, Date.now());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Apertura
// ---------------------------------------------------------------------------

export function rutaBase() {
  return process.env.DATABASE_PATH || join(process.cwd(), "data", "pmd.sqlite");
}

export function abrirBase(ruta = rutaBase()) {
  mkdirSync(dirname(ruta), { recursive: true });
  const db = new DatabaseSync(ruta);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  migrar(db);
  return db;
}

export { VERSION_ESQUEMA };

/** BEGIN IMMEDIATE para que el bloqueo de escritura se tome al principio y busy_timeout sirva. */
function enTransaccion(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const resultado = fn();
    db.exec("COMMIT");
    return resultado;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Conversión fila <-> sesión
// ---------------------------------------------------------------------------

/** La forma que viaja por JSON y que consume compartido/linea-temporal.mjs. */
function aSesion(fila) {
  if (!fila) return null;
  return {
    id: fila.id,
    estado: fila.estado,
    origen: fila.origen,
    plan: JSON.parse(fila.plan_json),
    checklist: JSON.parse(fila.checklist_json),
    creadaEn: fila.creada_en,
    iniciadaEn: fila.iniciada_en,
    pausaAcumuladaMs: fila.pausa_acumulada_ms,
    pausadaDesde: fila.pausada_desde,
    desfaseMs: fila.desfase_ms,
    desfaseTrabajoMs: fila.desfase_trabajo_ms,
    saltos: fila.saltos,
    duracionPlanMs: fila.duracion_plan_ms,
    version: fila.version,
    terminadaEn: fila.terminada_en,
    vividoMs: fila.vivido_ms,
    trabajoMs: fila.trabajo_ms,
    completada: fila.completada === 1,
  };
}

// ---------------------------------------------------------------------------
// Consultas
// ---------------------------------------------------------------------------

export function crearAlmacen(db) {
  const q = {
    activa: db.prepare("SELECT * FROM sesiones WHERE estado = 'activa'"),
    porId: db.prepare("SELECT * FROM sesiones WHERE id = ?"),
    insertar: db.prepare(`INSERT INTO sesiones
      (id, estado, origen, plan_json, checklist_json, creada_en, iniciada_en,
       duracion_plan_ms, version, actualizada_en)
      VALUES (?, 'activa', ?, ?, ?, ?, ?, ?, 1, ?)`),
    actualizarAnclas: db.prepare(`UPDATE sesiones SET
       pausa_acumulada_ms = ?, pausada_desde = ?, desfase_ms = ?, desfase_trabajo_ms = ?,
       saltos = ?, version = version + 1, actualizada_en = ?
      WHERE id = ? AND version = ?`),
    actualizarChecklist: db.prepare(
      "UPDATE sesiones SET checklist_json = ?, version = version + 1, actualizada_en = ? WHERE id = ?",
    ),
    cerrar: db.prepare(`UPDATE sesiones SET
       estado = ?, checklist_json = ?, terminada_en = ?, vivido_ms = ?, trabajo_ms = ?,
       completada = ?, pausa_acumulada_ms = ?, pausada_desde = NULL,
       version = version + 1, actualizada_en = ?
      WHERE id = ?`),
    historial: db.prepare(`SELECT * FROM sesiones
      WHERE estado = 'terminada' AND iniciada_en < ?
      ORDER BY iniciada_en DESC LIMIT ?`),
    borrarSesion: db.prepare("DELETE FROM sesiones WHERE id = ?"),
    plantillas: db.prepare("SELECT * FROM plantillas ORDER BY COALESCE(usada_en, creada_en) DESC"),
    insertarPlantilla: db.prepare(
      "INSERT INTO plantillas (id, nombre, plan_json, creada_en) VALUES (?, ?, ?, ?)",
    ),
    borrarPlantilla: db.prepare("DELETE FROM plantillas WHERE id = ?"),
    tocarPlantilla: db.prepare("UPDATE plantillas SET usada_en = ? WHERE id = ?"),
  };

  return {
    db,

    sesionActiva: () => aSesion(q.activa.get()),
    sesionPorId: (id) => aSesion(q.porId.get(id)),

    crearSesion({ plan, checklist, origen, duracionPlanMs, ahora }) {
      const id = randomUUID();
      enTransaccion(db, () => {
        q.insertar.run(
          id, origen, JSON.stringify(plan), JSON.stringify(checklist),
          ahora, ahora, duracionPlanMs, ahora,
        );
      });
      return aSesion(q.porId.get(id));
    },

    /**
     * Escribe las anclas comprobando la versión. Devuelve la sesión nueva, o null si otra
     * pestaña se adelantó (el manejador lo traduce a 409).
     */
    guardarAnclas(sesion, cambios, ahora) {
      const siguiente = { ...sesion, ...cambios };
      const resultado = q.actualizarAnclas.run(
        siguiente.pausaAcumuladaMs, siguiente.pausadaDesde, siguiente.desfaseMs,
        siguiente.desfaseTrabajoMs, siguiente.saltos, ahora, sesion.id, sesion.version,
      );
      if (resultado.changes === 0) return null;
      return aSesion(q.porId.get(sesion.id));
    },

    guardarChecklist(id, checklist, ahora) {
      q.actualizarChecklist.run(JSON.stringify(checklist), ahora, id);
      return aSesion(q.porId.get(id));
    },

    cerrarSesion(sesion, { estado, checklist, resumen, ahora }) {
      enTransaccion(db, () => {
        q.cerrar.run(
          estado,
          JSON.stringify(checklist),
          resumen.terminadaEn,
          resumen.vividoMs,
          resumen.trabajoMs,
          resumen.completada ? 1 : 0,
          resumen.pausaTotalMs,
          ahora,
          sesion.id,
        );
      });
      return aSesion(q.porId.get(sesion.id));
    },

    historial({ limite = 40, antesDe = Number.MAX_SAFE_INTEGER } = {}) {
      // Pedimos una de más para saber si hay página siguiente sin un COUNT aparte.
      const filas = q.historial.all(antesDe, limite + 1);
      const hayMas = filas.length > limite;
      return { sesiones: filas.slice(0, limite).map(aSesion), hayMas };
    },

    borrarSesion: (id) => q.borrarSesion.run(id).changes > 0,

    plantillas: () => q.plantillas.all().map((f) => ({
      id: f.id, nombre: f.nombre, plan: JSON.parse(f.plan_json),
      creadaEn: f.creada_en, usadaEn: f.usada_en,
    })),

    crearPlantilla({ nombre, plan, ahora }) {
      const id = randomUUID();
      q.insertarPlantilla.run(id, nombre, JSON.stringify(plan), ahora);
      return { id, nombre, plan, creadaEn: ahora, usadaEn: null };
    },

    borrarPlantilla: (id) => q.borrarPlantilla.run(id).changes > 0,
    tocarPlantilla: (id, ahora) => q.tocarPlantilla.run(ahora, id).changes > 0,

    saludOk() {
      db.prepare("SELECT 1").get();
      return true;
    },
  };
}
