// Historial por días. El agrupado se hace en el cliente con Intl: el servidor guarda epoch en UTC
// y no tiene que saber nada de husos horarios.
import { estado, emitir } from "./estado.mjs";
import { api } from "./api.mjs";
import { duracionLegible } from "/compartido/linea-temporal.mjs";

const DIAS_GRAFICA = 21;

let refs = null;
let alAvisar = () => {};

export function montarHistorial({ avisar }) {
  alAvisar = avisar;
  refs = {
    grafica: document.getElementById("grafica-historial"),
    dias: document.getElementById("dias-historial"),
    mas: document.getElementById("mas-historial"),
  };
  refs.mas.addEventListener("click", () => cargarHistorial({ continuar: true }));
}

export async function cargarHistorial({ continuar = false } = {}) {
  if (estado.historial.cargando) return;
  estado.historial.cargando = true;
  try {
    const antesDe = continuar ? estado.historial.sesiones.at(-1)?.iniciadaEn : undefined;
    const datos = await api.historial(antesDe);
    estado.historial.sesiones = continuar
      ? [...estado.historial.sesiones, ...datos.sesiones]
      : datos.sesiones;
    estado.historial.hayMas = datos.hayMas;
  } catch (fallo) {
    alAvisar(fallo.message);
  } finally {
    estado.historial.cargando = false;
    emitir();
  }
}

// ---------------------------------------------------------------------------

const claveDia = (ms) => {
  const fecha = new Date(ms);
  // Clave en hora local, no en UTC: si no, una sesión de las 00:30 caería en el día anterior.
  return `${fecha.getFullYear()}-${String(fecha.getMonth() + 1).padStart(2, "0")}`
    + `-${String(fecha.getDate()).padStart(2, "0")}`;
};

const formatoFecha = new Intl.DateTimeFormat("es-ES", {
  weekday: "long", day: "numeric", month: "long",
});
const formatoHora = new Intl.DateTimeFormat("es-ES", { hour: "2-digit", minute: "2-digit" });

function etiquetaDia(clave) {
  const hoy = claveDia(Date.now());
  const ayer = claveDia(Date.now() - 86400_000);
  if (clave === hoy) return "Hoy";
  if (clave === ayer) return "Ayer";
  const [ano, mes, dia] = clave.split("-").map(Number);
  return formatoFecha.format(new Date(ano, mes - 1, dia));
}

function agrupar(sesiones) {
  const dias = new Map();
  for (const sesion of sesiones) {
    const clave = claveDia(sesion.iniciadaEn);
    if (!dias.has(clave)) dias.set(clave, { clave, sesiones: [], trabajoMs: 0 });
    const dia = dias.get(clave);
    dia.sesiones.push(sesion);
    dia.trabajoMs += sesion.trabajoMs ?? 0;
  }
  return [...dias.values()];
}

export function pintarHistorial() {
  const dias = agrupar(estado.historial.sesiones);
  pintarGrafica(dias);

  refs.dias.textContent = "";
  if (dias.length === 0) {
    const vacio = document.createElement("p");
    vacio.className = "vacio";
    vacio.textContent = "Todavía no has terminado ninguna sesión.";
    refs.dias.append(vacio);
  } else {
    for (const dia of dias) refs.dias.append(bloqueDia(dia));
  }
  refs.mas.hidden = !estado.historial.hayMas;
}

function bloqueDia(dia) {
  const seccion = document.createElement("section");
  seccion.className = "dia";

  const cabecera = document.createElement("div");
  cabecera.className = "dia__cabecera";
  const titulo = document.createElement("h2");
  titulo.className = "dia__fecha";
  titulo.textContent = etiquetaDia(dia.clave);
  const total = document.createElement("span");
  total.className = "dia__total";
  total.textContent = `${duracionLegible(dia.trabajoMs)} de trabajo`;
  cabecera.append(titulo, total);
  seccion.append(cabecera);

  for (const sesion of dia.sesiones) seccion.append(filaSesion(sesion));
  return seccion;
}

