// Orquestador: arranque, enrutado y las acciones que hablan con el servidor.
import { estado, suscribir, emitir, ahora, ajustarReloj } from "./estado.mjs";
import { api, ErrorApi, enviarChecklistAlSalir } from "./api.mjs";
import { crearChecklist } from "./checklist.mjs";
import { montarConfigurador, pintarConfigurador, guardarBorrador } from "./configurador.mjs";
import { montarSesion, pintarSesion, pintarResumen, pararBucle } from "./sesion.mjs";
import { montarHistorial, pintarHistorial, cargarHistorial } from "./historial.mjs";
import { arrancarFondo } from "./fondo.mjs";
import {
  iniciarAudio, desbloquear, estaDesbloqueado, seguirSesion,
  aplicarVolumenes, alternarSilencio, alCambiarEstadoDeAudio, fijarAccionesDeMedios,
  arrancarPrueba, pararPrueba, probarAlarma, haySonidoEnMarcha,
} from "./audio.mjs";
import { reconstruirLinea, formatearDuracion, resumen } from "/compartido/linea-temporal.mjs";

const RETRASO_CHECKLIST_MS = 600;

let checklistConfig, checklistSesion, checklistResumen;
let temporizadorChecklist = null;
let checklistPendiente = null;

// ---------------------------------------------------------------------------
// Avisos
// ---------------------------------------------------------------------------

const brindis = document.getElementById("brindis");
let temporizadorBrindis = null;

function avisar(mensaje) {
  brindis.textContent = mensaje;
  brindis.dataset.visible = "si";
  clearTimeout(temporizadorBrindis);
  temporizadorBrindis = setTimeout(() => { brindis.dataset.visible = "no"; }, 3600);
}

// ---------------------------------------------------------------------------
// Enrutado
// ---------------------------------------------------------------------------

function rutaDe(vista) {
  if (vista === "historial") return "/historial";
  if (vista === "sesion" && estado.sesion) return `/sesion/${estado.sesion.id}`;
  return "/";
}

function ir(vista, { reemplazar = false } = {}) {
  estado.vista = vista;
  const ruta = rutaDe(vista);
  if (location.pathname !== ruta) {
    history[reemplazar ? "replaceState" : "pushState"]({ vista }, "", ruta);
  }
  emitir();
}

function vistaDeLaUrl() {
  if (location.pathname.startsWith("/historial")) return "historial";
  if (location.pathname.startsWith("/sesion")) return "sesion";
  return "configurador";
}

window.addEventListener("popstate", () => {
  const vista = vistaDeLaUrl();
  // No se puede entrar en la sesión si ya no hay ninguna.
  estado.vista = vista === "sesion" && !estado.sesion ? "configurador" : vista;
  if (estado.vista === "historial") cargarHistorial();
  emitir();
});

document.addEventListener("click", (evento) => {
  const enlace = evento.target.closest("a[data-enlace]");
  if (!enlace || evento.metaKey || evento.ctrlKey || evento.shiftKey) return;
  evento.preventDefault();
  const destino = enlace.getAttribute("href") === "/historial" ? "historial" : "configurador";
  if (destino === "historial") cargarHistorial();
  ir(destino);
});

// ---------------------------------------------------------------------------
// Pintado
// ---------------------------------------------------------------------------

function pintar() {
  document.body.dataset.vista = estado.vista;
  for (const seccion of document.querySelectorAll(".vista")) {
    seccion.hidden = seccion.dataset.vista !== estado.vista;
  }

  // El menú de sonido está disponible desde el configurador, para dejar el volumen a punto antes
  // de empezar. Y se queda visible en todas las vistas: si no, una prueba de sonido en marcha
  // podría quedarse sonando sin ningún sitio donde pararla.
  document.getElementById("sonido").hidden = false;
  document.getElementById("sonido").dataset.silenciado = estado.sonido.silenciado ? "si" : "no";
  document.getElementById("aviso-audio").hidden =
    estado.vista !== "sesion" || estaDesbloqueado();
  pintarBotonPrueba();

  if (estado.vista !== "sesion") pararBucle();

  if (estado.vista === "configurador") {
    pintarConfigurador();
    checklistConfig.fijar(estado.checklist);
  } else if (estado.vista === "sesion") {
    checklistSesion.fijar(estado.sesion?.checklist ?? []);
    pintarSesion();
  } else if (estado.vista === "resumen") {
    checklistResumen.fijar(estado.checklist);
    pintarResumen();
  } else if (estado.vista === "historial") {
    pintarHistorial();
  }
}

