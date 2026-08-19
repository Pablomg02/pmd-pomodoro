// La checklist es un único componente que vive en las tres etapas: al configurar (todavía no hay
// sesión), durante la sesión y en el resumen final. Solo cambia quién guarda los cambios.
//
// Regla dura contra el XSS: el texto del usuario se pinta siempre con textContent o como value de
// un input. En todo el proyecto no hay un solo innerHTML con datos.
import { nuevoIdTarea } from "./estado.mjs";

export function crearChecklist(contenedor, { alCambiar, editable = true }) {
  let items = [];
  let enfocarUltima = false;

  function avisar() {
    alCambiar(items.map((item) => ({ ...item })));
  }

  function pintar() {
    contenedor.textContent = "";

    if (items.length === 0) {
      const vacio = document.createElement("p");
      vacio.className = "lista-vacia";
      vacio.textContent = editable
        ? "Nada apuntado todavía."
        : "No apuntaste nada en esta sesión.";
      contenedor.append(vacio);
    } else {
      const lista = document.createElement("ul");
      lista.className = "lista";
      items.forEach((item, indice) => lista.append(fila(item, indice)));
      contenedor.append(lista);
    }

    if (editable) contenedor.append(anadir());

    if (enfocarUltima) {
      enfocarUltima = false;
      contenedor.querySelector(".anadir-tarea input")?.focus();
    }
  }

  function fila(item, indice) {
    const li = document.createElement("li");
    li.className = "tarea";
    li.dataset.hecho = item.hecho ? "si" : "no";

    const marca = document.createElement("input");
    marca.type = "checkbox";
    marca.className = "tarea__marca";
    marca.checked = item.hecho;
    marca.setAttribute("aria-label", item.texto);
    marca.addEventListener("change", () => {
      items[indice] = { ...items[indice], hecho: marca.checked };
      li.dataset.hecho = marca.checked ? "si" : "no";
      avisar();
    });

    const texto = document.createElement("input");
    texto.type = "text";
    texto.className = "tarea__texto";
    texto.value = item.texto;
    texto.maxLength = 200;
    texto.readOnly = !editable;
    texto.addEventListener("input", () => {
      items[indice] = { ...items[indice], texto: texto.value };
      avisar();
    });
    texto.addEventListener("keydown", (evento) => {
      if (evento.key !== "Enter") return;
      evento.preventDefault();
      contenedor.querySelector(".anadir-tarea input")?.focus();
    });
    // Una tarea que se queda sin texto se borra sola al salir del campo.
    texto.addEventListener("blur", () => {
      if (texto.value.trim() !== "") return;
      items.splice(indice, 1);
      pintar();
      avisar();
    });

    li.append(marca, texto);

    if (editable) {
      const borrar = document.createElement("button");
      borrar.type = "button";
      borrar.className = "icono-boton tarea__borrar";
      borrar.textContent = "×";
      borrar.title = "Borrar";
      borrar.setAttribute("aria-label", `Borrar "${item.texto}"`);
      borrar.addEventListener("click", () => {
        items.splice(indice, 1);
        pintar();
        avisar();
      });
      li.append(borrar);
    }

    return li;
  }

  function anadir() {
    const fila = document.createElement("div");
    fila.className = "anadir-tarea";
    const campo = document.createElement("input");
    campo.type = "text";
    campo.placeholder = "Añadir tarea";
    campo.maxLength = 200;
    campo.addEventListener("keydown", (evento) => {
      if (evento.key !== "Enter") return;
      evento.preventDefault();
      const texto = campo.value.trim();
      if (!texto) return;
      items.push({ id: nuevoIdTarea(), texto, hecho: false });
      campo.value = "";
      enfocarUltima = true;
      pintar();
      avisar();
    });
    fila.append(campo);
    return fila;
  }

  return {
    /**
     * Sustituye la lista desde fuera. `conservarFoco` evita el efecto molesto de que una
     * respuesta del servidor te borre lo que estás escribiendo: si hay un campo con el cursor
     * dentro, no se repinta.
     */
    fijar(nuevos, { conservarFoco = true } = {}) {
      if (conservarFoco && contenedor.contains(document.activeElement)
          && document.activeElement.tagName === "INPUT"
          && document.activeElement.type === "text") {
        items = nuevos.map((item) => ({ ...item }));
        return;
      }
      items = nuevos.map((item) => ({ ...item }));
      pintar();
    },
    obtener: () => items.map((item) => ({ ...item })),
  };
}
