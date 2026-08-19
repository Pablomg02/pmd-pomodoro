// La pantalla de sesión. El contador no pasa por el pintado general: corre en su propio
// requestAnimationFrame y solo toca dos nodos de texto. Repintar la vista entera a 60 fps haría
// parpadear los campos de la checklist mientras escribes.
//
// Regla no negociable: cada fotograma RECALCULA desde el reloj de pared. Nunca "restante -= dt".
// Es lo que hace que la cuenta siga siendo exacta tras estar la pestaña oculta o el portátil
// suspendido, sin necesidad de ningún ajuste.
import { estado, emitir, ahora } from "./estado.mjs";
import { reconstruirLinea, formatearDuracion, duracionLegible } from "/compartido/linea-temporal.mjs";
import { pintarTiraEn } from "./configurador.mjs";
import { rellenar, actualizarMediaSession } from "./audio.mjs";

let refs = null;
let bucle = null;
let ultimoIndice = null;
let ultimoTexto = "";
// El reloj de la Raspberry puede saltar hacia atrás al sincronizar por NTP. El contador nunca
// debe verse retroceder, así que se acota.
let maximoTranscurrido = 0;
let acciones = {};

export function montarSesion(manejadores) {
  acciones = manejadores;
  refs = {
    vista: document.querySelector('[data-vista="sesion"]'),
    fase: document.getElementById("fase-nombre"),
    contador: document.getElementById("contador"),
    tira: document.getElementById("tira-sesion"),
    progreso: document.getElementById("progreso"),
    pausar: document.getElementById("pausar"),
    saltar: document.getElementById("saltar"),
    terminar: document.getElementById("terminar"),
  };

  refs.pausar.addEventListener("click", () => acciones.alternarPausa());
  refs.saltar.addEventListener("click", () => acciones.saltar());
  refs.terminar.addEventListener("click", () => acciones.terminar());

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) dibujar();
  });
}

export function pintarSesion() {
  const sesion = estado.sesion;
  if (!sesion) return;
  const linea = reconstruirLinea(sesion, ahora());
  refs.pausar.textContent = linea.pausada ? "Reanudar" : "Pausar";
  refs.saltar.disabled = linea.desbordada;
  refs.vista.dataset.pausada = linea.pausada ? "si" : "no";
  ultimoIndice = null;   // fuerza el repintado de la fase en el siguiente fotograma
  maximoTranscurrido = 0;
  dibujar();
  arrancarBucle();
}

function arrancarBucle() {
  if (bucle != null) return;
  const paso = () => {
    bucle = requestAnimationFrame(paso);
    dibujar();
  };
  bucle = requestAnimationFrame(paso);
}

export function pararBucle() {
  if (bucle != null) cancelAnimationFrame(bucle);
  bucle = null;
  document.title = "PMD-Pomodoro";
}

function dibujar() {
  const sesion = estado.sesion;
  if (!sesion || estado.vista !== "sesion") return;

  const linea = reconstruirLinea(sesion, ahora());

  if (linea.desbordada) {
    escribir(refs.contador, "0:00");
    escribir(refs.fase, "Plan terminado");
    escribir(refs.progreso, "Pulsa «Terminar» para guardarla en el historial.");
    document.title = "Terminado — PMD-Pomodoro";
    refs.saltar.disabled = true;
    return;
  }

  if (linea.transcurridoMs < maximoTranscurrido) {
    // El reloj ha retrocedido: dejamos el contador quieto en vez de que salte hacia atrás.
    return;
  }
  maximoTranscurrido = linea.transcurridoMs;

  const texto = formatearDuracion(linea.restanteMs);
  if (texto !== ultimoTexto) {
    ultimoTexto = texto;
    escribir(refs.contador, texto);
    document.title = `${texto} · ${linea.fase.nombre} — PMD-Pomodoro`;
  }

  if (linea.indice !== ultimoIndice) {
    const primeraVez = ultimoIndice === null;
    ultimoIndice = linea.indice;
    escribir(refs.fase, linea.fase.nombre);
    pintarTiraEn(refs.tira, sesion.plan, { indiceActual: linea.indice });
    const restantes = sesion.plan.length - linea.indice - 1;
    escribir(refs.progreso,
      `Fase ${linea.indice + 1} de ${sesion.plan.length}`
      + (restantes > 0 ? ` · quedan ${duracionLegible(tiempoRestanteTotal(sesion, linea))}` : " · última"));
    // El cambio automático de fase no toca el servidor: la línea se recalcula sola. Solo hay que
    // asegurarse de que el audio tenga agendada la alarma del límite siguiente.
    if (!primeraVez) rellenar();
    actualizarMediaSession(sesion, linea);
  }
}

function tiempoRestanteTotal(sesion, linea) {
  let total = linea.restanteMs;
  for (let i = linea.indice + 1; i < sesion.plan.length; i += 1) {
    total += sesion.plan[i].segundos * 1000;
  }
  return total;
}

function escribir(nodo, texto) {
  if (nodo.textContent !== texto) nodo.textContent = texto;
}

// ---------------------------------------------------------------------------

export function pintarResumen() {
  const resumen = estado.resumenSesion;
  if (!resumen) return;
  document.getElementById("resumen-trabajo").textContent = duracionLegible(resumen.trabajoMs ?? 0);
  const partes = [`${duracionLegible(resumen.vividoMs ?? 0)} en total`];
  if (resumen.pausaTotalMs > 60_000) partes.push(`${duracionLegible(resumen.pausaTotalMs)} en pausa`);
  if (resumen.saltos > 0) partes.push(`${resumen.saltos} ${resumen.saltos === 1 ? "salto" : "saltos"}`);
  document.getElementById("resumen-detalle").textContent = partes.join(" · ");
}