// ---------------------------------------------------------------------------
// Acciones sobre la sesión
// ---------------------------------------------------------------------------

function adoptar(respuesta) {
  estado.sesion = respuesta?.sesion ?? null;
  // Si el usuario tenía cambios de checklist esperando al antirrebote, mandan ellos: la respuesta
  // del servidor es anterior a lo que acaba de escribir y no puede pisárselo.
  if (estado.sesion && checklistPendiente) {
    estado.sesion = { ...estado.sesion, checklist: checklistPendiente };
  }
  estado.checklist = estado.sesion?.checklist ?? estado.checklist;
  seguirSesion(estado.sesion);
  emitir();
}

async function conError(accion) {
  try {
    return await accion();
  } catch (fallo) {
    avisar(fallo instanceof ErrorApi ? fallo.message : "Algo ha ido mal.");
    // Si el servidor y nosotros discrepamos, él manda: recargamos su versión.
    if (fallo instanceof ErrorApi && fallo.estadoHttp === 409) await recargarSesion();
    return null;
  }
}

async function recargarSesion() {
  const respuesta = await api.sesionActiva().catch(() => null);
  if (respuesta) adoptar(respuesta);
  else {
    estado.sesion = null;
    seguirSesion(null);
    ir("configurador", { reemplazar: true });
  }
}

async function empezar() {
  // Desbloquear el audio TIENE que ocurrir dentro del gesto que lo pide, así que va primero.
  await desbloquear();
  const plan = estado.configurador.plan;
  if (plan.length === 0) return avisar("Añade al menos una fase.");

  const respuesta = await conError(() => api.crearSesion(
    plan,
    checklistConfig.obtener(),
    estado.configurador.tocadoAMano ? "avanzado" : "basico",
  ));
  if (!respuesta) return;
  adoptar(respuesta);
  ir("sesion");
}

async function alternarPausa() {
  const sesion = estado.sesion;
  if (!sesion) return;
  const pausada = sesion.pausadaDesde != null;
  const respuesta = await conError(() =>
    (pausada ? api.reanudar(sesion.version) : api.pausar(sesion.version)));
  if (respuesta) adoptar(respuesta);
}

async function saltar() {
  const sesion = estado.sesion;
  if (!sesion) return;
  const linea = reconstruirLinea(sesion, ahora());
  if (linea.desbordada) return;
  const respuesta = await conError(() => api.saltar(sesion.version, linea.indice));
  if (respuesta) adoptar(respuesta);
}

/**
 * "Terminar" no guarda todavía: pausa la sesión y enseña el resumen. La sesión se cierra al
 * pulsar "Guardar", de modo que los tics que se marquen en esa pantalla entran en el historial.
 * Pausar antes es lo que hace que el rato que pases repasando la lista no cuente como trabajado.
 */
async function terminar() {
  const sesion = estado.sesion;
  if (!sesion) return;
  await vaciarChecklistPendiente();

  if (sesion.pausadaDesde == null) {
    const respuesta = await conError(() => api.pausar(sesion.version));
    if (respuesta) adoptar(respuesta);
  }
  if (!estado.sesion) return;

  estado.checklist = checklistSesion.obtener();
  estado.resumenSesion = resumen(estado.sesion, ahora());
  estado.vista = "resumen";
  history.replaceState({ vista: "resumen" }, "", "/");
  emitir();
}

async function guardarResumen() {
  if (!estado.sesion) return ir("configurador", { reemplazar: true });
  const items = checklistResumen.obtener();
  const respuesta = await conError(() => api.terminar(items));
  if (!respuesta) return;

  const hechas = respuesta.sesion.checklist.filter((tarea) => tarea.hecho).length;
  estado.sesion = null;
  estado.resumenSesion = null;
  estado.checklist = [];
  seguirSesion(null);
  try { localStorage.removeItem("pmd.borrador"); } catch { /* da igual */ }
  checklistConfig.fijar([], { conservarFoco: false });
  avisar(`Sesión guardada${hechas > 0 ? ` · ${hechas} ${hechas === 1 ? "tarea hecha" : "tareas hechas"}` : ""}.`);
  ir("configurador", { reemplazar: true });
}

// ---------------------------------------------------------------------------
// Checklist: quién guarda en cada etapa
// ---------------------------------------------------------------------------

