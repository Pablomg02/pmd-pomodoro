// Las dos pestañas escriben en el MISMO sitio: estado.configurador.plan. Básico es solo un
// generador de eso que Avanzado edita a mano; por eso la vista previa del plan se enseña siempre,
// para que la relación entre las dos pestañas sea evidente.
import { estado, emitir } from "./estado.mjs";
import { planBasico, duracionPlanMs, duracionLegible, LIMITES } from "/compartido/linea-temporal.mjs";
import { api } from "./api.mjs";

let refs = null;
let alAvisar = () => {};

export function montarConfigurador({ avisar }) {
  alAvisar = avisar;
  refs = {
    pestanas: [...document.querySelectorAll(".pestana")],
    paneles: {
      basico: document.querySelector('[data-panel="basico"]'),
      avanzado: document.querySelector('[data-panel="avanzado"]'),
    },
    trabajo: document.getElementById("basico-trabajo"),
    descanso: document.getElementById("basico-descanso"),
    repeticiones: document.getElementById("basico-repeticiones"),
    fases: document.getElementById("fases"),
    anadirFase: document.getElementById("anadir-fase"),
    tira: document.getElementById("tira-plan"),
    resumen: document.getElementById("resumen-plan"),
    plantillas: document.getElementById("plantillas"),
    guardarPlantilla: document.getElementById("guardar-plantilla"),
    nombrePlantilla: document.getElementById("plantilla-nombre"),
  };

  for (const pestana of refs.pestanas) {
    pestana.addEventListener("click", () => cambiarPestana(pestana.dataset.pestana));
  }

  for (const campo of ["trabajo", "descanso", "repeticiones"]) {
    refs[campo].addEventListener("input", regenerarBasico);
  }

  refs.anadirFase.addEventListener("click", () => {
    if (estado.configurador.plan.length >= LIMITES.maxFases) {
      return alAvisar(`El plan no puede tener más de ${LIMITES.maxFases} fases.`);
    }
    const ultima = estado.configurador.plan.at(-1);
    const tipo = ultima?.tipo === "trabajo" ? "descanso" : "trabajo";
    estado.configurador.plan.push({
      nombre: tipo === "trabajo" ? "Trabajo" : "Descanso",
      tipo,
      segundos: tipo === "trabajo" ? 25 * 60 : 5 * 60,
    });
    estado.configurador.tocadoAMano = true;
    emitir();
  });

  refs.guardarPlantilla.addEventListener("submit", async (evento) => {
    evento.preventDefault();
    const nombre = refs.nombrePlantilla.value.trim();
    if (!nombre) return alAvisar("Ponle un nombre a la plantilla.");
    try {
      const { plantilla } = await api.crearPlantilla(nombre, estado.configurador.plan);
      estado.plantillas.unshift(plantilla);
      refs.nombrePlantilla.value = "";
      alAvisar(`Plantilla «${plantilla.nombre}» guardada.`);
      emitir();
    } catch (fallo) {
      alAvisar(fallo.message);
    }
  });

  restaurarBorrador();
  if (estado.configurador.plan.length === 0) regenerarBasico();
}

function cambiarPestana(cual) {
  // Pasar de Básico a Avanzado conserva las fases: es solo cambiar de editor.
  estado.configurador.pestana = cual;
  emitir();
}

function regenerarBasico() {
  const leer = (campo, minimo, maximo, porDefecto) => {
    const valor = Math.round(Number(refs[campo].value));
    return Number.isFinite(valor) && valor >= minimo && valor <= maximo ? valor : porDefecto;
  };
  const basico = {
    trabajoMin: leer("trabajo", 1, 240, 25),
    descansoMin: leer("descanso", 1, 240, 5),
    repeticiones: leer("repeticiones", 1, LIMITES.maxRepeticiones, 4),
  };
  estado.configurador.basico = basico;
  estado.configurador.plan = planBasico({
    trabajoSegundos: basico.trabajoMin * 60,
    descansoSegundos: basico.descansoMin * 60,
    repeticiones: basico.repeticiones,
  });
  estado.configurador.tocadoAMano = false;
  guardarBorrador();
  emitir();
}

