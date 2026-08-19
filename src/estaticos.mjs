// Servido de ficheros estáticos sin dependencias.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve, extname, sep } from "node:path";

const TIPOS = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

/**
 * Traduce una ruta de URL a un fichero del disco.
 * Devuelve { ruta } o { error: 400 | 404 }. Es pura salvo por las rutas raíz, así que se puede
 * probar a fondo la batería de travesías de directorio sin tocar el sistema de ficheros.
 */
export function resolverRuta(urlPath, raices) {
  let decodificada;
  try {
    decodificada = decodeURIComponent(urlPath);
  } catch {
    return { error: 400 }; // %-encoding roto
  }
  if (decodificada.includes("\0")) return { error: 400 };

  for (const { prefijo, directorio } of raices) {
    if (!decodificada.startsWith(prefijo)) continue;
    const relativa = decodificada.slice(prefijo.length) || "index.html";
    const candidata = resolve(join(directorio, relativa));
    // La comprobación que de verdad importa: después de normalizar, el resultado tiene que
    // seguir colgando del directorio. Devolvemos 404 y no 403 para no revelar qué existe.
    if (candidata !== directorio && !candidata.startsWith(directorio + sep)) {
      return { error: 404 };
    }
    return { ruta: candidata };
  }
  return { error: 404 };
}

export function tipoDe(ruta) {
  return TIPOS[extname(ruta).toLowerCase()] || "application/octet-stream";
}

export async function servirEstatico(req, res, ruta) {
  let info;
  try {
    info = await stat(ruta);
    if (!info.isFile()) return false;
  } catch {
    return false;
  }

  // ETag débil por mtime y tamaño: basta para un solo usuario y evita releer el fichero.
  const etag = `W/"${info.mtimeMs.toString(36)}-${info.size.toString(36)}"`;
  const esFuente = ruta.includes(`${sep}fuentes${sep}`);

  res.setHeader("Content-Type", tipoDe(ruta));
  res.setHeader("ETag", etag);
  // no-cache = revalida siempre. Con un solo usuario no hay coste y así un despliegue nunca
  // deja servida una versión vieja del JS.
  res.setHeader("Cache-Control", esFuente ? "public, max-age=31536000, immutable" : "no-cache");

  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304).end();
    return true;
  }

  res.setHeader("Content-Length", info.size);
  if (req.method === "HEAD") {
    res.writeHead(200).end();
    return true;
  }

  res.writeHead(200);
  const flujo = createReadStream(ruta);
  flujo.on("error", () => res.destroy());
  flujo.pipe(res);
  return true;
}
