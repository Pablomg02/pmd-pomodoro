// Servidor HTTP sin dependencias: enruta la API, sirve publico/ y compartido/, y devuelve
// index.html en las rutas de la aplicación para que el enrutado del cliente funcione.
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { abrirBase, crearAlmacen } from "./db.mjs";
import { crearApi, reconciliar } from "./api.mjs";
import { resolverRuta, servirEstatico } from "./estaticos.mjs";
import { json, error } from "./respuesta.mjs";

const AQUI = dirname(fileURLToPath(import.meta.url));
const RAIZ = resolve(AQUI, "..");
const RAICES = [
  { prefijo: "/compartido/", directorio: resolve(RAIZ, "compartido") },
  { prefijo: "/", directorio: resolve(RAIZ, "publico") },
];

const CUERPO_MAXIMO = 64 * 1024;

// Rutas que el cliente maneja por su cuenta: se les devuelve index.html.
const RUTAS_APP = [/^\/$/, /^\/sesion(\/[^/]*)?$/, /^\/historial\/?$/];

async function leerCuerpo(req) {
  const trozos = [];
  let total = 0;
  for await (const trozo of req) {
    total += trozo.length;
    if (total > CUERPO_MAXIMO) {
      const fallo = new Error("cuerpo_demasiado_grande");
      fallo.codigoHttp = 413;
      throw fallo;
    }
    trozos.push(trozo);
  }
  if (total === 0) return null;
  try {
    return JSON.parse(Buffer.concat(trozos).toString("utf8"));
  } catch {
    const fallo = new Error("json_invalido");
    fallo.codigoHttp = 400;
    throw fallo;
  }
}

export function crearServidor({ almacen } = {}) {
  const tienda = almacen ?? crearAlmacen(abrirBase());
  const api = crearApi(tienda);

  // Al arrancar, archiva lo que se quedó colgando de la ejecución anterior.
  reconciliar(tienda);

  const servidor = createServer(async (req, res) => {
    // Sin cookies, sin CORS y sin autenticación no hay CSRF que valga, pero la CSP es gratis y
    // corta de raíz cualquier accidente al pintar texto libre del usuario.
    res.setHeader("Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
      "media-src 'self' blob: mediastream:; worker-src 'self'; " +
      "connect-src 'self'; base-uri 'none'; form-action 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");

    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      return error(res, 400, "url_invalida", "La dirección no es válida.");
    }
    const ruta = url.pathname.replace(/\/+$/, "") || "/";
    const metodo = req.method;

    try {
      if (ruta === "/salud" || ruta === "/api/salud") {
        return api.salud(req, res);
      }

      if (ruta.startsWith("/api/")) {
        let cuerpo = null;
        if (metodo === "POST" || metodo === "PUT" || metodo === "PATCH") {
          const tipo = req.headers["content-type"] || "";
          if (!tipo.includes("application/json")) {
            return error(res, 415, "tipo_no_soportado", "El cuerpo debe ser application/json.");
          }
          cuerpo = await leerCuerpo(req);
        }
        return enrutarApi(api, req, res, { ruta, metodo, url, cuerpo });
      }

      if (metodo !== "GET" && metodo !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        return error(res, 405, "metodo_no_permitido", "Método no permitido.");
      }

      // Rutas de la aplicación: siempre index.html, el cliente decide qué pintar.
      const rutaEstatica = RUTAS_APP.some((patron) => patron.test(url.pathname))
        ? "/index.html"
        : url.pathname;

      const resuelta = resolverRuta(rutaEstatica, RAICES);
      if (resuelta.error) {
        return error(res, resuelta.error, "no_encontrado", "No encontrado.");
      }
      if (await servirEstatico(req, res, resuelta.ruta)) return;

      // Un fichero que no existe bajo una ruta desconocida: devolvemos la aplicación para no
      // romper un enlace guardado, salvo si pedía un recurso con extensión.
      if (!/\.[a-z0-9]+$/i.test(url.pathname)) {
        const indice = resolverRuta("/index.html", RAICES);
        if (!indice.error && await servirEstatico(req, res, indice.ruta)) return;
      }
      error(res, 404, "no_encontrado", "No encontrado.");
    } catch (fallo) {
      if (fallo.codigoHttp === 413) {
        return error(res, 413, "cuerpo_demasiado_grande", "El cuerpo es demasiado grande.");
      }
      if (fallo.codigoHttp === 400) {
        return error(res, 400, "json_invalido", "El cuerpo no es JSON válido.");
      }
      console.error("Error no controlado:", fallo);
      if (!res.headersSent) {
        error(res, 500, "error_interno", "Error interno del servidor.");
      } else {
        res.destroy();
      }
    }
  });

  servidor.almacen = tienda;
  return servidor;
}