// ---------------------------------------------------------------------------

export function pintarConfigurador() {
  const { pestana, plan } = estado.configurador;

  for (const boton of refs.pestanas) {
    boton.setAttribute("aria-selected", String(boton.dataset.pestana === pestana));
  }
  refs.paneles.basico.hidden = pestana !== "basico";
  refs.paneles.avanzado.hidden = pestana !== "avanzado";

  if (pestana === "avanzado") pintarFases(plan);
  pintarTira(plan);
  pintarPlantillas();
  guardarBorrador();
}

function pintarFases(plan) {
  refs.fases.textContent = "";
  plan.forEach((fase, indice) => refs.fases.append(filaFase(fase, indice, plan.length)));
}

function filaFase(fase, indice, total) {
  const li = document.createElement("li");
  li.className = "fase";

  const numero = document.createElement("span");
  numero.className = "fase__indice";
  numero.textContent = String(indice + 1);

  const nombre = document.createElement("input");
  nombre.type = "text";
  nombre.value = fase.nombre;
  nombre.maxLength = LIMITES.maxLongitudNombre;
  nombre.setAttribute("aria-label", `Nombre de la fase ${indice + 1}`);
  nombre.addEventListener("input", () => {
    fase.nombre = nombre.value;
    estado.configurador.tocadoAMano = true;
    guardarBorrador();
  });

  const duracion = document.createElement("span");
  duracion.className = "fase__duracion";
  const minutos = document.createElement("input");
  minutos.type = "number";
  minutos.min = "1";
  minutos.max = "240";
  minutos.value = String(Math.round(fase.segundos / 60));
  minutos.setAttribute("aria-label", `Duración de la fase ${indice + 1} en minutos`);
  minutos.addEventListener("input", () => {
    const valor = Math.round(Number(minutos.value));
    if (!Number.isFinite(valor) || valor < 1) return;
    fase.segundos = Math.min(valor, 240) * 60;
    estado.configurador.tocadoAMano = true;
    pintarTira(estado.configurador.plan);
    guardarBorrador();
  });
  const unidad = document.createElement("span");
  unidad.textContent = "min";
  duracion.append(minutos, unidad);

  const tipo = document.createElement("button");
  tipo.type = "button";
  tipo.className = "fase__tipo";
  tipo.dataset.tipo = fase.tipo;
  tipo.textContent = fase.tipo;
  tipo.title = "Cambiar entre trabajo y descanso";
  tipo.addEventListener("click", () => {
    fase.tipo = fase.tipo === "trabajo" ? "descanso" : "trabajo";
    estado.configurador.tocadoAMano = true;
    emitir();
  });

  const mover = document.createElement("span");
  mover.className = "fase__mover";
  mover.append(
    botonMover("↑", indice === 0, () => intercambiar(indice, indice - 1)),
    botonMover("↓", indice === total - 1, () => intercambiar(indice, indice + 1)),
    botonMover("×", total === 1, () => {
      estado.configurador.plan.splice(indice, 1);
      estado.configurador.tocadoAMano = true;
      emitir();
    }),
  );

  li.append(numero, nombre, duracion, tipo, mover);
  return li;
}

function botonMover(texto, desactivado, alPulsar) {
  const boton = document.createElement("button");
  boton.type = "button";
  boton.className = "icono-boton";
  boton.textContent = texto;
  boton.disabled = desactivado;
  boton.addEventListener("click", alPulsar);
  return boton;
}

function intercambiar(a, b) {
  const plan = estado.configurador.plan;
  [plan[a], plan[b]] = [plan[b], plan[a]];
  estado.configurador.tocadoAMano = true;
  emitir();
}

