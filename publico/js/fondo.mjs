// Poliedros huecos flotando detrás de todo: solo aristas, sin relleno.
//
// Canvas 2D y no SVG. Con SVG serían ~400 nodos <line> mutados por fotograma, y cada mutación
// pasa por recálculo de estilo y de disposición; además los elementos SVG entran por defecto en
// el árbol de accesibilidad. Un canvas es un único elemento, marcado aria-hidden y con
// pointer-events: none, así que no puede robar el foco ni interceptar un clic.

const SOLIDOS = {
  tetraedro: {
    vertices: [[1, 1, 1], [-1, -1, 1], [-1, 1, -1], [1, -1, -1]],
    aristas: [[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]],
  },
  cubo: {
    vertices: [
      [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
      [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1],
    ],
    aristas: [
      [0, 1], [1, 2], [2, 3], [3, 0],
      [4, 5], [5, 6], [6, 7], [7, 4],
      [0, 4], [1, 5], [2, 6], [3, 7],
    ],
  },
  octaedro: {
    vertices: [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]],
    aristas: [
      [0, 2], [0, 3], [0, 4], [0, 5],
      [1, 2], [1, 3], [1, 4], [1, 5],
      [2, 4], [2, 5], [3, 4], [3, 5],
    ],
  },
  icosaedro: (() => {
    const f = (1 + Math.sqrt(5)) / 2;
    const vertices = [
      [-1, f, 0], [1, f, 0], [-1, -f, 0], [1, -f, 0],
      [0, -1, f], [0, 1, f], [0, -1, -f], [0, 1, -f],
      [f, 0, -1], [f, 0, 1], [-f, 0, -1], [-f, 0, 1],
    ].map((v) => v.map((c) => c / f));
    // Dos vértices son adyacentes si están a la distancia mínima: se deducen así en vez de
    // escribir a mano las treinta aristas.
    const aristas = [];
    let minimo = Infinity;
    for (let i = 0; i < vertices.length; i += 1) {
      for (let j = i + 1; j < vertices.length; j += 1) {
        minimo = Math.min(minimo, distancia(vertices[i], vertices[j]));
      }
    }
    for (let i = 0; i < vertices.length; i += 1) {
      for (let j = i + 1; j < vertices.length; j += 1) {
        if (distancia(vertices[i], vertices[j]) < minimo * 1.05) aristas.push([i, j]);
      }
    }
    return { vertices, aristas };
  })(),
};

