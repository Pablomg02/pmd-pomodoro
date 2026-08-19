// El estado de la aplicación: un objeto explícito, mutaciones por funciones nombradas y un
// único aviso a los suscriptores. Sin framework, pero con disciplina.

export const estado = {
  vista: "configurador",           // configurador | sesion | resumen | historial
  configurador: {
    pestana: "basico",
    basico: { trabajoMin: 25, descansoMin: 5, repeticiones: 4 },
    plan: [],                      // la fuente de verdad; básico la genera, avanzado la edita
    tocadoAMano: false,
  },
  checklist: [],                   // vive en las tres etapas: configuración, sesión y resumen
  sesion: null,
  resumenSesion: null,
  plantillas: [],
  historial: { sesiones: [], hayMas: false, cargando: false },
  // El ruido marrón empieza apagado: es algo que se enciende a propósito, no por defecto.
  sonido: {
    volumenMusica: 0.7, volumenRuido: 0, volumenAlarma: 0.8,
    silenciado: false, desbloqueado: false,
  },
  desfaseRelojMs: 0,               // ahoraServidor - Date.now()
};

const suscriptores = new Set();

export function suscribir(fn) {
  suscriptores.add(fn);
  return () => suscriptores.delete(fn);
}

// Varias mutaciones seguidas provocan un solo pintado.
let pendiente = false;
export function emitir() {
  if (pendiente) return;
  pendiente = true;
  queueMicrotask(() => {
    pendiente = false;
    for (const fn of suscriptores) fn(estado);
  });
}

/**
 * El reloj de referencia es el de la Raspberry, no el del navegador: las anclas de la sesión
 * están en su escala. Un portátil con la hora desviada mostraría mal el restante.
 */
export function ahora() {
  return Date.now() + estado.desfaseRelojMs;
}

export function ajustarReloj(ahoraServidorMs) {
  if (typeof ahoraServidorMs !== "number") return;
  // Ignoramos el RTT/2: en una tailnet local es despreciable frente a lo que queremos corregir.
  estado.desfaseRelojMs = ahoraServidorMs - Date.now();
}

export function nuevoIdTarea() {
  return crypto.randomUUID?.() ?? `t${Math.random().toString(36).slice(2, 10)}`;
}