function filaSesion(sesion) {
  const fila = document.createElement("article");
  fila.className = "sesion-historial";

  const hora = document.createElement("span");
  hora.className = "sesion-historial__hora";
  hora.textContent = formatoHora.format(new Date(sesion.iniciadaEn));

  const cuerpo = document.createElement("div");
  const fases = document.createElement("p");
  fases.className = "sesion-historial__fases";
  fases.textContent = describirFases(sesion);
  cuerpo.append(fases);

  if (sesion.checklist.length > 0) {
    const lista = document.createElement("ul");
    lista.className = "sesion-historial__tareas";
    for (const tarea of sesion.checklist) {
      const li = document.createElement("li");
      li.dataset.hecho = tarea.hecho ? "si" : "no";
      li.textContent = tarea.texto;
      lista.append(li);
    }
    cuerpo.append(lista);
  }

  const duracion = document.createElement("div");
  duracion.className = "sesion-historial__duracion";
  duracion.textContent = duracionLegible(sesion.trabajoMs ?? 0);
  const detalle = document.createElement("small");
  detalle.textContent = `${duracionLegible(sesion.vividoMs ?? 0)} en total`;
  duracion.append(detalle);

  const borrar = document.createElement("button");
  borrar.type = "button";
  borrar.className = "icono-boton";
  borrar.textContent = "×";
  borrar.setAttribute("aria-label", "Borrar esta sesión del historial");
  borrar.addEventListener("click", async () => {
    try {
      await api.borrarDelHistorial(sesion.id);
      estado.historial.sesiones = estado.historial.sesiones.filter((s) => s.id !== sesion.id);
      emitir();
    } catch (fallo) {
      alAvisar(fallo.message);
    }
  });
  duracion.append(borrar);

  fila.append(hora, cuerpo, duracion);
  return fila;
}

function describirFases(sesion) {
  const trabajo = sesion.plan.filter((f) => f.tipo === "trabajo").length;
  const partes = [`${trabajo} ${trabajo === 1 ? "turno" : "turnos"} de trabajo`];
  if (sesion.saltos > 0) partes.push(`${sesion.saltos} ${sesion.saltos === 1 ? "salto" : "saltos"}`);
  if (!sesion.completada) partes.push("terminada antes de tiempo");
  return partes.join(" · ");
}

/**
 * Barras de minutos trabajados por día. Sin ejes ni rejilla: en blanco y negro, la altura
 * relativa ya cuenta lo único que interesa —si el día fue flojo o fuerte—, y cualquier adorno
 * competiría con el resto de la página.
 */
function pintarGrafica(dias) {
  refs.grafica.textContent = "";
  if (dias.length === 0) return;

  const porDia = new Map(dias.map((dia) => [dia.clave, dia.trabajoMs]));
  const columnas = [];
  for (let atras = DIAS_GRAFICA - 1; atras >= 0; atras -= 1) {
    const fecha = new Date();
    fecha.setHours(0, 0, 0, 0);
    fecha.setDate(fecha.getDate() - atras);
    const clave = claveDia(fecha.getTime());
    columnas.push({ clave, fecha, ms: porDia.get(clave) ?? 0 });
  }

  const maximo = Math.max(...columnas.map((c) => c.ms), 1);
  const grafica = document.createElement("div");
  grafica.className = "grafica";
  grafica.setAttribute("role", "img");
  grafica.setAttribute("aria-label",
    `Minutos de trabajo de los últimos ${DIAS_GRAFICA} días. `
    + `Máximo: ${duracionLegible(maximo)}.`);

  for (const columna of columnas) {
    const barra = document.createElement("div");
    barra.className = "grafica__barra";
    // Un mínimo visible para que un día sin trabajo siga siendo una casilla y no un hueco.
    barra.style.height = columna.ms === 0 ? "2px" : `${Math.max(4, (columna.ms / maximo) * 100)}%`;
    barra.dataset.vacio = columna.ms === 0 ? "si" : "no";
    barra.title = `${etiquetaDia(columna.clave)}: ${duracionLegible(columna.ms)}`;
    grafica.append(barra);
  }

  const pie = document.createElement("div");
  pie.className = "grafica__pie";
  const desde = document.createElement("span");
  desde.textContent = new Intl.DateTimeFormat("es-ES", { day: "numeric", month: "short" })
    .format(columnas[0].fecha);
  const hasta = document.createElement("span");
  hasta.textContent = "Hoy";
  pie.append(desde, hasta);

  refs.grafica.append(grafica, pie);
}