function distancia(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

const NOMBRES = Object.keys(SOLIDOS);
const MS_POR_FOTOGRAMA = 33;   // ~30 fps: de sobra para algo que se mueve así de lento

let lienzo, ctx;
let figuras = [];
let animacion = null;
let ultimo = 0;
let ancho = 0;
let alto = 0;
let quieto = false;

function crearFiguras() {
  const cuantas = window.innerWidth < 640 ? 6 : 13;
  const base = Math.min(ancho, alto);
  figuras = Array.from({ length: cuantas }, () => ({
    solido: SOLIDOS[NOMBRES[Math.floor(Math.random() * NOMBRES.length)]],
    x: Math.random() * ancho,
    y: Math.random() * alto,
    escala: base * (0.035 + Math.random() * 0.075),
    vx: (Math.random() - 0.5) * 7,
    vy: (Math.random() - 0.5) * 7,
    angulo: [Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28],
    // Velocidades mutuamente irracionales: la figura nunca repite la misma pose.
    velocidad: [0.052, 0.037 * Math.SQRT2, 0.041 * Math.PI / 3].map((v) => v * (Math.random() < 0.5 ? -1 : 1)),
  }));
}

function ajustarTamano() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  ancho = window.innerWidth;
  alto = window.innerHeight;
  lienzo.width = Math.round(ancho * dpr);
  lienzo.height = Math.round(alto * dpr);
  lienzo.style.width = `${ancho}px`;
  lienzo.style.height = `${alto}px`;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function rotar([x, y, z], [a, b, c]) {
  let s = Math.sin(a), t = Math.cos(a);
  [y, z] = [y * t - z * s, y * s + z * t];
  s = Math.sin(b); t = Math.cos(b);
  [x, z] = [x * t + z * s, -x * s + z * t];
  s = Math.sin(c); t = Math.cos(c);
  [x, y] = [x * t - y * s, x * s + y * t];
  return [x, y, z];
}

function dibujar(dt) {
  ctx.clearRect(0, 0, ancho, alto);
  // En la pantalla de sesión el fondo baja de intensidad: nada debe competir con los dígitos.
  const enfocado = document.body.dataset.vista === "sesion";
  ctx.strokeStyle = enfocado ? "rgba(255,255,255,.07)" : "rgba(255,255,255,.15)";
  ctx.lineWidth = 1;

  const margen = 140;
  for (const figura of figuras) {
    if (!quieto) {
      const ritmo = enfocado ? 0.5 : 1;
      figura.x += figura.vx * dt * ritmo;
      figura.y += figura.vy * dt * ritmo;
      for (let i = 0; i < 3; i += 1) {
        figura.angulo[i] += figura.velocidad[i] * dt * ritmo;
      }
      // Reaparece por el lado contrario en vez de rebotar: rebotar delata los bordes.
      if (figura.x < -margen) figura.x = ancho + margen;
      if (figura.x > ancho + margen) figura.x = -margen;
      if (figura.y < -margen) figura.y = alto + margen;
      if (figura.y > alto + margen) figura.y = -margen;
    }

    const proyectados = figura.solido.vertices.map((vertice) => {
      const [x, y] = rotar(vertice, figura.angulo);
      return [figura.x + x * figura.escala, figura.y + y * figura.escala];
    });

    // Un solo trazo por sólido: doce aristas cuestan lo mismo que una.
    ctx.beginPath();
    for (const [a, b] of figura.solido.aristas) {
      ctx.moveTo(proyectados[a][0], proyectados[a][1]);
      ctx.lineTo(proyectados[b][0], proyectados[b][1]);
    }
    ctx.stroke();
  }
}

function paso(marca) {
  animacion = requestAnimationFrame(paso);
  const transcurrido = marca - ultimo;
  if (transcurrido < MS_POR_FOTOGRAMA) return;
  ultimo = marca;
  // Acotado: al volver de una pestaña oculta, un dt enorme daría un salto brusco.
  dibujar(Math.min(transcurrido, 100) / 1000);
}

function arrancarBucle() {
  if (animacion != null || quieto) return;
  ultimo = performance.now();
  animacion = requestAnimationFrame(paso);
}

function pararBucle() {
  if (animacion != null) cancelAnimationFrame(animacion);
  animacion = null;
}

export function arrancarFondo() {
  lienzo = document.getElementById("fondo");
  if (!lienzo) return;
  ctx = lienzo.getContext("2d", { alpha: true });
  if (!ctx) return;

  const preferenciaQuieto = window.matchMedia("(prefers-reduced-motion: reduce)");
  const aplicarPreferencia = () => {
    quieto = preferenciaQuieto.matches;
    if (quieto) {
      pararBucle();
      dibujar(0);     // un único fotograma estático
    } else {
      arrancarBucle();
    }
  };
  preferenciaQuieto.addEventListener?.("change", aplicarPreferencia);

  ajustarTamano();
  crearFiguras();
  aplicarPreferencia();

  let temporizador = null;
  window.addEventListener("resize", () => {
    clearTimeout(temporizador);
    temporizador = setTimeout(() => {
      ajustarTamano();
      crearFiguras();
      if (quieto) dibujar(0);
    }, 180);
  });

  // El navegador ya para el rAF con la pestaña oculta; pararlo explícitamente evita además que
  // se acumule el dt. La música, en cambio, sigue: solo se detiene el dibujo.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) pararBucle();
    else arrancarBucle();
  });
}
