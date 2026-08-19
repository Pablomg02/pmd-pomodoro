// Manejadores JSON. El servidor no cuenta el tiempo: aplica las acciones sobre las anclas y deja
// que compartido/linea-temporal.mjs reconstruya el estado cuando se lo preguntan.
import {
  validarPlan, validarChecklist, duracionPlanMs,
  reconstruirLinea, aplicarSalto, resumen, LIMITES,
} from "../compartido/linea-temporal.mjs";
import { json, error, sinContenido } from "./respuesta.mjs";
import { VERSION_ESQUEMA } from "./db.mjs";

// Una sesión pausada y olvidada bloquearía para siempre el índice de "una sola activa", así que
// se archiva sola. Los márgenes son generosos a propósito: quien desborda de madrugada debe
// encontrarse su resumen por la mañana.
const PAUSA_MAXIMA_MS = 24 * 3600_000;
const GRACIA_DESBORDE_MS = 12 * 3600_000;

/** Añade a la sesión el estado ya calculado, para que el cliente pinte sin esperar. */
function conLinea(sesion, ahora) {
  if (!sesion) return null;
  const linea = reconstruirLinea(sesion, ahora);
  return { ...sesion, linea, caducada: estaCaducada(sesion, linea, ahora) };
}

function estaCaducada(sesion, linea, ahora) {
  if (sesion.estado !== "activa") return false;
  if (sesion.pausadaDesde != null) return ahora - sesion.pausadaDesde > PAUSA_MAXIMA_MS;
  if (linea.desbordada) return ahora - linea.finImplicitoMs > GRACIA_DESBORDE_MS;
  return false;
}

/**
 * Archiva la sesión activa si lleva demasiado abandonada. Se llama al arrancar y al principio de
 * cada manejador que escribe — nunca desde un GET, que debe seguir siendo seguro.
 */
export function reconciliar(almacen, ahora = Date.now()) {
  const sesion = almacen.sesionActiva();
  if (!sesion) return null;
  const linea = reconstruirLinea(sesion, ahora);
  if (!estaCaducada(sesion, linea, ahora)) return null;

  // Se cierra en el instante en que dejó de vivir, no en el que nos hemos dado cuenta.
  const finEn = sesion.pausadaDesde != null ? sesion.pausadaDesde : linea.finImplicitoMs;
  return almacen.cerrarSesion(sesion, {
    estado: "terminada",
    checklist: sesion.checklist,
    resumen: resumen(sesion, finEn),
    ahora,
  });
}

// ---------------------------------------------------------------------------

