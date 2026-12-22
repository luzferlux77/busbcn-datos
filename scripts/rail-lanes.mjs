// Líneas que comparten vía, una al lado de otra (como en los planos oficiales).
// Donde varias líneas de tren, metro o TRAM van por la misma vía (FGC de Pl. Espanya a Gornal, R2/R2N/R2S, T1/T2/T3…),
// se dibujaban una encima de otra y solo se veía la última. Aquí se trocea el trazado de cada línea en tramos con el
// mismo grupo de líneas al lado, y a cada tramo se le da su carril: `lane` (desplazamiento en anchos de línea, a la
// derecha del sentido en que va dibujado) y `w` (ancho relativo: con muchas líneas juntas, más finas).
// El orden de los carriles es el mismo en todo el pasillo aunque cada línea esté dibujada en un sentido.

const STEP = 25; // m entre muestras
const NEAR = 22; // m: a menos de esto y en paralelo, comparten vía
const CELL = 40; // m: celdas de la rejilla
const FEW = 10; // viajes al día (los dos sentidos): con estos o menos, el tramo se dibuja más fino
const MIN_RUN = 8; // muestras (~200 m): tramos más cortos se juntan con el anterior (cruces, entradas a estaciones)

const decode = (s) => {
  const pts = [];
  let i = 0, la = 0, lo = 0;
  while (i < s.length) {
    for (const k of [0, 1]) {
      let r = 0, sh = 0, b;
      do {
        b = s.charCodeAt(i++) - 63;
        r |= (b & 31) << sh;
        sh += 5;
      } while (b >= 32);
      const v = r & 1 ? ~(r >> 1) : r >> 1;
      if (k) lo += v;
      else la += v;
    }
    pts.push([la / 1e5, lo / 1e5]);
  }
  return pts;
};

/** ¿pasa este recorrido (en metros) a menos de 60 m del punto? */
const passes = (c, p) => {
  for (let i = 1; i < c.length; i++) {
    const [ax, ay] = c[i - 1], x = c[i][0] - ax, y = c[i][1] - ay, L = x * x + y * y;
    const t = L ? Math.max(0, Math.min(1, ((p.x - ax) * x + (p.y - ay) * y) / L)) : 0;
    if (Math.hypot(p.x - ax - x * t, p.y - ay - y * t) < 60) return true;
  }
  return false;
};

/**
 * @param {[number, string][]} rail  [índice de línea, polilínea]
 * @param {{ op: string, short: string }[]} lines
 * @param {(pts: [number, number][]) => string} encode
 * @param {(pts: [number, number][], tol: number) => [number, number][]} simplify
 * @param {Map<number, [string, number][]>} [trips]  líneas en las que marcar los tramos con muy pocos viajes: sus
 *   recorridos (polilínea) y cuántos viajes hace cada uno al día
 * @returns {Array<[number, string] | [number, string, number, number] | [number, string, number, number, 1]>}
 */
