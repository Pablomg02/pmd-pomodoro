// Envoltorio de fetch. Se encarga de dos cosas además de pedir: sincronizar el reloj con cada
// respuesta y traducir los errores a algo que se pueda enseñar.
import { ajustarReloj } from "./estado.mjs";

export class ErrorApi extends Error {
  constructor(estadoHttp, codigo, mensaje) {
    super(mensaje);
    this.estadoHttp = estadoHttp;
    this.codigo = codigo;
  }
}

async function pedir(ruta, opciones = {}) {
  let respuesta;
  try {
    respuesta = await fetch(ruta, {
      ...opciones,
      headers: opciones.body ? { "Content-Type": "application/json" } : undefined,
    });
  } catch {
    throw new ErrorApi(0, "sin_red", "No se puede hablar con el servidor.");
  }

  if (respuesta.status === 204) return null;

  let cuerpo = null;
  try {
    cuerpo = await respuesta.json();
  } catch {
    if (respuesta.ok) return null;
  }

  if (cuerpo?.ahoraMs) ajustarReloj(cuerpo.ahoraMs);

  if (!respuesta.ok) {
    throw new ErrorApi(
      respuesta.status,
      cuerpo?.error?.codigo ?? "desconocido",
      cuerpo?.error?.mensaje ?? "Algo ha ido mal.",
    );
  }
  return cuerpo;
}

const enviar = (ruta, metodo, cuerpo) =>
  pedir(ruta, { method: metodo, body: JSON.stringify(cuerpo ?? {}) });

export const api = {
  estadoInicial: () => pedir("/api/estado"),

  crearSesion: (plan, checklist, origen) =>
    enviar("/api/sesiones", "POST", { plan, checklist, origen }),

  sesionActiva: () => pedir("/api/sesiones/activa"),
  sesionPorId: (id) => pedir(`/api/sesiones/${encodeURIComponent(id)}`),

  pausar: (version) => enviar("/api/sesiones/activa/pausa", "POST", { version }),
  reanudar: (version) => enviar("/api/sesiones/activa/reanudar", "POST", { version }),
  saltar: (version, indiceEsperado) =>
    enviar("/api/sesiones/activa/saltar", "POST", { version, indiceEsperado }),
  terminar: (items) => enviar("/api/sesiones/activa/terminar", "POST", { items }),
  descartar: () => pedir("/api/sesiones/activa", { method: "DELETE" }),
  guardarChecklist: (items) => enviar("/api/sesiones/activa/checklist", "PUT", { items }),

  historial: (antesDe) =>
    pedir(`/api/historial?limite=60${antesDe ? `&antesDe=${antesDe}` : ""}`),
  borrarDelHistorial: (id) =>
    pedir(`/api/historial/${encodeURIComponent(id)}`, { method: "DELETE" }),

  plantillas: () => pedir("/api/plantillas"),
  crearPlantilla: (nombre, plan) => enviar("/api/plantillas", "POST", { nombre, plan }),
  borrarPlantilla: (id) => pedir(`/api/plantillas/${encodeURIComponent(id)}`, { method: "DELETE" }),
  usarPlantilla: (id) => enviar(`/api/plantillas/${encodeURIComponent(id)}`, "POST", {}),
};

/**
 * Al cerrar la pestaña, vacía los cambios de checklist que estuvieran esperando al antirrebote.
 * sendBeacon sobrevive a la descarga de la página; un fetch normal, no.
 */
export function enviarChecklistAlSalir(items) {
  if (!navigator.sendBeacon) return;
  // sendBeacon no permite fijar cabeceras: se usa un Blob con el tipo correcto.
  const carga = new Blob([JSON.stringify({ items })], { type: "application/json" });
  navigator.sendBeacon("/api/sesiones/activa/checklist", carga);
}
