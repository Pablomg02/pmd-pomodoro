// Lógica pura de planes y fases. La cargan tanto el servidor (por ruta relativa) como el
// navegador (como /compartido/linea-temporal.mjs), así que aquí no puede haber ni un import.
//
// La idea central: nadie cuenta el tiempo. Se guardan cuatro anclas y el plan, y la posición en
// la sesión es una FUNCIÓN del reloj de pared:
//
//   transcurrido(ahora) = (ahora - iniciadaEn) - pausaAcumuladaMs - pausaViva + desfaseMs
//
// Esa magnitud es un eje virtual que el plan parte en fases. Por eso da igual que la pestaña
// haya estado cerrada seis horas y se hayan cumplido nueve cambios de fase: las transiciones no
// son eventos que alguien tenga que registrar, son la partición del eje.
//
// Saltar de fase es, sencillamente, adelantar ese reloj virtual lo que quedaba de fase.

export const LIMITES = {
  maxFases: 40,
  minSegundosFase: 5,
  maxSegundosFase: 14400, // 4 h
  maxItemsChecklist: 60,
  maxLongitudTexto: 200,
  maxLongitudNombre: 60,
  maxRepeticiones: 20,
};

export const TIPOS_FASE = ["trabajo", "descanso"];

// ---------------------------------------------------------------------------
// Planes
// ---------------------------------------------------------------------------

/** Genera el plan alterno trabajo/descanso de la pestaña Básico. */
export function planBasico({ trabajoSegundos, descansoSegundos, repeticiones }) {
  const fases = [];
  for (let vuelta = 0; vuelta < repeticiones; vuelta += 1) {
    fases.push({ nombre: "Trabajo", tipo: "trabajo", segundos: trabajoSegundos });
    // El último descanso sobra: la sesión termina cuando termina de trabajar.
    if (vuelta < repeticiones - 1) {
      fases.push({ nombre: "Descanso", tipo: "descanso", segundos: descansoSegundos });
    }
  }
  return fases;
}

/** Valida y sanea un plan venido del cliente. Lanza Error con mensaje en español. */
export function validarPlan(plan) {
  if (!Array.isArray(plan) || plan.length === 0) {
    throw new Error("El plan necesita al menos una fase.");
  }
  if (plan.length > LIMITES.maxFases) {
    throw new Error(`El plan no puede tener más de ${LIMITES.maxFases} fases.`);
  }
  return plan.map((fase, indice) => {
    const segundos = Number(fase?.segundos);
    if (!Number.isInteger(segundos) || segundos < LIMITES.minSegundosFase || segundos > LIMITES.maxSegundosFase) {
      throw new Error(`La duración de la fase ${indice + 1} no es válida.`);
    }
    const tipo = TIPOS_FASE.includes(fase?.tipo) ? fase.tipo : "trabajo";
    const nombre = recortar(fase?.nombre, LIMITES.maxLongitudNombre)
      || (tipo === "trabajo" ? "Trabajo" : "Descanso");
    return { nombre, tipo, segundos };
  });
}

export function validarChecklist(items) {
  if (items == null) return [];
  if (!Array.isArray(items)) throw new Error("La checklist no es una lista.");
  if (items.length > LIMITES.maxItemsChecklist) {
    throw new Error(`La checklist no puede tener más de ${LIMITES.maxItemsChecklist} tareas.`);
  }
  return items
    .map((item) => ({
      id: typeof item?.id === "string" && item.id.length <= 64 ? item.id : nuevoId(),
      texto: recortar(item?.texto, LIMITES.maxLongitudTexto),
      hecho: Boolean(item?.hecho),
    }))
    .filter((item) => item.texto.length > 0);
}

function recortar(valor, maximo) {
  if (typeof valor !== "string") return "";
  return valor.trim().slice(0, maximo);
}

function nuevoId() {
  return `t${Math.random().toString(36).slice(2, 10)}`;
}

export function duracionPlanMs(plan) {
  return plan.reduce((total, fase) => total + fase.segundos * 1000, 0);
}

// ---------------------------------------------------------------------------
// El eje virtual
// ---------------------------------------------------------------------------

/**
 * Posición en el eje virtual en el instante `ahora`.
 * Estando en pausa, `pausaViva` crece exactamente igual que `ahora - iniciadaEn`, así que el
 * resultado queda congelado sin necesidad de ningún temporizador.
 */
export function transcurridoEn(sesion, ahora) {
  const pausaViva = sesion.pausadaDesde == null ? 0 : ahora - sesion.pausadaDesde;
  const transcurrido = ahora - sesion.iniciadaEn - sesion.pausaAcumuladaMs - pausaViva + sesion.desfaseMs;
  // Un reloj que retrocede (la Raspberry no tiene RTC y ajusta por NTP al arrancar) no puede
  // hacer que la sesión vuelva atrás.
  return transcurrido < 0 ? 0 : transcurrido;
}

/**
 * Reconstruye el estado de la sesión en el instante `ahora`.
 *
 * Devuelve { transcurridoMs, indice, transcurridoEnFaseMs, restanteMs, pausada, desbordada }
 * con `indice: null` y `desbordada: true` si el plan ya se consumió entero.
 */