export function railLanes(rail, lines, encode, simplify, trips = new Map()) {
  const lat0 = 41.4;
  const KX = 111320 * Math.cos((lat0 * Math.PI) / 180), KY = 110540;
  const xy = ([la, lo]) => [lo * KX, la * KY];
  const ll = ([x, y]) => [y / KY, x / KX];
  // orden fijo de las líneas dentro de un pasillo: operador y nombre (R1 < R2 < R2N…, S1 < S2…)
  const order = [...new Set(rail.map(([li]) => li))].sort((a, b) => {
    const A = lines[a], B = lines[b];
    return A.op.localeCompare(B.op) || A.short.localeCompare(B.short, 'es', { numeric: true }) || a - b;
  });
  const rank = new Map(order.map((li, i) => [li, i]));

  // 1) muestras cada 25 m con su dirección
  const tracks = rail.map(([li, poly]) => {
    const P = decode(poly).map(xy);
    const s = [];
    for (let i = 1; i < P.length; i++) {
      const [ax, ay] = P[i - 1], [bx, by] = P[i];
      const L = Math.hypot(bx - ax, by - ay);
      if (!L) continue;
      const n = Math.max(1, Math.ceil(L / STEP));
      for (let k = s.length ? 1 : 0; k <= n; k++) s.push({ x: ax + ((bx - ax) * k) / n, y: ay + ((by - ay) * k) / n, dx: (bx - ax) / L, dy: (by - ay) / L });
    }
    return { li, s };
  });
  const key = (x, y) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
  const grid = new Map();
  for (const t of tracks) for (const p of t.s) {
    const k = key(p.x, p.y);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push({ li: t.li, p });
  }
  const around = (x, y) => {
    const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL), out = [];
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) out.push(...(grid.get(`${cx + i},${cy + j}`) ?? []));
    return out;
  };

  // 2) tramos con muy pocos viajes al día (R3 Bus al norte de Vic: 10 o menos, y 400 cerca de Barcelona). Se comparan
  // con el tramo más servido de su línea: una con pocos buses en todo el recorrido no sale a trozos
  const few = new Map();
  for (const [li, pats] of trips) {
    const P = pats.map(([poly, n]) => ({ n, c: decode(poly).map(xy) }));
    const ts = tracks.filter((t) => t.li === li);
    const counts = ts.map((t) => t.s.map((p) => P.reduce((sum, q) => sum + (passes(q.c, p) ? q.n : 0), 0)));
    const max = counts.flat().reduce((a, b) => Math.max(a, b), 0);
    const limit = max <= FEW ? FEW : Math.min(FEW, max / 5);
    ts.forEach((t, i) => few.set(t, counts[i].map((n) => n <= limit)));
  }

  // 3) en cada muestra, qué líneas van por la misma vía (cerca y en paralelo)
  const out = [];
  for (const t of tracks) {
    const keys = t.s.map((p, i) => {
      const set = new Set([t.li]);
      for (const o of around(p.x, p.y)) {
        if (o.li === t.li || set.has(o.li)) continue;
        // solo las del mismo operador comparten vía (el metro bajo la Diagonal no va por la del TRAM, ni FGC por la de Renfe)
        if (lines[o.li].op !== lines[t.li].op) continue;
        if (Math.abs(o.p.dx * p.dx + o.p.dy * p.dy) < 0.85) continue;
        if (Math.hypot(o.p.x - p.x, o.p.y - p.y) <= NEAR) set.add(o.li);
      }
      const g = [...set].sort((a, b) => rank.get(a) - rank.get(b));
      return (g.length > 1 ? g.join(',') : '') + (few.get(t)?.[i] ? '|' : '');
    });
    // 4) tramos con el mismo grupo; los muy cortos se juntan con el de antes (o el de después, al principio)
    const runs = [];
    for (let i = 0; i < keys.length; i++) {
      if (runs.length && runs.at(-1).k === keys[i]) runs.at(-1).b = i;
      else runs.push({ k: keys[i], a: i, b: i });
    }
    for (let changed = true; changed && runs.length > 1; ) {
      changed = false;
      for (let r = 0; r < runs.length; r++) {
        if (runs[r].b - runs[r].a + 1 >= MIN_RUN || runs.length === 1) continue;
        const into = r > 0 ? r - 1 : r + 1;
        runs[into].a = Math.min(runs[into].a, runs[r].a);
        runs[into].b = Math.max(runs[into].b, runs[r].b);
        runs.splice(r, 1);
        // dos vecinos iguales tras quitar uno: se unen
        for (let q = 1; q < runs.length; q++) if (runs[q].k === runs[q - 1].k) { runs[q - 1].b = runs[q].b; runs.splice(q, 1); q--; }
        changed = true;
        break;
      }
    }
    for (const r of runs) {
      // el último punto del tramo anterior es el primero de este: sin huecos entre tramos
      const pts = simplify(t.s.slice(Math.max(0, r.a - (r.a ? 1 : 0)), r.b + 1).map((p) => ll([p.x, p.y])), 0.00001);
      if (pts.length < 2) continue;
      const poly = encode(pts);
      const [group, thin] = r.k.split('|');
      if (!group) {
        out.push(thin === undefined ? [t.li, poly] : [t.li, poly, 0, 1, 1]);
        continue;
      }
      // el orden de los carriles, siempre respecto al mismo sentido del pasillo (hacia el este; si va casi de norte a sur,
      // hacia el norte): así una línea dibujada al revés queda en el mismo carril
      const A = t.s[r.a], B = t.s[r.b];
      const cx = B.x - A.x, cy = B.y - A.y;
      const sign = Math.abs(cx) >= Math.abs(cy) * 0.2 ? Math.sign(cx) || 1 : Math.sign(cy) || 1;
      const g = group.split(',').map(Number);
      const n = g.length, k = g.indexOf(t.li);
      const w = n <= 3 ? 1 : Math.max(0.45, 3 / n);
      out.push([t.li, poly, Math.round((k - (n - 1) / 2) * w * sign * 100) / 100, Math.round(w * 100) / 100, ...(thin === undefined ? [] : [1])]);
    }
  }
  return out;
}
