import test from "node:test";
import assert from "node:assert/strict";
import { resolverRuta, tipoDe } from "../src/estaticos.mjs";

const RAICES = [
  { prefijo: "/compartido/", directorio: "/app/compartido" },
  { prefijo: "/", directorio: "/app/publico" },
];

test("resuelve las rutas normales", () => {
  assert.equal(resolverRuta("/", RAICES).ruta, "/app/publico/index.html");
  assert.equal(resolverRuta("/estilos.css", RAICES).ruta, "/app/publico/estilos.css");
  assert.equal(resolverRuta("/js/app.mjs", RAICES).ruta, "/app/publico/js/app.mjs");
  assert.equal(
    resolverRuta("/compartido/linea-temporal.mjs", RAICES).ruta,
    "/app/compartido/linea-temporal.mjs",
  );
});

test("corta las travesías de directorio", () => {
  const travesias = [
    "/../.env",
    "/../../etc/passwd",
    "/%2e%2e/%2e%2e/etc/passwd",
    "/js/../../.git/config",
    "/compartido/../../.env",
  ];
  for (const ruta of travesias) {
    const resultado = resolverRuta(ruta, RAICES);
    assert.equal(resultado.error, 404, `${ruta} debería rechazarse`);
    assert.equal(resultado.ruta, undefined, `${ruta} no debe resolver a ningún fichero`);
  }
});

test("el truco de ....// no escapa: es un directorio literal", () => {
  // Contra un filtro ingenuo que quitase "../" una sola vez, "....//" se convertiría en "../".
  // Aquí no filtramos: resolvemos y comprobamos el prefijo, así que queda dentro de la raíz
  // apuntando a un directorio llamado "...." que sencillamente no existe.
  const resultado = resolverRuta("/....//....//etc/passwd", RAICES);
  assert.equal(resultado.error, undefined);
  assert.ok(resultado.ruta.startsWith("/app/publico/"), resultado.ruta);
});

test("rechaza el %-encoding roto y los bytes nulos", () => {
  assert.equal(resolverRuta("/%zz", RAICES).error, 400);
  assert.equal(resolverRuta("/a%00b", RAICES).error, 400);
});

test("tipos MIME", () => {
  assert.equal(tipoDe("/x/index.html"), "text/html; charset=utf-8");
  assert.equal(tipoDe("/x/app.mjs"), "text/javascript; charset=utf-8");
  assert.equal(tipoDe("/x/estilos.CSS"), "text/css; charset=utf-8");
  assert.equal(tipoDe("/x/f.woff2"), "font/woff2");
  assert.equal(tipoDe("/x/desconocido.xyz"), "application/octet-stream");
});