export function reconstruirLinea(sesion, ahora) {
  const transcurrido = transcurridoEn(sesion, ahora);
  const pausada = sesion.pausadaDesde != null;
  const plan = sesion.plan;

  let acumulado = 0;
  for (let i = 0; i < plan.length; i += 1) {
    const fin = acumulado + plan[i].segundos * 1000;
    // Intervalo semiabierto [inicio, fin): en el instante exacto del límite ya estás en la fase
    // siguiente. Así la partición es inequívoca y saltar cuadra con avanzar el reloj.
    if (transcurrido < fin) {
      return {
        transcurridoMs: transcurrido,
        indice: i,
        fase: plan[i],
        transcurridoEnFaseMs: transcurrido - acumulado,
        restanteMs: fin - transcurrido,
        pausada,
        desbordada: false,
      };
    }
    acumulado = fin;
  }

  return {
    transcurridoMs: transcurrido,
    indice: null,
    fase: null,
    transcurridoEnFaseMs: 0,
    restanteMs: 0,
    pausada,
    desbordada: true,
    excedenteMs: transcurrido - acumulado,
    // Cuándo terminó de verdad, no cuándo el usuario volvió a abrir la pestaña.
    finImplicitoMs: muroDe(sesion, acumulado),
  };
}

/**
 * Inversa de `transcurridoEn`: en qué instante de reloj de pared cae un punto del eje virtual.
 * Solo vale mientras no haya más pausas ni saltos, por eso el cliente la recalcula tras cada
 * acción. Es la función que alimenta al programador de alarmas.
 */
export function muroDe(sesion, virtualMs) {
  return sesion.iniciadaEn + sesion.pausaAcumuladaMs - sesion.desfaseMs + virtualMs;
}

/** Los límites de fase todavía por delante, en el eje virtual. El último es el fin de la sesión. */
export function limitesPendientes(sesion, transcurridoMs) {
  const limites = [];
  let acumulado = 0;
  for (let i = 0; i < sesion.plan.length; i += 1) {
    acumulado += sesion.plan[i].segundos * 1000;
    if (acumulado > transcurridoMs) limites.push({ indice: i, virtualMs: acumulado });
  }
  return limites;
}

/**
 * Saltar fase: adelanta el reloj virtual justo lo que quedaba. No toca el plan ni `iniciadaEn`.
 * Si la fase saltada era de trabajo, se apunta aparte el regalo para que el historial no cuente
 * como trabajado un tiempo que no se trabajó.
 */
export function aplicarSalto(sesion, ahora) {
  const linea = reconstruirLinea(sesion, ahora);
  if (linea.desbordada) return null;
  const esTrabajo = linea.fase.tipo === "trabajo";
  return {
    desfaseMs: sesion.desfaseMs + linea.restanteMs,
    desfaseTrabajoMs: sesion.desfaseTrabajoMs + (esTrabajo ? linea.restanteMs : 0),
    saltos: sesion.saltos + 1,
    indiceSaltado: linea.indice,
    restanteMs: linea.restanteMs,
  };
}

// ---------------------------------------------------------------------------
// Cierre y resumen
// ---------------------------------------------------------------------------

/**
 * Lo que va al historial. Ojo con la diferencia entre los dos relojes:
 *   - `transcurridoMs` incluye el tiempo "regalado" por los saltos.
 *   - `vividoMs` lo descuenta, así que es el tiempo que la sesión estuvo de verdad en marcha.
 * El historial usa siempre `vividoMs`: `terminadaEn - iniciadaEn` mentiría con cualquier pausa
 * larga, y sumar las fases enteras mentiría con cualquier salto.
 */
export function resumen(sesion, finEn) {
  const linea = reconstruirLinea(sesion, finEn);
  const transcurrido = linea.transcurridoMs;

  let trabajoVirtual = 0;
  let acumulado = 0;
  const fasesConsumidas = [];

  for (const fase of sesion.plan) {
    const duracion = fase.segundos * 1000;
    const vivido = Math.max(0, Math.min(duracion, transcurrido - acumulado));
    if (vivido > 0) {
      fasesConsumidas.push({
        nombre: fase.nombre,
        tipo: fase.tipo,
        ms: vivido,
        completa: vivido >= duracion,
      });
      if (fase.tipo === "trabajo") trabajoVirtual += vivido;
    }
    acumulado += duracion;
  }

  const pausaTotal = sesion.pausaAcumuladaMs
    + (sesion.pausadaDesde != null ? finEn - sesion.pausadaDesde : 0);

  return {
    terminadaEn: finEn,
    transcurridoMs: transcurrido,
    vividoMs: Math.max(0, transcurrido - sesion.desfaseMs),
    trabajoMs: Math.max(0, trabajoVirtual - sesion.desfaseTrabajoMs),
    pausaTotalMs: pausaTotal,
    saltos: sesion.saltos,
    completada: linea.desbordada,
    fasesConsumidas,
  };
}

// ---------------------------------------------------------------------------
// Formato
// ---------------------------------------------------------------------------

/** m:ss, o h:mm:ss si pasa de la hora. Se usa en el contador y en el historial. */
export function formatearDuracion(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const horas = Math.floor(total / 3600);
  const minutos = Math.floor((total % 3600) / 60);
  const segundos = total % 60;
  const dd = (n) => String(n).padStart(2, "0");
  if (horas > 0) return `${horas}:${dd(minutos)}:${dd(segundos)}`;
  return `${minutos}:${dd(segundos)}`;
}

/** "1 h 25 min" — para el historial, donde los segundos no aportan nada. */
export function duracionLegible(ms) {
  const minutos = Math.round(ms / 60000);
  if (minutos < 60) return `${minutos} min`;
  const horas = Math.floor(minutos / 60);
  const resto = minutos % 60;
  return resto === 0 ? `${horas} h` : `${horas} h ${resto} min`;
}