function programarGuardadoChecklist(items) {
  checklistPendiente = items;
  clearTimeout(temporizadorChecklist);
  temporizadorChecklist = setTimeout(vaciarChecklistPendiente, RETRASO_CHECKLIST_MS);
}

async function vaciarChecklistPendiente() {
  clearTimeout(temporizadorChecklist);
  if (!checklistPendiente || !estado.sesion) return;
  const items = checklistPendiente;
  checklistPendiente = null;
  try {
    const respuesta = await api.guardarChecklist(items);
    if (respuesta?.sesion && estado.sesion) {
      // Solo actualizamos la versión: la lista la manda el usuario, que está escribiendo.
      estado.sesion = { ...estado.sesion, version: respuesta.sesion.version, checklist: items };
    }
  } catch { /* se reintentará en el siguiente cambio o al terminar */ }
}

window.addEventListener("pagehide", () => {
  if (checklistPendiente && estado.sesion) enviarChecklistAlSalir(checklistPendiente);
});

// ---------------------------------------------------------------------------
// El diálogo de "tenías una sesión en curso"
// ---------------------------------------------------------------------------

async function preguntarQueHacer(sesion) {
  const dialogo = document.getElementById("dialogo-retomar");
  const linea = reconstruirLinea(sesion, ahora());

  const detalle = document.getElementById("dialogo-retomar-detalle");
  if (sesion.caducada) {
    detalle.textContent = "La dejaste hace mucho, así que probablemente ya no cuenta.";
  } else if (linea.desbordada) {
    detalle.textContent = "Su plan ya ha terminado del todo.";
  } else {
    detalle.textContent = `Ibas por «${linea.fase.nombre}»`
      + (linea.pausada
        ? `, en pausa con ${formatearDuracion(linea.restanteMs)} por delante.`
        : ` y quedan ${formatearDuracion(linea.restanteMs)}.`);
  }

  // Con la sesión muy pasada, lo sensato por defecto es archivarla.
  const porDefecto = (sesion.caducada || linea.desbordada) ? "terminar" : "reanudar";
  dialogo.querySelector(`[data-accion="${porDefecto}"]`)?.focus();

  return new Promise((resolver) => {
    const alPulsar = (evento) => {
      const boton = evento.target.closest("[data-accion]");
      if (!boton) return;
      dialogo.removeEventListener("click", alPulsar);
      dialogo.close();
      resolver(boton.dataset.accion);
    };
    dialogo.addEventListener("click", alPulsar);
    dialogo.showModal();
    dialogo.querySelector(`[data-accion="${porDefecto}"]`)?.focus();
  });
}

async function resolverSesionEnCurso(sesion) {
  // Si la URL ya trae el id, es que la pestaña sigue siendo la misma (o guardaste el enlace):
  // no hay ninguna ambigüedad que preguntar.
  if (location.pathname === `/sesion/${sesion.id}`) {
    adoptar({ sesion });
    estado.vista = "sesion";
    emitir();
    return;
  }

  const decision = await preguntarQueHacer(sesion);
  if (decision === "reanudar") {
    adoptar({ sesion });
    if (sesion.pausadaDesde != null) {
      // Enseñar la pantalla no es lo mismo que pulsar «reanudar»: se queda en pausa.
      avisar("La sesión sigue en pausa.");
    }
    ir("sesion", { reemplazar: true });
  } else if (decision === "terminar") {
    adoptar({ sesion });
    await conError(() => api.terminar(sesion.checklist));
    estado.sesion = null;
    seguirSesion(null);
    avisar("Sesión guardada en el historial.");
    ir("configurador", { reemplazar: true });
  } else {
    await conError(() => api.descartar());
    estado.sesion = null;
    seguirSesion(null);
    ir("configurador", { reemplazar: true });
  }
}

// ---------------------------------------------------------------------------
// Mini menú de sonido
// ---------------------------------------------------------------------------

function pintarBotonPrueba() {
  const boton = document.getElementById("probar-sonido");
  // Durante una sesión el sonido lo gobierna la propia sesión: el botón sobra.
  boton.hidden = Boolean(estado.sesion) || estado.vista === "sesion";
  boton.textContent = haySonidoEnMarcha() ? "Parar la prueba" : "Probar el sonido";
}

