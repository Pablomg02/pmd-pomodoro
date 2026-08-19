// Un latido regular fuera del hilo principal. Vive en un worker porque los temporizadores de una
// pestaña oculta se estrangulan (y el rAF se para del todo), mientras que un worker dedicado
// aguanta bastante mejor. Aun así no nos fiamos de él: es solo uno de los varios disparadores
// que llaman a rellenar(), que es idempotente a propósito.
let intervalo = null;

self.onmessage = (evento) => {
  const { tipo, ms } = evento.data ?? {};
  if (tipo === "arrancar") {
    clearInterval(intervalo);
    intervalo = setInterval(() => self.postMessage("tic"), ms);
  } else if (tipo === "parar") {
    clearInterval(intervalo);
    intervalo = null;
  }
};
