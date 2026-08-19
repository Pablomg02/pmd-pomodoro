// Forma única de las respuestas. Todas llevan `ahoraMs`: es la sincronización de reloj que usa
// el cliente para no fiarse de su propio Date.now() (§ desfase de relojes).

export function json(res, codigo, cuerpo) {
  const texto = JSON.stringify({ ahoraMs: Date.now(), ...cuerpo });
  res.writeHead(codigo, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(texto),
  });
  res.end(texto);
}

export function error(res, codigo, clave, mensaje) {
  json(res, codigo, { error: { codigo: clave, mensaje } });
}

export function sinContenido(res, codigo = 204) {
  res.writeHead(codigo).end();
}