/** La tira de segmentos proporcionales: de un vistazo se ve la forma de la sesión. */
export function pintarTiraEn(contenedor, plan, { indiceActual = -1, transcurridoMs = 0 } = {}) {
  contenedor.textContent = "";
  const total = duracionPlanMs(plan) || 1;
  let acumulado = 0;
  plan.forEach((fase, indice) => {
    const ms = fase.segundos * 1000;
    const segmento = document.createElement("span");
    segmento.className = "tira__segmento";
    segmento.dataset.tipo = fase.tipo;
    segmento.style.flexGrow = String(ms / total);
    segmento.title = `${fase.nombre} · ${Math.round(fase.segundos / 60)} min`;
    if (indiceActual >= 0) {
      if (indice < indiceActual) segmento.dataset.estado = "hecha";
      else if (indice === indiceActual) segmento.dataset.estado = "actual";
    }
    acumulado += ms;
    contenedor.append(segmento);
  });
}

function pintarTira(plan) {
  pintarTiraEn(refs.tira, plan);
  const trabajo = plan.filter((f) => f.tipo === "trabajo")
    .reduce((total, f) => total + f.segundos * 1000, 0);
  refs.resumen.textContent =
    `${plan.length} fases · ${duracionLegible(duracionPlanMs(plan))} en total · `
    + `${duracionLegible(trabajo)} de trabajo`;
}

function pintarPlantillas() {
  refs.plantillas.textContent = "";
  if (estado.plantillas.length === 0) {
    const vacio = document.createElement("li");
    vacio.className = "lista-vacia";
    vacio.textContent = "Ninguna plantilla guardada.";
    refs.plantillas.append(vacio);
    return;
  }
  for (const plantilla of estado.plantillas) {
    const li = document.createElement("li");
    li.className = "plantillas__item";

    const usar = document.createElement("button");
    usar.type = "button";
    usar.className = "plantillas__usar";
    usar.textContent = plantilla.nombre;
    const detalle = document.createElement("small");
    detalle.textContent = `${plantilla.plan.length} fases · ${duracionLegible(duracionPlanMs(plantilla.plan))}`;
    usar.append(detalle);
    usar.addEventListener("click", () => {
      estado.configurador.plan = plantilla.plan.map((fase) => ({ ...fase }));
      estado.configurador.pestana = "avanzado";
      estado.configurador.tocadoAMano = true;
      api.usarPlantilla(plantilla.id).catch(() => {});
      alAvisar(`Plantilla «${plantilla.nombre}» cargada.`);
      emitir();
    });

    const borrar = document.createElement("button");
    borrar.type = "button";
    borrar.className = "icono-boton";
    borrar.textContent = "×";
    borrar.setAttribute("aria-label", `Borrar la plantilla ${plantilla.nombre}`);
    borrar.addEventListener("click", async () => {
      try {
        await api.borrarPlantilla(plantilla.id);
        estado.plantillas = estado.plantillas.filter((p) => p.id !== plantilla.id);
        emitir();
      } catch (fallo) {
        alAvisar(fallo.message);
      }
    });

    li.append(usar, borrar);
    refs.plantillas.append(li);
  }
}

// ---------------------------------------------------------------------------
// Borrador local: lo que estabas configurando sobrevive a un recargar.
// ---------------------------------------------------------------------------

const CLAVE_BORRADOR = "pmd.borrador";

function guardarBorrador() {
  try {
    localStorage.setItem(CLAVE_BORRADOR, JSON.stringify({
      basico: estado.configurador.basico,
      pestana: estado.configurador.pestana,
      plan: estado.configurador.plan,
      checklist: estado.checklist,
    }));
  } catch { /* almacenamiento lleno o bloqueado: no es grave */ }
}

export { guardarBorrador };

function restaurarBorrador() {
  let borrador;
  try {
    borrador = JSON.parse(localStorage.getItem(CLAVE_BORRADOR) ?? "null");
  } catch {
    return;
  }
  if (!borrador) return;
  if (borrador.basico) {
    estado.configurador.basico = borrador.basico;
    refs.trabajo.value = String(borrador.basico.trabajoMin);
    refs.descanso.value = String(borrador.basico.descansoMin);
    refs.repeticiones.value = String(borrador.basico.repeticiones);
  }
  if (Array.isArray(borrador.plan) && borrador.plan.length > 0) {
    estado.configurador.plan = borrador.plan;
  }
  if (Array.isArray(borrador.checklist)) estado.checklist = borrador.checklist;
  if (borrador.pestana === "avanzado") estado.configurador.pestana = "avanzado";
}