function enrutarApi(api, req, res, { ruta, metodo, url, cuerpo }) {
  const partes = ruta.split("/").filter(Boolean); // ["api", ...]

  if (ruta === "/api/estado" && metodo === "GET") return api.estado(req, res);
  if (ruta === "/api/historial" && metodo === "GET") return api.historial(req, res, url);
  if (ruta === "/api/plantillas") {
    if (metodo === "GET") return api.plantillas(req, res);
    if (metodo === "POST") return api.crearPlantilla(req, res, cuerpo);
    return noPermitido(res, "GET, POST");
  }
  if (partes[1] === "plantillas" && partes.length === 3) {
    if (metodo === "DELETE") return api.borrarPlantilla(req, res, partes[2]);
    if (metodo === "POST") return api.usarPlantilla(req, res, partes[2]);
    return noPermitido(res, "POST, DELETE");
  }
  if (partes[1] === "historial" && partes.length === 3) {
    if (metodo === "DELETE") return api.borrarDelHistorial(req, res, partes[2]);
    return noPermitido(res, "DELETE");
  }

  if (partes[1] === "sesiones") {
    if (partes.length === 2) {
      if (metodo === "POST") return api.crearSesion(req, res, cuerpo);
      return noPermitido(res, "POST");
    }
    if (partes[2] === "activa") {
      if (partes.length === 3) {
        if (metodo === "GET") return api.sesionActiva(req, res);
        if (metodo === "DELETE") return api.descartar(req, res);
        return noPermitido(res, "GET, DELETE");
      }
      const accion = partes[3];
      if (partes.length === 4) {
        // POST además de PUT porque navigator.sendBeacon, que es lo que vacía los cambios
        // pendientes al cerrar la pestaña, solo sabe hacer POST.
        if (accion === "checklist") {
          if (metodo === "PUT" || metodo === "POST") return api.checklist(req, res, cuerpo);
          return noPermitido(res, "PUT, POST");
        }
        if (metodo !== "POST") return noPermitido(res, "POST");
        if (accion === "pausa") return api.pausar(req, res, cuerpo);
        if (accion === "reanudar") return api.reanudar(req, res, cuerpo);
        if (accion === "saltar") return api.saltar(req, res, cuerpo);
        if (accion === "terminar") return api.terminar(req, res, cuerpo);
      }
    } else if (partes.length === 3 && metodo === "GET") {
      return api.sesionPorId(req, res, partes[2]);
    }
  }

  error(res, 404, "ruta_desconocida", "Esa ruta no existe.");
}

function noPermitido(res, permitidos) {
  res.setHeader("Allow", permitidos);
  error(res, 405, "metodo_no_permitido", "Método no permitido.");
}

// Arranque directo (no cuando se importa desde las pruebas).
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const puerto = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || process.env.HOSTNAME || "0.0.0.0";
  const servidor = crearServidor();
  servidor.listen(puerto, host, () => {
    console.log(`PMD-Pomodoro escuchando en http://${host}:${puerto}`);
  });

  const apagar = () => {
    console.log("Cerrando…");
    servidor.close(() => {
      try { servidor.almacen.db.close(); } catch { /* ya cerrada */ }
      process.exit(0);
    });
    // Si alguna conexión se queda colgada, no bloqueamos el reinicio del contenedor.
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", apagar);
  process.on("SIGINT", apagar);
}