function montarSonido() {
  const abrir = document.getElementById("sonido-abrir");
  const panel = document.getElementById("sonido-panel");
  const silenciar = document.getElementById("silenciar");

  abrir.addEventListener("click", () => {
    const abierto = panel.hidden;
    panel.hidden = !abierto;
    abrir.setAttribute("aria-expanded", String(abierto));
  });

  document.addEventListener("click", (evento) => {
    if (!panel.hidden && !evento.target.closest("#sonido")) {
      panel.hidden = true;
      abrir.setAttribute("aria-expanded", "false");
    }
  });

  const enlazar = (id, clave) => {
    const control = document.getElementById(id);
    const salida = document.getElementById(`${id}-valor`);
    const pintarValor = () => {
      const porcentaje = Number(control.value);
      control.style.setProperty("--progreso", `${porcentaje}%`);
      salida.textContent = `${porcentaje}%`;
    };
    control.value = String(Math.round(estado.sonido[clave] * 100));
    pintarValor();
    control.addEventListener("input", () => {
      estado.sonido[clave] = Number(control.value) / 100;
      pintarValor();
      aplicarVolumenes();
    });
  };
  enlazar("volumen-musica", "volumenMusica");
  enlazar("volumen-ruido", "volumenRuido");
  enlazar("volumen-alarma", "volumenAlarma");

  const pintarSilencio = () => {
    silenciar.textContent = estado.sonido.silenciado ? "Quitar el silencio" : "Silenciar";
    document.getElementById("sonido").dataset.silenciado = estado.sonido.silenciado ? "si" : "no";
  };
  pintarSilencio();
  silenciar.addEventListener("click", () => {
    alternarSilencio();
    pintarSilencio();
  });

  document.getElementById("probar-sonido").addEventListener("click", async () => {
    if (estado.sesion) return;                      // con sesión, manda la sesión
    if (haySonidoEnMarcha()) {
      pararPrueba();
    } else if (await desbloquear()) {
      arrancarPrueba();
    }
    pintarBotonPrueba();
  });

  // La alarma se puede probar siempre, también con una sesión en marcha: suena en su propio bus y
  // no toca la línea temporal.
  document.getElementById("probar-alarma").addEventListener("click", async () => {
    if (!(await desbloquear())) return;
    if (estado.sonido.silenciado) {
      avisar("El sonido está silenciado.");
      return;
    }
    if (estado.sonido.volumenAlarma === 0) {
      avisar("La alarma está a cero.");
      return;
    }
    probarAlarma();
  });

  document.getElementById("activar-audio").addEventListener("click", async () => {
    if (await desbloquear()) avisar("Sonido activado.");
  });
}

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------

async function arrancar() {
  iniciarAudio();
  arrancarFondo();
  // El botón de pausa de la pantalla de bloqueo pausa el pomodoro, no solo la música.
  fijarAccionesDeMedios({
    pausar: () => { if (estado.sesion?.pausadaDesde == null) alternarPausa(); },
    reanudar: () => { if (estado.sesion?.pausadaDesde != null) alternarPausa(); },
  });
  alCambiarEstadoDeAudio(() => emitir());

  checklistConfig = crearChecklist(document.getElementById("checklist-config"), {
    alCambiar: (items) => { estado.checklist = items; guardarBorrador(); },
  });
  checklistSesion = crearChecklist(document.getElementById("checklist-sesion"), {
    alCambiar: programarGuardadoChecklist,
  });
  checklistResumen = crearChecklist(document.getElementById("checklist-resumen"), {
    alCambiar: (items) => { estado.checklist = items; },
  });

  montarConfigurador({ avisar });
  montarSesion({ alternarPausa, saltar, terminar });
  montarHistorial({ avisar });
  montarSonido();

  document.getElementById("empezar").addEventListener("click", empezar);
  document.getElementById("guardar-resumen").addEventListener("click", guardarResumen);

  suscribir(pintar);

  let inicial = null;
  try {
    inicial = await api.estadoInicial();
  } catch {
    avisar("No se puede hablar con el servidor.");
  }

  if (inicial) {
    ajustarReloj(inicial.ahoraMs);
    estado.plantillas = inicial.plantillas ?? [];
  }

  if (inicial?.sesion) {
    await resolverSesionEnCurso(inicial.sesion);
  } else {
    const vista = vistaDeLaUrl();
    estado.vista = vista === "sesion" ? "configurador" : vista;
    if (estado.vista === "historial") cargarHistorial();
    history.replaceState({ vista: estado.vista }, "", rutaDe(estado.vista));
  }
  emitir();
}

arrancar();