export function crearApi(almacen) {
  /** Comprueba la versión que trae el cliente contra la de la fila. */
  function versionOk(res, sesion, cuerpo) {
    if (cuerpo?.version != null && cuerpo.version !== sesion.version) {
      error(res, 409, "version_obsoleta",
        "Otra pestaña ha cambiado la sesión. Recarga para ver el estado real.");
      return false;
    }
    return true;
  }

  function exigirActiva(res) {
    const sesion = almacen.sesionActiva();
    if (!sesion) {
      error(res, 404, "sin_sesion", "No hay ninguna sesión en curso.");
      return null;
    }
    return sesion;
  }

  /** Aplica un cambio de anclas traduciendo el choque de versiones a 409. */
  function escribirAnclas(res, sesion, cambios, ahora) {
    const actualizada = almacen.guardarAnclas(sesion, cambios, ahora);
    if (!actualizada) {
      error(res, 409, "version_obsoleta", "La sesión ha cambiado mientras tanto. Recarga.");
      return null;
    }
    return actualizada;
  }

  return {
    salud(req, res) {
      try {
        almacen.saludOk();
        json(res, 200, { estado: "ok", esquema: VERSION_ESQUEMA });
      } catch (fallo) {
        error(res, 503, "base_no_disponible", fallo.message);
      }
    },

    // Todo lo que necesita el arranque del cliente en un solo viaje.
    estado(req, res) {
      const ahora = Date.now();
      json(res, 200, {
        sesion: conLinea(almacen.sesionActiva(), ahora),
        plantillas: almacen.plantillas(),
      });
    },

    crearSesion(req, res, cuerpo) {
      const ahora = Date.now();
      reconciliar(almacen, ahora);

      if (almacen.sesionActiva()) {
        return error(res, 409, "sesion_ya_activa",
          "Ya hay una sesión en curso. Termínala o descártala antes de empezar otra.");
      }

      let plan, checklist;
      try {
        plan = validarPlan(cuerpo?.plan);
        checklist = validarChecklist(cuerpo?.checklist);
      } catch (fallo) {
        return error(res, 400, "plan_invalido", fallo.message);
      }

      const sesion = almacen.crearSesion({
        plan,
        checklist,
        origen: cuerpo?.origen === "avanzado" ? "avanzado" : "basico",
        duracionPlanMs: duracionPlanMs(plan),
        ahora,
      });
      json(res, 201, { sesion: conLinea(sesion, ahora) });
    },

    sesionActiva(req, res) {
      const sesion = almacen.sesionActiva();
      if (!sesion) return sinContenido(res);
      json(res, 200, { sesion: conLinea(sesion, Date.now()) });
    },

    sesionPorId(req, res, id) {
      const sesion = almacen.sesionPorId(id);
      if (!sesion) return error(res, 404, "no_encontrada", "Esa sesión no existe.");
      json(res, 200, { sesion: conLinea(sesion, Date.now()) });
    },

    pausar(req, res, cuerpo) {
      const ahora = Date.now();
      reconciliar(almacen, ahora);
      const sesion = exigirActiva(res);
      if (!sesion || !versionOk(res, sesion, cuerpo)) return;
      if (sesion.pausadaDesde != null) {
        return json(res, 200, { sesion: conLinea(sesion, ahora) }); // idempotente
      }
      const actualizada = escribirAnclas(res, sesion, { pausadaDesde: ahora }, ahora);
      if (actualizada) json(res, 200, { sesion: conLinea(actualizada, ahora) });
    },

    reanudar(req, res, cuerpo) {
      const ahora = Date.now();
      reconciliar(almacen, ahora);
      const sesion = exigirActiva(res);
      if (!sesion || !versionOk(res, sesion, cuerpo)) return;
      if (sesion.pausadaDesde == null) {
        return json(res, 200, { sesion: conLinea(sesion, ahora) });
      }
      const cambios = {
        pausaAcumuladaMs: sesion.pausaAcumuladaMs + (ahora - sesion.pausadaDesde),
        pausadaDesde: null,
      };
      const actualizada = escribirAnclas(res, sesion, cambios, ahora);
      if (actualizada) json(res, 200, { sesion: conLinea(actualizada, ahora) });
    },

    saltar(req, res, cuerpo) {
      const ahora = Date.now();
      reconciliar(almacen, ahora);
      const sesion = exigirActiva(res);
      if (!sesion || !versionOk(res, sesion, cuerpo)) return;

      const linea = reconstruirLinea(sesion, ahora);
      if (linea.desbordada) {
        return error(res, 409, "sesion_desbordada", "La sesión ya ha terminado su plan.");
      }
      // Protege del caso en que el límite de fase se cruzó entre pintar el botón y pulsarlo.
      if (cuerpo?.indiceEsperado != null && cuerpo.indiceEsperado !== linea.indice) {
        return error(res, 409, "fase_desincronizada",
          "La fase ha cambiado mientras pulsabas. Vuelve a intentarlo.");
      }

      const { indiceSaltado, restanteMs, ...cambios } = aplicarSalto(sesion, ahora);
      const actualizada = escribirAnclas(res, sesion, cambios, ahora);
      if (actualizada) json(res, 200, { sesion: conLinea(actualizada, ahora) });
    },

    checklist(req, res, cuerpo) {
      const sesion = exigirActiva(res);
      if (!sesion) return;
      let items;
      try {
        items = validarChecklist(cuerpo?.items);
      } catch (fallo) {
        return error(res, 400, "checklist_invalida", fallo.message);
      }
      const actualizada = almacen.guardarChecklist(sesion.id, items, Date.now());
      json(res, 200, { sesion: conLinea(actualizada, Date.now()) });
    },

    // El cuerpo trae la checklist completa: así el último tic marcado justo antes de pulsar
    // "Terminar" no puede perderse en un antirrebote pendiente.
    terminar(req, res, cuerpo) {
      const ahora = Date.now();
      const sesion = exigirActiva(res);
      if (!sesion) return;

      let items = sesion.checklist;
      if (cuerpo?.items != null) {
        try {
          items = validarChecklist(cuerpo.items);
        } catch (fallo) {
          return error(res, 400, "checklist_invalida", fallo.message);
        }
      }

      const linea = reconstruirLinea(sesion, ahora);
      // Si el plan ya se había consumido, la sesión terminó entonces, no ahora.
      const finEn = linea.desbordada ? linea.finImplicitoMs : ahora;
      const cerrada = almacen.cerrarSesion(sesion, {
        estado: "terminada",
        checklist: items,
        resumen: resumen(sesion, finEn),
        ahora,
      });
      json(res, 200, { sesion: cerrada });
    },

    descartar(req, res) {
      const sesion = exigirActiva(res);
      if (!sesion) return;
      almacen.borrarSesion(sesion.id);
      sinContenido(res);
    },

    historial(req, res, url) {
      const limite = Math.min(200, Math.max(1, Number(url.searchParams.get("limite")) || 60));
      const antesDe = Number(url.searchParams.get("antesDe")) || Number.MAX_SAFE_INTEGER;
      const { sesiones, hayMas } = almacen.historial({ limite, antesDe });
      json(res, 200, { sesiones, hayMas });
    },

    borrarDelHistorial(req, res, id) {
      const sesion = almacen.sesionPorId(id);
      if (!sesion) return error(res, 404, "no_encontrada", "Esa sesión no existe.");
      if (sesion.estado === "activa") {
        return error(res, 409, "sesion_activa", "No se puede borrar la sesión en curso.");
      }
      almacen.borrarSesion(id);
      sinContenido(res);
    },

    plantillas(req, res) {
      json(res, 200, { plantillas: almacen.plantillas() });
    },

    crearPlantilla(req, res, cuerpo) {
      const nombre = typeof cuerpo?.nombre === "string" ? cuerpo.nombre.trim().slice(0, 60) : "";
      if (!nombre) return error(res, 400, "nombre_vacio", "La plantilla necesita un nombre.");
      let plan;
      try {
        plan = validarPlan(cuerpo?.plan);
      } catch (fallo) {
        return error(res, 400, "plan_invalido", fallo.message);
      }
      if (almacen.plantillas().length >= 40) {
        return error(res, 409, "demasiadas_plantillas", "Ya tienes 40 plantillas guardadas.");
      }
      json(res, 201, { plantilla: almacen.crearPlantilla({ nombre, plan, ahora: Date.now() }) });
    },

    borrarPlantilla(req, res, id) {
      if (!almacen.borrarPlantilla(id)) {
        return error(res, 404, "no_encontrada", "Esa plantilla no existe.");
      }
      sinContenido(res);
    },

    usarPlantilla(req, res, id) {
      if (!almacen.tocarPlantilla(id, Date.now())) {
        return error(res, 404, "no_encontrada", "Esa plantilla no existe.");
      }
      sinContenido(res);
    },
  };
}

export { LIMITES };
