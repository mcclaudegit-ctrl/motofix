// Isolation Forest (Liu, Ting y Zhou, 2008), implementado sin dependencias.
//
// Idea: un punto anómalo se aísla con pocos cortes aleatorios, porque está lejos de la masa de
// datos. Cada árbol corta el espacio en una variable y un valor elegidos al azar; la longitud del
// camino hasta aislar el punto, promediada en todos los árboles, se convierte en un puntaje:
//   s(x, ψ) = 2^(−E[h(x)] / c(ψ))
// s ≈ 1 → muy anómalo; s ≤ 0,5 → normal. c(ψ) es la longitud media de una búsqueda fallida en un
// árbol binario de ψ elementos y normaliza el resultado.
//
// El generador aleatorio tiene semilla fija: con los mismos datos se obtiene exactamente el mismo
// modelo y los mismos puntajes (resultados reproducibles y verificables).

const EULER = 0.5772156649;
const harmonic = (i) => Math.log(i) + EULER;
/** Longitud media del camino en un árbol de búsqueda binaria con n elementos. */
export const cFactor = (n) => (n > 2 ? 2 * harmonic(n - 1) - (2 * (n - 1)) / n : n === 2 ? 1 : 0);

/** Generador pseudoaleatorio determinista (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildTree(rows, depth, limit, rand) {
  if (depth >= limit || rows.length <= 1) return { size: rows.length };
  const d = rows[0].length;
  // Solo se puede cortar en variables que todavía tienen valores distintos en este nodo.
  const usable = [];
  for (let f = 0; f < d; f++) {
    let min = Infinity; let max = -Infinity;
    for (const r of rows) { if (r[f] < min) min = r[f]; if (r[f] > max) max = r[f]; }
    if (max > min) usable.push([f, min, max]);
  }
  if (!usable.length) return { size: rows.length };
  const [f, min, max] = usable[Math.floor(rand() * usable.length)];
  const split = min + rand() * (max - min);
  const left = []; const right = [];
  for (const r of rows) (r[f] < split ? left : right).push(r);
  return { f, split, left: buildTree(left, depth + 1, limit, rand), right: buildTree(right, depth + 1, limit, rand) };
}

function pathOf(node, x, depth, used) {
  if (node.size !== undefined) return depth + cFactor(node.size);
  used.push(node.f);
  return pathOf(x[node.f] < node.split ? node.left : node.right, x, depth + 1, used);
}

export class IsolationForest {
  /**
   * @param {object} o
   * @param {number} o.trees       número de árboles (100 en el artículo original)
   * @param {number} o.sampleSize  ψ, tamaño de la submuestra por árbol (256 en el artículo original)
   * @param {number} o.seed        semilla del generador aleatorio
   */
  constructor({ trees = 100, sampleSize = 256, seed = 20261214 } = {}) {
    this.nTrees = trees; this.sampleSize = sampleSize; this.seed = seed;
    this.forest = []; this.psi = 0; this.nFeatures = 0; this.nTrain = 0;
  }

  fit(X) {
    if (!X.length) throw new Error('No hay datos de entrenamiento');
    const rand = rng(this.seed);
    this.psi = Math.min(this.sampleSize, X.length);
    this.nFeatures = X[0].length; this.nTrain = X.length;
    const limit = Math.ceil(Math.log2(Math.max(2, this.psi)));
    this.forest = [];
    for (let t = 0; t < this.nTrees; t++) {
      // Submuestra sin reemplazo (Fisher–Yates parcial)
      const idx = X.map((_, i) => i);
      for (let i = 0; i < this.psi; i++) {
        const j = i + Math.floor(rand() * (idx.length - i));
        [idx[i], idx[j]] = [idx[j], idx[i]];
      }
      this.forest.push(buildTree(idx.slice(0, this.psi).map((i) => X[i]), 0, limit, rand));
    }
    return this;
  }

  /**
   * Puntaje de anomalía (0–1) y aporte de cada variable al aislamiento.
   * El aporte se calcula a la manera de DIFFI (Carletti et al., 2023), simplificado: cada corte
   * que separa al punto suma 1/profundidad a la variable usada, de modo que las variables que
   * lo aíslan antes pesan más. Se normaliza para que la suma sea 1.
   */
  explain(x) {
    let total = 0;
    const contrib = new Array(this.nFeatures).fill(0);
    for (const tree of this.forest) {
      const used = [];
      const h = pathOf(tree, x, 0, used);
      total += h;
      used.forEach((f) => { contrib[f] += 1 / Math.max(1, h); });
    }
    const mean = total / this.forest.length;
    const score = 2 ** (-mean / cFactor(this.psi));
    const sum = contrib.reduce((s, v) => s + v, 0) || 1;
    return { score, pathLength: mean, contributions: contrib.map((v) => v / sum) };
  }

  score(x) { return this.explain(x).score; }
}
