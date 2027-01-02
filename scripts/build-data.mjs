// Genera los datos estáticos de la app a partir de los GTFS de TMB y AMB.
//   node scripts/build-data.mjs
// Variables opcionales: TMB_APP_ID / TMB_APP_KEY (descarga el GTFS oficial de TMB
// en lugar del espejo público de Mobility Database).
import { railLanes } from './rail-lanes.mjs';
import { analyse, emptyBank, goneLines, learn, loadBank, lostLines, numYmd, repair, retire, saveBank, showDays } from './calendario.mjs';
import { unzipSync, strFromU8 } from 'fflate';
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// rutas configurables para poder ejecutarlo también en GitHub Actions (repositorio de datos)
const OUT = process.env.OUT_DIR || join(import.meta.dirname, '..', 'public', 'data');
const CACHE = process.env.CACHE_DIR || join(import.meta.dirname, '..', '.cache');

const AMB_GTFS = 'https://www.ambmobilitat.cat/OpenData/google_transit.zip';
// Trambaix y Trambesòs (si la web del TRAM falla, espejo de Mobility Database)
const TRAM_GTFS = [
  ['https://opendata.tram.cat/GTFS/zip/TBX.zip', 'https://files.mobilitydatabase.org/mdb-1003/latest.zip'],
  ['https://opendata.tram.cat/GTFS/zip/TBS.zip', 'https://files.mobilitydatabase.org/mdb-1004/latest.zip'],
];
// Rodalies (núcleo 51 del GTFS de Cercanías de Renfe) y FGC; si la web oficial falla, espejo de Mobility Database
const RENFE_GTFS = ['https://ssl.renfe.com/ftransit/Fichero_CER_FOMENTO/fomento_transit.zip', 'https://files.mobilitydatabase.org/mdb-2653/latest.zip'];
const FGC_GTFS = ['https://www.fgc.cat/google/google_transit.zip', 'https://files.mobilitydatabase.org/mdb-1856/latest.zip'];
// área metropolitana (de Garraf a Mataró, de Martorell/Terrassa/Sabadell/Granollers al mar)
const METRO_AREA = [41.24, 1.86, 41.66, 2.47];
// trenes (Rodalies y FGC): la red entera de Catalunya, para que un tren no desaparezca al salir del área
const RAIL_AREA = [40.5, 0.15, 42.95, 3.35];
const TMB_GTFS = process.env.TMB_APP_ID
  ? `https://api.tmb.cat/v1/static/datasets/gtfs.zip?app_id=${process.env.TMB_APP_ID}&app_key=${process.env.TMB_APP_KEY}`
  : 'https://files.mobilitydatabase.org/mdb-2359/latest.zip';

/** días que tiene la red que hay publicada ahora (null: no se sabe) */
async function publishedDays() {
  try {
    const r = await fetch(`https://luzferlux77.github.io/busbcn-datos/data/version.json?t=${Date.now()}`, { signal: AbortSignal.timeout(15000) });
    const t = r.ok ? Date.parse((await r.json()).generated) : NaN;
    return Number.isFinite(t) ? (Date.now() - t) / 864e5 : null;
  } catch {
    return null;
  }
}

/**
 * Descarga un GTFS. `check(buf)` comprueba que trae lo que necesitamos: a veces una fuente oficial responde bien
 * pero con el fichero incompleto (p. ej. el 05/10/2026 Renfe publicó Cercanías sin ningún tren de Rodalies).
 * Un fichero que no pasa la comprobación cuenta como fallo: se prueba el espejo y, si no, la última copia buena.
 */
async function download(url, name, check = () => true) {
  mkdirSync(CACHE, { recursive: true });
  const file = join(CACHE, name);
  if (existsSync(file) && !process.argv.includes('--fresh') && check(readFileSync(file))) return readFileSync(file);
  const urls = Array.isArray(url) ? url : [url];
  let err;
  // cada fuente, hasta 3 intentos (los servidores oficiales a veces dan errores pasajeros, p. ej. 502)
  for (const u of urls) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      // la dirección con la clave tapada: es la única que sale en el registro (también en los errores)
      const shown = u.replace(/app_(key|id)=[^&]+/g, 'app_$1=***');
      console.log('Descargando', shown, attempt > 1 ? `(intento ${attempt})` : '');
      try {
        const res = await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 (BusMet; datos abiertos)' }, signal: AbortSignal.timeout(180000) });
        if (!res.ok) throw new Error(`${shown} -> ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error(`${shown} -> no es un zip`);
        if (!check(buf)) {
          err = new Error(`${shown} -> fichero incompleto`);
          console.warn('  ', String(err.message).replace(/(app_(?:id|key)=)[^&\s]+/g, '$1***'));
          break; // reintentar la misma fuente no sirve: siguiente fuente
        }
        writeFileSync(file, buf);
        return buf;
      } catch (e) {
        err = e;
        // sin la clave de TMB en los registros públicos de GitHub
        console.warn('  ', String(e.message).replace(/(app_(?:id|key)=)[^&\s]+/g, '$1***'));
        if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 10000));
      }
    }
  }
  // todas fallan: mejor la copia de la última vez que dejar a todo el mundo sin datos nuevos
  if (existsSync(file) && check(readFileSync(file))) {
    console.warn(`   ⚠️ Se usa la copia guardada de ${name} (la fuente no responde o viene incompleta)`);
    return readFileSync(file);
  }
  throw err;
}

/** ¿el GTFS de Cercanías trae trenes de Rodalies de Catalunya (núcleo 51)? */
function hasRodalies(buf) {
  try {
    const z = unzipSync(new Uint8Array(buf), { filter: (f) => f.name === 'trips.txt' });
    const t = z['trips.txt'];
    if (!t) return false;
    let n = 0;
    const s = strFromU8(t);
    for (let i = s.indexOf('\n51T'); i >= 0 && n < 100; i = s.indexOf('\n51T', i + 1)) n++;
    return n >= 100;
  } catch {
    return false;
  }
}

// CSV con comillas (RFC 4180 simplificado, sin saltos de línea dentro de campos)
function parseLine(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

/** filas de un fichero del GTFS; `pre` descarta líneas sin analizarlas (ficheros enormes como el de Renfe) */
function* rows(zip, name, pre) {
  const raw = zip[name];
  if (!raw) return;
  const text = strFromU8(raw).replace(/^﻿/, '');
  let start = 0, header = null;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const line = text.slice(start, end).replace(/\r$/, '');
    start = end + 1;
    if (!line) continue;
    if (header && pre && !pre(line)) continue;
    const cols = parseLine(line);
    if (!header) { header = cols.map((h) => h.trim()); continue; }
    const o = {};
    for (let i = 0; i < header.length; i++) o[header[i]] = (cols[i] ?? '').trim();
    yield o;
  }
}

// Douglas-Peucker sobre lat/lon
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let maxD = 0, idx = -1;
    const [ay, ax] = pts[a], [by, bx] = pts[b];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) {
      const [py, px] = pts[i];
      let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = ax + t * dx - px, ey = ay + t * dy - py;
      const d = ex * ex + ey * ey;
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tol * tol) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/** polilínea (precisión 5) → [[lat, lon], …] */
function decodePoly5(s) {
  const pts = [];
  let i = 0, la = 0, lo = 0;
  while (i < s.length) {
    for (const k of [0, 1]) {
      let r = 0, sh = 0, b;
      do { b = s.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32);
      const v = r & 1 ? ~(r >> 1) : r >> 1;
      if (k) lo += v; else la += v;
    }
    pts.push([la / 1e5, lo / 1e5]);
  }
  return pts;
}
/** punto de la línea más cercano a `p` */
function nearestOn(line, p) {
  let best = line[0] ?? p, bd = Infinity;
  for (let i = 1; i < line.length; i++) {
    const [ay, ax] = line[i - 1], [by, bx] = line[i];
    const dx = (bx - ax) * 0.75, dy = by - ay; // 0,75 ≈ cos(41°): distancias en grados «cuadrados»
    const L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, (((p[1] - ax) * 0.75) * dx + (p[0] - ay) * dy) / L)) : 0;
    const q = [ay + t * (by - ay), ax + t * (bx - ax)];
    const d = ((q[1] - p[1]) * 0.75) ** 2 + (q[0] - p[0]) ** 2;
    if (d < bd) { bd = d; best = q; }
  }
  return best;
}

// Google encoded polyline (precisión 5)
function encodePolyline(pts) {
  let out = '', pLat = 0, pLon = 0;
  const enc = (v) => {
    v = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
    return s + String.fromCharCode(v + 63);
  };
  for (const [lat, lon] of pts) {
    const la = Math.round(lat * 1e5), lo = Math.round(lon * 1e5);
    out += enc(la - pLat) + enc(lo - pLon);
    pLat = la; pLon = lo;
  }
  return out;
}

// ---------- ajuste de recorridos a las calles reales ----------
// Algunos recorridos oficiales (sobre todo de AMB) tienen tramos rectos de cientos de metros que
// cruzan manzanas. Se ajustan a la red viaria de OpenStreetMap con Valhalla (perfil «bus»: respeta
// carriles y calles solo bus). El resultado se guarda en .cache/matched para no repetir consultas.
const VALHALLA = 'https://valhalla1.openstreetmap.de/trace_route';
const MATCH_DIR = join(CACHE, 'matched');
const matchStats = { ok: 0, kept: 0, queried: 0, partial: 0 };
let lastQuery = 0;

/**
 * Camino por las calles (Valhalla, autobús) entre dos puntos, para el trozo que le falta al recorrido oficial hasta
 * la primera o la última parada. Antes se unían con una recta que cruzaba manzanas (L46 en Cornellà: el recorrido
 * oficial acaba 500 m antes de la última parada). Se guarda en la caché como los ajustes; null si no sale bien.
 */
/** lo guardado de un ajuste; un fichero cortado a medias (o el fallo pasajero que guardó una versión anterior) no vale */
function readMatch(file) {
  try {
    const m = JSON.parse(readFileSync(file, 'utf8'));
    return m && !transient(m.fail) ? m : null;
  } catch {
    return null;
  }
}
/** el servidor estaba saturado o caído (429, 5xx): no es que el recorrido no se pueda ajustar */
const transient = (code) => code === 429 || (Number(code) >= 500 && Number(code) < 600);

async function gapPath(cacheKey, a, b) {
  mkdirSync(MATCH_DIR, { recursive: true });
  const file = join(MATCH_DIR, cacheKey.replace(/[^\w.-]/g, '_') + '.json');
  const src = hashPts([a, b]);
  let res = readMatch(file);
  if (!res || res.src !== src) {
    if (process.argv.includes('--no-match')) return null;
    const wait = 1100 - (Date.now() - lastQuery); // máximo 1 consulta por segundo
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastQuery = Date.now();
    try {
      const r = await fetch(VALHALLA.replace(/\/trace_route$/, '/route'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'BusBCN-build/1.0 (app personal; ajuste puntual de recorridos de bus)' },
        body: JSON.stringify({ locations: [{ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] }], costing: 'bus', directions_type: 'none' }),
        signal: AbortSignal.timeout(45000),
      });
      if (transient(r.status)) return null; // se reintenta en la próxima generación (guardarlo dejaba la recta para siempre)
      const j = await r.json();
      res = r.ok && j.trip ? { src, pts: j.trip.legs.flatMap((l) => decodePolyline6(l.shape)) } : { src, fail: j.error || r.status };
    } catch {
      return null; // sin respuesta: se reintenta en la próxima generación
    }
    writeFileSync(file, JSON.stringify(res));
  }
  if (!res.pts || res.pts.length < 2) return null;
  // un rodeo absurdo (calle cortada, sentido único mal en el mapa) no sirve: mejor la recta
  const straight = dist(a, b);
  if (lineLen(res.pts) > Math.max(straight * 3, straight + 800)) return null;
  return [a, ...res.pts, b];
}

/** el trozo de un trazado entre dos puntos (los más cercanos a cada uno), para rellenar donde no se encuentran vías */
function shapeBetween(pts) {
  const near = (p) => {
    let bi = 0, bd = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const d = dist(p, pts[i]);
      if (d < bd) [bi, bd] = [i, d];
    }
    return bi;
  };
  return {
    between(a, b) {
      const i = near(a), j = near(b);
      return i < j ? pts.slice(i + 1, j) : i > j ? pts.slice(j + 1, i).reverse() : [];
    },
    /** ¿ningún punto del camino se aleja más de `max` metros del trazado entre a y b? */
    fits(a, b, path, max = 200) {
      const ref = [a, ...this.between(a, b), b];
      return path.every((q) => distToLine(q, ref) <= max);
    },
  };
}

/** horas de un viaje en sus paradas del área: [[clave de parada, segundos]]; las que no publican hora (TMB solo da
 *  la de algunas paradas) se interpolan según la distancia entre las que sí la tienen */
function tripStopTimesOf(feed, tripId, keyOf, stopLL) {
  const raw = feed.tripTimes.get(tripId);
  if (!raw?.length) return null;
  const list = raw.map(([, id, secs, arr, fl]) => [keyOf(feed, id), secs, id, arr, fl ?? 0]).filter(([k]) => k);
  if (list.length < 2) return null;
  const cum = [0];
  for (let i = 1; i < list.length; i++) cum.push(cum[i - 1] + dist(stopLL(feed, list[i - 1][2]), stopLL(feed, list[i][2])));
  const known = list.map(([, s]) => s >= 0);
  if (!known.some(Boolean)) return null;
  for (let i = 0; i < list.length; i++) {
    if (known[i]) continue;
    let a = i - 1, b = i + 1;
    while (a >= 0 && !known[a]) a--;
    while (b < list.length && !known[b]) b++;
    if (a >= 0 && b < list.length) list[i][1] = list[a][1] + ((list[b][1] - list[a][1]) * (cum[i] - cum[a])) / Math.max(1, cum[b] - cum[a]);
    else if (a >= 0) list[i][1] = list[a][1] + ((cum[i] - cum[a]) / 200) * 60; // ~200 m/min
    else list[i][1] = list[b][1] - ((cum[b] - cum[i]) / 200) * 60;
  }
  // [parada, salida, llegada, prohibido subir/bajar]; sin llegada publicada (o interpolada), la de salida
  return list.map(([k, s, , a, fl]) => [k, s, a >= 0 && a <= s ? a : s, fl]);
}

/** encaja las paradas de un viaje en las de un recorrido, en orden y con el máximo de paradas en común (subsecuencia
 *  común más larga): segundos en cada parada del recorrido o null. Un encaje «voraz» fallaba en las circulares (un
 *  viaje del 446 que empieza a mitad del círculo se quedaba con una sola parada) */
function matchTrip(patStops, tt) {
  const P = patStops.length, T = tt.length;
  const L = Array.from({ length: P + 1 }, () => new Uint16Array(T + 1));
  for (let j = P - 1; j >= 0; j--)
    for (let k = T - 1; k >= 0; k--) L[j][k] = patStops[j] === tt[k][0] ? L[j + 1][k + 1] + 1 : Math.max(L[j + 1][k], L[j][k + 1]);
  const secs = new Array(P).fill(null), arrs = new Array(P).fill(null), flags = new Array(P).fill(0);
  let j = 0, k = 0;
  while (j < P && k < T) {
    if (patStops[j] === tt[k][0] && L[j][k] === L[j + 1][k + 1] + 1) {
      secs[j] = tt[k][1];
      arrs[j] = tt[k][2] ?? tt[k][1];
      flags[j] = tt[k][3] ?? 0;
      j++;
      k++;
    } else if (L[j + 1][k] >= L[j][k + 1]) j++;
    else k++;
  }
  return { secs, arrs, flags, n: L[0][0] };
}

/** perfil (minutos desde la salida, null = no para) → diferencias entre paradas atendidas */
function encodeProfile(prof) {
  let prev = null;
  return prof.map((x) => {
    if (x === null) return null;
    const d = prev === null ? x : x - prev;
    prev = x;
    return d;
  });
}

function needsMatching(pts) {
  for (let i = 1; i < pts.length; i++) if (dist(pts[i - 1], pts[i]) > 120) return true;
  return false;
}

function decodePolyline6(str) {
  const out = [];
  let i = 0, la = 0, lo = 0;
  while (i < str.length) {
    for (const w of [0, 1]) {
      let sh = 0, r = 0, b;
      do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32);
      const d = r & 1 ? ~(r >> 1) : r >> 1;
      if (w === 0) la += d; else lo += d;
    }
    out.push([la / 1e6, lo / 1e6]);
  }
  return out;
}

/** distancia (m) de un punto a una polilínea, aproximación plana local */
function distToLine(p, line) {
  const kx = 111320 * Math.cos((p[0] * Math.PI) / 180), ky = 110540;
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const ax = (line[i - 1][1] - p[1]) * kx, ay = (line[i - 1][0] - p[0]) * ky;
    const bx = (line[i][1] - p[1]) * kx, by = (line[i][0] - p[0]) * ky;
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

const lineLen = (pts) => pts.slice(1).reduce((s, q, i) => s + dist(pts[i], q), 0);

function hashPts(pts) {
  const src = pts.map(([a, b]) => `${a.toFixed(5)},${b.toFixed(5)}`).join(';');
  let h = 2166136261;
  for (let i = 0; i < src.length; i++) h = Math.imul(h ^ src.charCodeAt(i), 16777619) >>> 0;
  return h.toString(36);
}

/** consulta (con caché) de un trazado a Valhalla; null si hay error de red */
async function valhallaMatch(cacheKey, pts) {
  mkdirSync(MATCH_DIR, { recursive: true });
  const file = join(MATCH_DIR, cacheKey.replace(/[^\w.-]/g, '_') + '.json');
  // huella del recorrido oficial: si la compañía lo cambia (línea alargada, desvío permanente…) se vuelve a ajustar
  const hash = hashPts(pts);
  let res = readMatch(file);
  if (res && !res.src) { res.src = hash; writeFileSync(file, JSON.stringify(res)); } // caché antigua sin huella
  if (res && res.src === hash) return res;
  if (process.argv.includes('--no-match')) return null;
  const wait = 1100 - (Date.now() - lastQuery); // máximo 1 consulta por segundo
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastQuery = Date.now();
  matchStats.queried++;
  try {
    const r = await fetch(VALHALLA, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'BusBCN-build/1.0 (app personal; ajuste puntual de recorridos de bus)' },
      body: JSON.stringify({ shape: pts.map(([lat, lon]) => ({ lat, lon })), costing: 'bus', shape_match: 'map_snap', directions_type: 'none' }),
      // con plazo: un servidor colgado no deja la generación de datos parada hasta que GitHub la mata
      signal: AbortSignal.timeout(45000),
    });
    if (transient(r.status)) return null; // saturado o caído: se reintentará, no se da por imposible
    const j = await r.json();
    res = r.ok && j.trip ? { src: hash, pts: j.trip.legs.flatMap((l) => decodePolyline6(l.shape)) } : { src: hash, fail: j.error || r.status };
  } catch {
    return null; // error de red: no se guarda, se reintentará en la próxima generación
  }
  writeFileSync(file, JSON.stringify(res));
  if (matchStats.queried % 25 === 0) console.log(`  …${matchStats.queried} consultas de ajuste`);
  return res;
}

/** ¿el trazado ajustado es fiable? misma longitud aproximada y pegado a los puntos (y paradas) oficiales */
function validMatch(m, pts, stopPts, loose = false) {
  if (!m || m.length < 2) return false;
  const ratio = lineLen(m) / Math.max(1, lineLen(pts));
  if (ratio < (loose ? 0.8 : 0.85) || ratio > (loose ? 1.6 : 1.35)) return false;
  const far = (arr, max) => arr.filter((p) => distToLine(p, m) > max).length / Math.max(1, arr.length);
  if (far(pts, 60) > (loose ? 0.1 : 0.05)) return false;
  if (stopPts.length && far(stopPts, 70) > 0.1) return false;
  return true;
}

async function matchToStreets(key, pts, stopPts) {
  const whole = await valhallaMatch(key, pts);
  if (whole && validMatch(whole.pts, pts, stopPts)) return whole.pts;
  if (!whole) return null;
  // el recorrido completo no se pudo ajustar (p. ej. un tramo en obras que no coincide con el callejero):
  // se ajusta por trozos y solo se conserva el trazado oficial en los trozos que fallan
  const CH = 30;
  const out = [];
  let fixed = 0;
  for (let i = 0; i < pts.length - 1; i += CH) {
    const chunk = pts.slice(i, Math.min(pts.length, i + CH + 1));
    const near = stopPts.filter((sp) => distToLine(sp, chunk) < 80);
    const r = await valhallaMatch(`${key}_c${i}`, chunk);
    const ok = r && validMatch(r.pts, chunk, near, true);
    if (ok) fixed++;
    const seg = ok ? r.pts : chunk;
    out.push(...(out.length ? seg.slice(1) : seg));
  }
  if (!fixed) return null;
  matchStats.partial++;
  return out;
}

/** "25:10:00" → segundos desde la medianoche del día de servicio */
function gtfsSecs(t) {
  const m = /^(\d+):(\d\d):(\d\d)$/.exec((t || '').trim());
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : -1;
}

const ymd = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;

/**
 * Ventana del calendario de horarios: desde el domingo anterior al lunes de esta semana, 9 semanas y un día.
 * (Cambia una vez por semana para que la app descargue menos.) Empieza el domingo y no el lunes porque los viajes
 * del servicio del domingo siguen pasada la medianoche («29:00» = lunes a las 5:00: búhos, últimos viajes): con la
 * ventana empezando el lunes, los lunes de madrugada faltaban esas salidas (6.257 del AMB el lunes 7-12-2026).
 */
function calendarWindow() {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Madrid' }));
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  base.setDate(base.getDate() - ((base.getDay() + 6) % 7) - 1);
  const days = [];
  for (let i = 0; i < 64; i++) {
    const d = new Date(base);
    d.setDate(base.getDate() + i);
    days.push(d);
  }
  return { base: ymd(base), days };
}

/** días activos de cada servicio dentro de la ventana, como cadena de 0/1 */
function serviceMasks(zip, win) {
  const cal = new Map();
  for (const c of rows(zip, 'calendar.txt')) cal.set(c.service_id, c);
  const exc = new Map();
  for (const c of rows(zip, 'calendar_dates.txt')) {
    if (!exc.has(c.service_id)) exc.set(c.service_id, new Map());
    exc.get(c.service_id).set(c.date, c.exception_type);
  }
  const ids = new Set([...cal.keys(), ...exc.keys()]);
  const wd = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const out = new Map();
  for (const id of ids) {
    const c = cal.get(id), e = exc.get(id);
    let mask = '';
    for (const d of win.days) {
      const k = ymd(d);
      let on = !!c && c[wd[d.getDay()]] === '1' && k >= c.start_date && k <= c.end_date;
      const x = e?.get(k);
      if (x === '1') on = true;
      if (x === '2') on = false;
      mask += on ? '1' : '0';
    }
    if (mask.includes('1')) out.set(id, mask);
  }
  return out;
}

/** huella corta de un texto (para saber qué ficheros han cambiado) */
function shortHash(text) {
  let h1 = 2166136261, h2 = 5381;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = (Math.imul(h2, 33) ^ c) >>> 0;
  }
  return h1.toString(36) + h2.toString(36);
}

function dist(a, b) {
  const R = 6371000, toR = Math.PI / 180;
  const dLat = (b[0] - a[0]) * toR, dLon = (b[1] - a[1]) * toR;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * toR) * Math.cos(b[0] * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

const r5 = (n) => Math.round(n * 1e5) / 1e5;

const BUS_TYPES = new Set(['3', '700']);
/** final del id de las líneas de Rodalies que van por carretera (rod:R3-BUS) */
const ROAD = '-BUS';

/**
 * Procesa un GTFS y devuelve líneas, paradas y patrones de un modo de transporte.
 * - bus: paradas por código público (se fusionan TMB y AMB);
 * - metro / tranvía: los andenes se agrupan en su estación (clave con prefijo para no chocar con el bus).
 */
/**
 * Opciones de trenes (Rodalies, FGC):
 * - groupShort: una línea por nombre corto (Renfe publica una ruta por sentido y variante);
 * - bbox: solo las estaciones del área metropolitana (los recorridos se recortan);
 * - sig: un patrón por secuencia de estaciones (semidirectos, trenes cortos…), con su cabecera real;
 * - pre: filtros rápidos de líneas de trips.txt / stop_times.txt (el GTFS de Renfe es de toda España).
 */
function processFeed(zip, op, opt = {}) {
  const { mode = 'bus', P = op === 'tmb' ? 't:' : 'a:', types = BUS_TYPES, keyPrefix = '', bit = op === 'tmb' ? 1 : 2, match = mode === 'bus', defColor = op === 'tmb' ? 'D7282F' : 'FFAA00' } = opt;
  const { routeFilter, groupShort = false, codeOf = (id) => id.replace(/^\D+/, ''), bbox, sig = false, pre = {}, tripIds = false } = opt;
  const inArea = (lat, lon) => !bbox || (lat >= bbox[0] && lat <= bbox[2] && lon >= bbox[1] && lon <= bbox[3]);
  const routes = new Map();
  const canon = new Map(); // route_id -> id de la línea
  for (const r of rows(zip, 'routes.txt')) {
    // buses que sustituyen o completan a un tren (obras de la R3): línea aparte, «R3 Bus», en las mismas estaciones
    const byRoad = !!opt.road?.has(r.route_type);
    if (!types.has(r.route_type) && !byRoad) continue;
    if (routeFilter && !routeFilter(r)) continue;
    const rid = (groupShort ? r.route_short_name || r.route_id : r.route_id) + (byRoad ? ROAD : '');
    canon.set(r.route_id, rid);
    if (routes.has(rid)) continue;
    routes.set(rid, {
      id: P + rid,
      op,
      short: (r.route_short_name || r.route_id) + (byRoad && !/bus/i.test(r.route_short_name) ? ' Bus' : ''),
      long: byRoad ? 'Servicio por carretera' : (r.route_long_name || '').replace(/\s*-\s*/g, ' - ').replace(/\s{2,}/g, ' '),
      color: (r.route_color || defColor).toUpperCase(),
      mode: r.route_type === '7' ? 'funi' : mode,
      text: (r.route_text_color || 'FFFFFF').toUpperCase(),
      url: (r.route_url || '').trim(),
    });
  }

  const named = new Map(routes); // todas las que anuncia el operador, también las que no traen ningún viaje
  const stopsById = new Map();
  const stations = [];
  const parents = new Map();
  const allStops = [...rows(zip, 'stops.txt')];
  for (const s of allStops) if (s.location_type === '1') parents.set(s.stop_id, s);
  for (const s of allStops) {
    if (s.location_type === '1') stations.push([s.stop_name, r5(+s.stop_lat), r5(+s.stop_lon)]);
    if (s.location_type && s.location_type !== '0') continue;
    if (mode === 'bus') {
      const code = (s.stop_code || s.stop_id).replace(/^0+(?=\d)/, '');
      stopsById.set(s.stop_id, { code, name: s.stop_name, lat: +s.stop_lat, lon: +s.stop_lon });
    } else {
      // andén → estación: «M» + código (metro), «T» (tranvía), «R» (Rodalies), «F» (FGC)
      const par = parents.get(s.parent_station) || s;
      const code = keyPrefix + codeOf(par.stop_code || par.stop_id);
      const lat = +par.stop_lat, lon = +par.stop_lon;
      // `at`: dónde está el andén de verdad (para dibujar la línea por sus vías). En las estaciones de varias líneas
      // el punto de la estación es el de una de ellas: en Catalunya, el de la L3, y la L1 bajaba hasta él y volvía
      const plat = +s.stop_lat && +s.stop_lon ? [+s.stop_lat, +s.stop_lon] : [lat, lon];
      stopsById.set(s.stop_id, { code, name: par.stop_name, lat, lon, at: plat, platform: s.stop_code || '', out: !inArea(lat, lon) });
    }
  }

  // viajes: patrón = (ruta, sentido, shape, cabecera)
  const trips = new Map();
  const tripSvc = new Map(); // trip_id -> service_id
  const tripStart = new Map(); // trip_id -> [secuencia, segundos] de la primera parada
  const patternCount = new Map();
  for (const t of rows(zip, 'trips.txt', pre.trips)) {
    const rid = canon.get(t.route_id);
    if (rid === undefined) continue;
    if (trips.has(t.trip_id)) continue; // AMB duplica algunos trip_id con route_id compuestos
    const key = `${rid}|${t.direction_id || '0'}|${t.shape_id}|${t.trip_headsign}`;
    trips.set(t.trip_id, key);
    tripSvc.set(t.trip_id, t.service_id);
    const pc = patternCount.get(key) || { n: 0, trip: t.trip_id, route: rid, dir: +(t.direction_id || 0), shape: t.shape_id, head: t.trip_headsign };
    pc.n++;
    patternCount.set(key, pc);
  }

  // Patrón principal por (ruta, sentido) + guardamos el resto para mapear tiempo real
  const repTrips = new Map(); // trip_id -> pattern key
  for (const [key, pc] of patternCount) repTrips.set(pc.trip, key);

  const stopRoutes = new Map(); // stop_id -> Set(route_id)
  const patternStops = new Map(); // key -> [stop_id...]
  const tripAll = sig ? new Map() : null; // trip_id -> todas sus paradas (también fuera del área)
  const tripTimes = new Map(); // trip_id -> [secuencia, stop_id, segundos (-1 si no la publican)] dentro del área
  for (const st of rows(zip, 'stop_times.txt', pre.stop_times)) {
    const key = trips.get(st.trip_id);
    if (!key) continue;
    const seq = +st.stop_sequence;
    const secs = gtfsSecs(st.departure_time || st.arrival_time);
    if (tripAll) {
      let a = tripAll.get(st.trip_id);
      if (!a) tripAll.set(st.trip_id, (a = []));
      a.push([seq, st.stop_id, secs]);
    }
    if (stopsById.get(st.stop_id)?.out) continue; // fuera del área metropolitana
    let tt = tripTimes.get(st.trip_id);
    if (!tt) tripTimes.set(st.trip_id, (tt = []));
    // llegada (los trenes esperan en algunas estaciones) y si se puede subir (1) o bajar (2): 1 = no
    const arr = gtfsSecs(st.arrival_time || st.departure_time);
    const noOn = st.pickup_type === '1' ? 1 : 0, noOff = st.drop_off_type === '1' ? 2 : 0;
    tt.push([seq, st.stop_id, secs, arr, noOn | noOff]);
    const route = key.slice(0, key.indexOf('|'));
    let set = stopRoutes.get(st.stop_id);
    if (!set) stopRoutes.set(st.stop_id, (set = new Set()));
    set.add(route);
    const first = tripStart.get(st.trip_id);
    if (secs >= 0 && (!first || seq < first[0])) tripStart.set(st.trip_id, [seq, secs]);
    if (!tripAll && repTrips.get(st.trip_id) === key) {
      let arr = patternStops.get(key);
      if (!arr) patternStops.set(key, (arr = []));
      arr.push([seq, st.stop_id, secs]);
    }
  }

  // recorrido de cada patrón: el de su viaje con más paradas (antes, el primero que aparecía en el GTFS; en el 54 de
  // TMB era un viaje de 2 paradas y el sentido «Estació del Nord» se quedaba sin el resto)
  if (!tripAll) {
    const longest = new Map(); // patrón → viaje más largo
    for (const [tid, key] of trips) {
      const n = tripTimes.get(tid)?.length ?? 0;
      const cur = longest.get(key);
      if (!cur || n > cur[1]) longest.set(key, [tid, n]);
    }
    for (const [key, [tid]] of longest) {
      const pc = patternCount.get(key);
      if (!pc || pc.trip === tid) continue;
      pc.trip = tid;
      patternStops.set(key, tripTimes.get(tid).map((x) => [...x]));
    }
  }

  // trenes: un patrón por secuencia de estaciones dentro del área; cabecera = destino real del tren
  if (tripAll) {
    patternCount.clear();
    patternStops.clear();
    stopRoutes.clear();
    for (const [tid, base] of [...trips]) {
      const arr = (tripAll.get(tid) || []).sort((a, b) => a[0] - b[0]);
      const inb = arr.filter(([, id]) => stopsById.has(id) && !stopsById.get(id).out);
      if (inb.length < 2) {
        trips.delete(tid);
        continue;
      }
      const key = `${base}|${inb.map(([, id]) => stopsById.get(id).code).join(',')}`;
      trips.set(tid, key);
      let pc = patternCount.get(key);
      if (!pc) {
        const [route, dir, shape, head] = base.split('|');
        // sin cabecera publicada (TRAM), el destino es la última parada del viaje
        pc = { n: 0, trip: tid, route, dir: +dir, shape, head: (head && head !== 'undefined' ? head : '') || stopsById.get(arr.at(-1)[1])?.name || '' };
        patternCount.set(key, pc);
        patternStops.set(key, inb);
      }
      pc.n++;
      for (const [, id] of inb) {
        if (!stopRoutes.has(id)) stopRoutes.set(id, new Set());
        stopRoutes.get(id).add(pc.route);
      }
    }
    // líneas que no llegan al área (p. ej. la R3 de Vic a Puigcerdà)
    const used = new Set([...patternCount.values()].map((pc) => pc.route));
    for (const rid of [...routes.keys()]) if (!used.has(rid)) routes.delete(rid);
  }

  const shapes = new Map();
  for (const s of rows(zip, 'shapes.txt')) {
    let arr = shapes.get(s.shape_id);
    if (!arr) shapes.set(s.shape_id, (arr = []));
    arr.push([+s.shape_pt_sequence, +s.shape_pt_lat, +s.shape_pt_lon]);
  }

  // el TRAM no publica sentido ni destino de los viajes: destino = última parada; sentido = según destino
  if (mode !== 'bus') {
    const byRoute = new Map();
    for (const [key, pc] of patternCount) {
      const seq = (patternStops.get(key) || []).sort((a, b) => a[0] - b[0]);
      const last = stopsById.get(seq.at(-1)?.[1]);
      if (!pc.head && last) pc.head = last.name;
      pc.seq = seq.map(([, id]) => stopsById.get(id)).filter(Boolean);
      if (!byRoute.has(pc.route)) byRoute.set(pc.route, []);
      byRoute.get(pc.route).push(pc);
    }
    for (const pcs of byRoute.values()) {
      if (pcs.some((p) => p.dir)) continue; // ya trae sentido (metro TMB)
      // sentido según el orden de las estaciones respecto al recorrido más frecuente
      // (con varios destinos —trenes cortos, ramales— no basta con mirar la cabecera)
      const ref = pcs.reduce((a, b) => (b.n > a.n ? b : a));
      const pos = new Map(ref.seq.map((s, i) => [s.code, i]));
      const vec = (q) => (q.length > 1 ? [q.at(-1).lat - q[0].lat, q.at(-1).lon - q[0].lon] : [0, 0]);
      const rv = vec(ref.seq);
      for (const p of pcs) {
        const idx = p.seq.map((s) => pos.get(s.code)).filter((x) => x !== undefined);
        let up = 0, down = 0;
        for (let i = 1; i < idx.length; i++) {
          if (idx[i] > idx[i - 1]) up++;
          else if (idx[i] < idx[i - 1]) down++;
        }
        const pv = vec(p.seq);
        p.dir = up !== down ? (up > down ? 0 : 1) : pv[0] * rv[0] + pv[1] * rv[1] >= 0 ? 0 : 1;
      }
    }
  }
  // frecuencias (algunas líneas de metro): salidas cada X segundos entre dos horas
  const freq = new Map();
  for (const r of rows(zip, 'frequencies.txt')) {
    if (!freq.has(r.trip_id)) freq.set(r.trip_id, []);
    freq.get(r.trip_id).push([gtfsSecs(r.start_time), gtfsSecs(r.end_time), +r.headway_secs]);
  }
  for (const tt of tripTimes.values()) tt.sort((a, b) => a[0] - b[0]);
  // transbordos con tiempo mínimo oficial entre dos andenes (TMB: los del metro). Los de Renfe van por línea y
  // núcleo (no los de Rodalies de Catalunya) y los de AMB no traen tiempo: no se usan.
  const transfers = [...rows(zip, 'transfers.txt')]
    .filter((t) => t.transfer_type === '2' && +t.min_transfer_time >= 0 && t.min_transfer_time !== '' && !t.from_route_id && !t.to_route_id && !t.from_trip_id && !t.to_trip_id)
    .map((t) => [t.from_stop_id, t.to_stop_id, +t.min_transfer_time]);
  return { op, mode, P, bit, match, sig, bbox, tripIds, stations, routes, named, stopsById, trips, tripSvc, tripStart, tripTimes, freq, patternCount, patternStops, stopRoutes, shapes, transfers, svcMasks: serviceMasks(zip, CAL) };
}

const CAL = calendarWindow();

/**
 * Recorta la vía de un tren entre su primera y su última estación (dentro del área) y la orienta
 * en el sentido de la marcha (Renfe usa a veces la misma vía para los dos sentidos).
 * null si la vía publicada no pasa cerca de las estaciones.
 */
function clipShape(pts, stopPts) {
  const near = (p, from = 0) => {
    let bi = from, bd = Infinity;
    for (let i = from; i < pts.length; i++) {
      const d = dist(pts[i], p);
      if (d < bd) { bd = d; bi = i; }
    }
    return bi;
  };
  const a = stopPts[0], b = stopPts.at(-1);
  if (near(b) < near(a)) pts = pts.slice().reverse();
  const ia = near(a), ib = near(b, ia);
  if (ib - ia < 1) return null;
  const out = pts.slice(ia, ib + 1);
  if (stopPts.some((p) => distToLine(p, out) > 400)) return null;
  return out;
}

async function main() {
  const [ambZip, tmbZip, renfeZip, fgcZip, ...tramZips] = await Promise.all([
    download(AMB_GTFS, 'amb.zip'),
    download(TMB_GTFS, 'tmb.zip'),
    download(RENFE_GTFS, 'renfe.zip', hasRodalies),
    download(FGC_GTFS, 'fgc.zip'),
    ...TRAM_GTFS.map((u, i) => download(u, `tram${i}.zip`)),
  ]);
  console.log('Procesando TMB…');
  const tmbZ = unzipSync(new Uint8Array(tmbZip));
  const tmb = processFeed(tmbZ, 'tmb');
  console.log('Procesando metro…');
  const metro = processFeed(tmbZ, 'tmb', { mode: 'metro', P: 'm:', types: new Set(['1', '7']), keyPrefix: 'M', bit: 4, sig: true });
  console.log('Procesando AMB…');
  const amb = processFeed(unzipSync(new Uint8Array(ambZip)), 'amb');
  console.log('Procesando TRAM…');
  const trams = tramZips.map((z, i) => processFeed(unzipSync(new Uint8Array(z)), 'tram', { mode: 'tram', P: `r${i}:`, types: new Set(['0', '2', '900']), road: BUS_TYPES, keyPrefix: 'T', bit: 8, defColor: '008080', sig: true }));
  console.log('Procesando Rodalies…');
  const GTFS_FILES = /^(agency|routes|trips|stops|stop_times|calendar|calendar_dates|shapes|frequencies).txt$/;
  const rodalies = processFeed(unzipSync(new Uint8Array(renfeZip), { filter: (f) => GTFS_FILES.test(f.name) }), 'renfe', {
    mode: 'rodalies', P: 'rod:', types: new Set(['2']), road: BUS_TYPES, keyPrefix: 'R', bit: 16, defColor: 'E2231A', match: false,
    routeFilter: (r) => r.route_id.startsWith('51T'), // núcleo 51 = Rodalies de Catalunya
    groupShort: true, codeOf: (id) => id.replace(/^0+(?=\d)/, ''), bbox: RAIL_AREA, sig: true, tripIds: true,
    pre: { trips: (l) => l.startsWith('51T'), stop_times: (l) => l.startsWith('51') },
  });
  console.log('Procesando FGC…');
  const fgc = processFeed(unzipSync(new Uint8Array(fgcZip), { filter: (f) => GTFS_FILES.test(f.name) }), 'fgc', {
    mode: 'fgc', P: 'fgc:', types: new Set(['1', '2', '7']), road: BUS_TYPES, keyPrefix: 'F', bit: 32, defColor: 'F26F21', match: false,
    codeOf: (id) => id, bbox: RAIL_AREA, sig: true, tripIds: true,
  });
  const FEEDS = [tmb, amb, metro, ...trams, rodalies, fgc];

  // --- Líneas ---
  const lines = [];
  const lineIdx = new Map();
  for (const feed of FEEDS) {
    for (const r of feed.routes.values()) {
      lineIdx.set(r.id, lines.length);
      lines.push(r);
    }
  }

  // --- Paradas unificadas por código público ---
  const stops = new Map(); // key -> {code, name, lat, lon, ops, lines:Set}
  const ambStopKey = {}; // stop_id AMB -> clave unificada (solo si difiere del número)
  const stationAlias = {}; // estación FGC -> estación de Rodalies con la que se agrupa
  let merged = 0, conflicts = 0;
  for (const feed of FEEDS) {
    const P = feed.P;
    for (const [stopId, s] of feed.stopsById) {
      const rs = feed.stopRoutes.get(stopId);
      if (!rs || !rs.size || s.out) continue; // parada sin servicio o fuera del área
      let key = stationAlias[s.code] ?? s.code;
      // estación compartida de Rodalies y FGC (Pl. Catalunya, Terrassa Nord, Sabadell Nord…): una sola parada
      if (feed.op === 'fgc' && !stationAlias[s.code] && !stops.has(key)) {
        let twin = null, best = 300;
        for (const st of stops.values()) {
          if (!(st.ops & 16)) continue;
          const d = dist([st.lat, st.lon], [s.lat, s.lon]);
          if (d < best) { best = d; twin = st; }
        }
        if (twin) key = stationAlias[s.code] = twin.code;
      }
      const prev = stops.get(key);
      if (feed.mode === 'bus' && prev && prev.ops !== feed.bit) {
        if (dist([prev.lat, prev.lon], [s.lat, s.lon]) > 150) { key = `${feed.op}-${s.code}`; conflicts++; }
        else if (!(prev.ops & feed.bit)) merged++;
      }
      let st = stops.get(key);
      if (!st) stops.set(key, (st = { code: key, name: s.name, lat: s.lat, lon: s.lon, ops: 0, lines: new Set(), platforms: new Set() }));
      st.ops |= feed.bit;
      if (feed.mode === 'metro' && s.platform) st.platforms.add(+s.platform);
      for (const r of rs) st.lines.add(lineIdx.get(P + r));
      if (feed.op === 'amb' && String(+stopId) !== key) ambStopKey[stopId] = key;
    }
  }
  console.log(`Paradas: ${stops.size} (fusionadas TMB+AMB: ${merged}, conflictos de código: ${conflicts}; estaciones Rodalies+FGC: ${Object.keys(stationAlias).length})`);

  const stopIdToKey = (feed, id) => {
    const s = feed.stopsById.get(id);
    if (!s) return null;
    if (feed.op === 'amb' && ambStopKey[id]) return ambStopKey[id];
    if (stationAlias[s.code]) return stationAlias[s.code];
    if (stops.has(s.code)) return s.code;
    if (feed.mode !== 'bus') return null;
    return stops.has(`${feed.op}-${s.code}`) ? `${feed.op}-${s.code}` : null;
  };
  // tiempos de transbordo oficiales dentro de una misma parada de la app (estación de metro): [parada, línea de
  // llegada, línea de salida, segundos]. El planificador los usa en lugar del margen general de 3,5 min (en Paral·lel
  // L2↔L3 se cambia de andén en 15 s; en Passeig de Gràcia L3→L2 hacen falta 5 min).
  const xfer = [];
  {
    const seen = new Set();
    for (const feed of FEEDS)
      for (const [a, b, sec] of feed.transfers ?? []) {
        const ka = stopIdToKey(feed, a), kb = stopIdToKey(feed, b);
        if (!ka || ka !== kb) continue; // entre paradas distintas ya están los caminos a pie
        for (const ra of feed.stopRoutes.get(a) ?? [])
          for (const rb of feed.stopRoutes.get(b) ?? []) {
            const la = lineIdx.get(feed.P + ra), lb = lineIdx.get(feed.P + rb);
            if (la === undefined || lb === undefined || la === lb || seen.has(`${ka}|${la}|${lb}`)) continue;
            seen.add(`${ka}|${la}|${lb}`);
            xfer.push([ka, la, lb, sec]);
          }
      }
    console.log(`Transbordos oficiales: ${xfer.length}`);
  }
  const tripStopTimes = (feed, tripId) => tripStopTimesOf(feed, tripId, stopIdToKey, (f, id) => [f.stopsById.get(id).lat, f.stopsById.get(id).lon]);

  /**
   * Trazado de un tren sin «shape»: entre dos estaciones seguidas de su recorrido, si otros trenes de la misma red
   * pasan por estaciones intermedias (el semidirecto se las salta), se dibuja por ellas: así sigue la vía y no una
   * recta de 20 km. Camino más corto en el grafo de estaciones, penalizando los saltos largos (también rectos).
   */
  function stationGraph(feed) {
    const adj = new Map();
    const ll = (k) => [stops.get(k).lat, stops.get(k).lon];
    const add = (a, b) => {
      if (a === b) return;
      const d = dist(ll(a), ll(b));
      for (const [x, y] of [[a, b], [b, a]]) {
        if (!adj.has(x)) adj.set(x, new Map());
        adj.get(x).set(y, d);
      }
    };
    for (const [key, pc] of feed.patternCount) {
      if (pc.route.endsWith(ROAD)) continue; // un bus directo no es una vía
      const seq = (feed.patternStops.get(key) || []).slice().sort((a, b) => a[0] - b[0]);
      const keys = seq.map(([, id]) => stopIdToKey(feed, id)).filter(Boolean);
      for (let i = 1; i < keys.length; i++) add(keys[i - 1], keys[i]);
    }
    const w = (d) => d + (d * d) / 4000; // un salto de 10 km «cuesta» como 35 km: se prefieren las estaciones intermedias
    const memo = new Map();
    const path = (a, b) => {
      const mk = a + '>' + b;
      if (memo.has(mk)) return memo.get(mk);
      const direct = dist(ll(a), ll(b));
      let res = null;
      if (direct > 1500 && adj.has(a) && adj.has(b)) {
        const best = new Map([[a, 0]]), prev = new Map(), done = new Set();
        const limit = w(direct) * 1.05;
        while (true) {
          let u = null, bu = Infinity;
          for (const [k, v] of best) if (!done.has(k) && v < bu) [u, bu] = [k, v];
          if (u === null || bu > limit) break;
          if (u === b) break;
          done.add(u);
          for (const [v, d] of adj.get(u)) {
            if (u === a && v === b) continue; // el propio salto directo no cuenta
            const nv = bu + w(d);
            if (nv < (best.get(v) ?? Infinity)) {
              best.set(v, nv);
              prev.set(v, u);
            }
          }
        }
        if (prev.has(b)) {
          const chain = [b];
          while (chain[0] !== a) chain.unshift(prev.get(chain[0]));
          let len = 0;
          for (let i = 1; i < chain.length; i++) len += dist(ll(chain[i - 1]), ll(chain[i]));
          // solo si es de verdad el mismo camino (no un rodeo por otra línea)
          if (chain.length > 2 && len <= direct * 1.3 + 500) res = chain;
        }
      }
      memo.set(mk, res);
      return res;
    };
    const chain = (keys) => {
      const out = [ll(keys[0])];
      for (let i = 1; i < keys.length; i++) {
        const ch = path(keys[i - 1], keys[i]);
        for (const k of ch ? ch.slice(1) : [keys[i]]) out.push(ll(k));
      }
      return out;
    };
    // también para los «trazados» oficiales que solo unen estaciones en recta (Renfe): cada recta de más de
    // 2,5 km entre dos estaciones se cambia por el camino por las estaciones intermedias
    const nodes = [...adj.keys()].map((k) => [k, ll(k)]);
    const near = (p) => {
      let best = null, bd = 250;
      for (const [k, q] of nodes) {
        const d = dist(p, q);
        if (d < bd) [best, bd] = [k, d];
      }
      return best;
    };
    const fixPts = (pts) => {
      const out = [pts[0]];
      for (let i = 1; i < pts.length; i++) {
        if (dist(pts[i - 1], pts[i]) > 2500) {
          const a = near(pts[i - 1]), b = near(pts[i]);
          const ch = a && b && a !== b ? path(a, b) : null;
          if (ch) {
            for (const k of ch.slice(1, -1)) out.push(ll(k));
          }
        }
        out.push(pts[i]);
      }
      return out;
    };
    /** respaldo para un tramo: estaciones intermedias entre dos estaciones (por coordenadas) */
    const between = (p, q) => {
      const a = near(p), b = near(q);
      const ch = a && b && a !== b ? path(a, b) : null;
      return ch ? ch.slice(1, -1).map(ll) : [];
    };
    return { chain, fixPts, between };
  }

  // vías de tren reales (OpenStreetMap) para dibujar Rodalies por donde va el tren
  const railNet = await loadRailNet();

  // --- Patrones por línea (ficheros individuales, carga perezosa) ---
  rmSync(join(OUT, 'lines'), { recursive: true, force: true });
  mkdirSync(join(OUT, 'lines'), { recursive: true });
  const ambPatterns = {}; // prefijo trip_id AMB (4 segmentos) -> [lineIdx, patternIdx]
  let shapeBytes = 0;
  const fileHashes = {}; // fichero de línea -> huella
  const pending = []; // ficheros de línea, a falta de revisar el calendario
  const coverIdx = {}; // operador -> último día de la ventana con algún viaje (hasta dónde llega su horario oficial)
  const rail = []; // trazado de metro y tranvía para dibujar la red completa en el mapa
  /** estación → línea → suma de las posiciones de su andén (para la media) */
  const platAt = new Map();
  for (const feed of FEEDS) {
    const P = feed.P;
    // trenes sin trazado oficial (Renfe no lo publica): grafo de estaciones con todos los recorridos de la red,
    // para que un tren que se salta estaciones no se dibuje en línea recta campo a través
    const railChain = feed.mode !== 'bus' ? stationGraph(feed) : null;
    const byRoute = new Map();
    for (const [key, pc] of feed.patternCount) {
      if (!byRoute.has(pc.route)) byRoute.set(pc.route, []);
      byRoute.get(pc.route).push({ key, ...pc });
    }
    for (const [routeId, pats] of byRoute) {
      // ordenar: sentido, luego más frecuente primero
      pats.sort((a, b) => a.dir - b.dir || b.n - a.n);
      // descartar variantes muy minoritarias (<5% de los viajes del sentido), salvo la principal
      const totalByDir = {};
      for (const p of pats) totalByDir[p.dir] = (totalByDir[p.dir] || 0) + p.n;
      const out = [];
      const keyToIdx = new Map();
      for (const p of pats) {
        const isMain = !out.some((o) => o.d === p.dir);
        const seq = (feed.patternStops.get(p.key) || []).sort((a, b) => a[0] - b[0]);
        // variante con muy pocos viajes: se descarta, salvo que pase por paradas que no cubre ningún otro recorrido
        // (el cementerio, la universidad…: si no, esas paradas no tenían ninguna línea para el planificador)
        if (!isMain && !feed.sig && p.n / totalByDir[p.dir] < 0.05) {
          // solo si sus paradas, en el mismo orden, están enteras en otro recorrido (sus viajes se apuntan allí): si
          // solo estaban repartidas entre varios (el desvío del 510 por 7 paradas), sus salidas se perdían
          const ks = seq.map(([, id]) => stopIdToKey(feed, id)).filter(Boolean);
          if (out.some((o) => matchTrip(o.s, ks.map((k) => [k, 0])).n === ks.length)) continue;
        }
        const withKeys = seq.map(([, id, secs]) => [stopIdToKey(feed, id), secs, id]).filter(([k]) => k);
        const stopKeys = withKeys.map(([k]) => k);
        const t0 = withKeys.find(([, x]) => x >= 0)?.[1] ?? 0;
        // minutos desde la salida hasta cada parada (del viaje tipo)
        const raw = withKeys.map(([, x]) => (x >= 0 ? (x - t0) / 60 : -1));
        // TMB solo publica la hora en algunas paradas: el resto se interpola según la distancia recorrida
        const cumd = [0];
        for (let i = 1; i < stopKeys.length; i++) {
          const a = stops.get(stopKeys[i - 1]), b = stops.get(stopKeys[i]);
          cumd.push(cumd[i - 1] + dist([a.lat, a.lon], [b.lat, b.lon]));
        }
        for (let i = 0; i < raw.length; i++) {
          if (raw[i] >= 0) continue;
          let a = i - 1, b = i + 1;
          while (a >= 0 && raw[a] < 0) a--;
          while (b < raw.length && raw[b] < 0) b++;
          if (a >= 0 && b < raw.length) raw[i] = raw[a] + ((raw[b] - raw[a]) * (cumd[i] - cumd[a])) / Math.max(1, cumd[b] - cumd[a]);
          else if (a >= 0) raw[i] = raw[a] + (cumd[i] - cumd[a]) / 200; // ~200 m/min
          else raw[i] = 0;
        }
        const offsets = raw.map((x) => Math.round(x));
        if (stopKeys.length < 2) continue;
        let poly = '';
        const sh = feed.shapes.get(p.shape);
        // por las vías reales (OpenStreetMap): Rodalies y FGC por las de tren, el metro por las suyas y el TRAM por
        // las de tranvía. Los trazados oficiales de FGC, metro y TRAM tienen tramos de estación a estación en línea
        // recta (L8 entre Almeda y Av. Carrilet, T1 en Cornellà, L1 en l'Hospitalet): cruzaban manzanas y las líneas
        // que comparten vía se dibujaban separadas. Si no se encuentra camino por las vías, el oficial
        // desde el andén de ESTA línea (no el punto de la estación agrupada: Catalunya L1/L3, FGC con Rodalies)
        const stPts = withKeys.map(([k, , id]) => feed.stopsById.get(id)?.at ?? [stops.get(k).lat, stops.get(k).lon]);
        const lmode = lines[lineIdx.get(P + routeId)]?.mode ?? feed.mode;
        const graphs = !railNet ? [] : feed.op === 'renfe' ? [railNet.rail] : feed.op === 'fgc' ? [railNet.rail, railNet.subway] : lmode === 'metro' ? [railNet.subway] : lmode === 'tram' ? [railNet.tram] : [];
        // donde no haya vía, el trozo del trazado oficial entre esas dos estaciones (o, sin él, por estaciones)
        const shapeFallback = sh && feed.op !== 'renfe' ? shapeBetween(sh.slice().sort((a, b) => a[0] - b[0]).map(([, la, lo]) => [la, lo])) : railChain;
        const [trackNet, ...alts] = graphs;
        const byRoad = routeId.endsWith(ROAD);
        const onTracks = trackNet && !byRoad ? trackNet.follow(stPts, shapeFallback, alts) : null;
        if (byRoad) {
          // de estación a estación por carretera
          const pts = [stPts[0]];
          for (let i = 1; i < stPts.length; i++) pts.push(...((await gapPath(`${feed.op}_bus_${stopKeys[i - 1]}_${stopKeys[i]}`, stPts[i - 1], stPts[i])) || [stPts[i]]));
          poly = encodePolyline(simplify(pts, 0.00005));
        } else if (onTracks) {
          poly = encodePolyline(trackNet.despike(simplify(onTracks, 0.00005), stPts));
        } else if (sh) {
          sh.sort((a, b) => a[0] - b[0]);
          let pts = sh.map(([, la, lo]) => [la, lo]);
          if (feed.sig) pts = clipShape(pts, stopKeys.map((k) => [stops.get(k).lat, stops.get(k).lon])) ?? stopKeys.map((k) => [stops.get(k).lat, stops.get(k).lon]);
          if (feed.match && needsMatching(pts)) {
            const matched = await matchToStreets(`${feed.op}_${p.shape}`, pts, stopKeys.map((k) => [stops.get(k).lat, stops.get(k).lon]));
            if (matched) { pts = matched; matchStats.ok++; } else matchStats.kept++;
          }
          if (railChain) pts = railChain.fixPts(pts);
          // el recorrido oficial a veces empieza o acaba antes de la primera o la última parada: se alarga hasta ellas
          const first = [stops.get(stopKeys[0]).lat, stops.get(stopKeys[0]).lon], last = [stops.get(stopKeys.at(-1)).lat, stops.get(stopKeys.at(-1)).lon];
          // en los autobuses, por las calles (no con una recta que cruza manzanas)
          const bus = feed.mode === 'bus';
          if (dist(first, pts[0]) > 150 && distToLine(first, pts) > 150) pts = [...((bus && (await gapPath(`${feed.op}_${p.shape}_ini`, first, pts[0]))) || [first]), ...pts];
          if (dist(last, pts.at(-1)) > 150 && distToLine(last, pts) > 150) pts = [...pts, ...((bus && (await gapPath(`${feed.op}_${p.shape}_fin`, pts.at(-1), last))) || [last])];
          poly = encodePolyline(simplify(pts, 0.00002));
        } else {
          poly = encodePolyline(railChain ? railChain.chain(stopKeys) : stopKeys.map((k) => [stops.get(k).lat, stops.get(k).lon]));
        }
        shapeBytes += poly.length;
        // punto de cada estación para ESTA línea: sobre su trazado dibujado, a la altura de su andén (no el punto de la
        // estación agrupada, que puede caer sobre otra línea: Urquinaona, Catalunya, Passeig de Gràcia…)
        if (feed.mode !== 'bus' && !byRoad && lineIdx.has(P + routeId)) {
          const li = lineIdx.get(P + routeId);
          const line = decodePoly5(poly);
          withKeys.forEach(([k], i) => {
            const [la, lo] = nearestOn(line, stPts[i]);
            if (!platAt.has(k)) platAt.set(k, new Map());
            const m = platAt.get(k);
            const acc = m.get(li) ?? [0, 0, 0];
            m.set(li, [acc[0] + la, acc[1] + lo, acc[2] + 1]);
          });
        }
        keyToIdx.set(p.key, out.length);
        out.push({ d: p.dir, h: p.head, m: isMain ? 1 : 0, n: p.n, s: stopKeys, p: poly, o: offsets });
      }
      const li = lineIdx.get(P + routeId);
      if (feed.mode !== 'bus') {
        // red completa: recorridos principales y, en los trenes, también los ramales con estaciones propias
        const covered = new Set();
        for (const o of [...out.filter((x) => x.m), ...out.filter((x) => !x.m)]) {
          if (!o.m && (!feed.sig || o.s.every((k) => covered.has(k)))) continue;
          rail.push([li, o.p]);
          o.s.forEach((k) => covered.add(k));
        }
      }
      // horarios: cada viaje con SUS horas en cada parada (antes todos con las del viaje tipo `o`: en hora punta un
      // bus llegaba hasta 40 minutos más tarde de lo que se enseñaba). Los viajes que recorren las paradas igual
      // comparten «perfil» (`q`); cada viaje dice cuál usa (`tq`). Salidas agrupadas por servicio (`t`)
      const svcIdx = new Map();
      const byPat = out.map(() => new Map());
      const profIdx = out.map(() => new Map()); // perfil (texto) → [índice provisional, nº de viajes, perfil]
      const extraIdx = new Map(); // paradas de una variante añadida → su índice
      const tripPat = new Map(); // viaje → recorrido al que se ha apuntado
      for (const [tripId, key] of feed.trips) {
        if (!key.startsWith(routeId + '|')) continue;
        const sid = feed.tripSvc.get(tripId);
        if (!sid || !feed.svcMasks.has(sid)) continue;
        const tt = tripStopTimes(feed, tripId);
        if (!tt) continue;
        // su recorrido; si es una variante descartada (o no encaja del todo), el que atiende más de sus paradas
        let pi = keyToIdx.get(key);
        let best = pi === undefined ? null : matchTrip(out[pi].s, tt);
        if (!best || best.n < tt.length) {
          const dir = +key.split('|')[1];
          out.forEach((o, j) => {
            if (j === pi) return;
            const m = matchTrip(o.s, tt);
            if (!best || m.n > best.n || (m.n === best.n && o.d === dir && out[pi]?.d !== dir)) [best, pi] = [m, j];
          });
        }
        if (pi === undefined || !best || best.n < 2) continue;
        // ninguno tiene todas sus paradas (mismo código de recorrido en el GTFS pero otra parada, como en el 447 de
        // AMB): variante propia, con el trazado del más parecido. Si no, esas salidas no salían en la app
        if (best.n < tt.length) {
          const sig = tt.map(([k]) => k).join();
          let xi = extraIdx.get(sig);
          if (xi === undefined) {
            const base = out[pi];
            xi = out.length;
            extraIdx.set(sig, xi);
            out.push({ d: base.d, h: key.split('|')[3] || base.h, m: 0, n: 0, s: tt.map(([k]) => k), p: base.p, o: tt.map(([, x]) => Math.round((x - tt[0][1]) / 60)) });
            byPat.push(new Map());
            profIdx.push(new Map());
          }
          pi = xi;
          best = matchTrip(out[pi].s, tt);
          out[pi].n++;
        }
        tripPat.set(tripId, pi);
        if (!svcIdx.has(sid)) svcIdx.set(sid, svcIdx.size);
        const si = svcIdx.get(sid);
        if (!byPat[pi].has(si)) byPat[pi].set(si, []);
        // con frecuencias, el viaje es una plantilla que se repite cada X segundos desde su primera parada
        const firstSecs = feed.tripStart.get(tripId)?.[1] ?? tt[0][1];
        const fq = feed.freq.get(tripId);
        const shifts = fq ? fq.flatMap(([a, b, h]) => { const l = []; for (let t = a; t < b && h > 0; t += h) l.push(t - firstSecs); return l; }) : [0];
        for (const shift of shifts) {
          const mins = best.secs.map((x) => (x === null ? null : Math.round((x + shift) / 60)));
          const start = mins.find((x) => x !== null);
          const prof = mins.map((x) => (x === null ? null : x - start));
          // minutos que espera en cada parada (llega antes de salir: trenes en algunas estaciones) y paradas donde no
          // se puede subir o bajar
          const wait = best.arrs.map((a, j) => (mins[j] === null || a === null ? 0 : Math.max(0, mins[j] - Math.round((a + shift) / 60))));
          const fl = best.flags.map((f, j) => (mins[j] === null ? 0 : f));
          const pk = `${prof.join()}|${wait.join()}|${fl.join()}`;
          let pr = profIdx[pi].get(pk);
          if (!pr) profIdx[pi].set(pk, (pr = [profIdx[pi].size, 0, prof, wait, fl]));
          pr[1]++;
          byPat[pi].get(si).push([start, fq ? '' : tripId, pr[0]]);
        }
      }
      out.forEach((o, pi) => {
        // perfiles: el más usado primero (el 0, el que se toma si no se dice otro)
        const profs = [...profIdx[pi].values()].sort((a, b) => b[1] - a[1]);
        const remap = new Map(profs.map(([i], k) => [i, k]));
        const groups = [...byPat[pi]].map(([si, trips]) => [si, trips.sort((a, b) => a[0] - b[0] || remap.get(a[2]) - remap.get(b[2]))]);
        o.t = groups.map(([si, trips]) => [si, ...trips.map(([m], i) => (i ? m - trips[i - 1][0] : m))]);
        if (profs.length) {
          // viaje tipo para dibujar y estimar posiciones: el perfil completo más usado
          const full = profs.find(([, , p]) => p.every((x) => x !== null));
          if (full && full[2][0] === 0) o.o = full[2];
          // con un solo perfil igual a `o`, no hace falta guardarlo
          if (profs.length > 1 || profs[0][2].join() !== o.o.join()) {
            o.q = profs.map(([, , p]) => encodeProfile(p));
            if (profs.length > 1) o.tq = groups.map(([, trips]) => trips.map(([, , i]) => remap.get(i)));
          }
          // esperas y paradas sin subir/bajar de cada perfil (0 = ninguna), solo si alguno tiene
          if (profs.some(([, , , w]) => w.some(Boolean))) o.qw = profs.map(([, , , w]) => (w.some(Boolean) ? w : 0));
          if (profs.some(([, , , , f]) => f.some(Boolean))) o.qf = profs.map(([, , , , f]) => (f.some(Boolean) ? f : 0));
        }
        // FGC: identificador de cada viaje (última parte del trip_id), para quitar los cancelados en tiempo real
        // Rodalies: el número de tren («5181S25510R2S» → 25510), para emparejarlo con el mismo tren en directo
        if (feed.tripIds) o.ti = groups.map(([, trips]) => trips.map(([, id]) => (feed.op === 'renfe' ? (String(id).trim().match(/^\d{4}[A-Z](\d+)/)?.[1] ?? '') : id.split('|').pop())));
      });
      lines[li].heads = out.map((o) => o.h); // después de los horarios: pueden haberse añadido variantes
      const line = { id: P + routeId, patterns: out, cal: { base: CAL.base, svc: [...svcIdx.keys()].map((sid) => feed.svcMasks.get(sid)) } };
      for (const sid of svcIdx.keys()) coverIdx[feed.op] = Math.max(coverIdx[feed.op] ?? -1, feed.svcMasks.get(sid)?.lastIndexOf('1') ?? -1);
      const lineName = `${P.replace(':', '_')}${routeId.replace(/[^\w.-]/g, '_')}.json`;
      pending.push({ id: line.id, group: P, json: line, name: lineName, li });

      if (feed.op === 'amb' && feed.mode === 'bus') {
        // mapear cada trip_id (sin el último segmento) a su patrón
        for (const [tripId, key] of feed.trips) {
          if (!key.startsWith(routeId + '|')) continue;
          let pi = tripPat.get(tripId) ?? keyToIdx.get(key);
          if (pi === undefined) {
            // variante descartada: usar la principal del mismo sentido
            const dir = +key.split('|')[1];
            pi = out.findIndex((o) => o.d === dir);
          }
          if (pi < 0) continue;
          const prefix = tripId.split('.').slice(0, 4).join('.');
          ambPatterns[prefix] = [li, pi];
        }
      }
    }
  }
  console.log(`Recorridos: ${Math.round(shapeBytes / 1024)} KB codificados · ajustados a calles: ${matchStats.ok} (${matchStats.partial} por tramos) · se mantiene el oficial en ${matchStats.kept}`);

  // --- Días sin servicio que los ficheros oficiales traen por error: se rellenan y se marcan (calendario.mjs) ---
  const bankFile = join(CACHE, 'banco.zip');
  const bank = loadBank(bankFile, join(import.meta.dirname, '..', 'seed', 'banco.zip'));
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  // línea de siempre que el operador sigue anunciando, pero sin ningún viaje (el fichero de FGC trae el funicular de
  // Vallvidrera solo hasta fin de año): vuelve vacía, con sus paradas, y más abajo se rellena con lo del banco
  const back = [];
  for (const { id, stops: codes } of lostLines(bank, new Set(pending.map((x) => x.id)), today)) {
    const feed = FEEDS.find((f) => id.startsWith(f.P)), route = feed?.named.get(id.slice(feed.P.length));
    if (!route || id.endsWith(ROAD)) continue;
    for (const s of feed.stopsById.values()) {
      if (!codes.includes(s.code) || stops.has(s.code) || s.out) continue;
      stops.set(s.code, { code: s.code, name: s.name, lat: s.lat, lon: s.lon, ops: feed.bit, lines: new Set(), platforms: new Set() });
    }
    if (codes.filter((c) => stops.has(c)).length < 2) continue;
    const li = lines.length;
    lines.push(route);
    lineIdx.set(id, li);
    const item = { id, group: feed.P, json: { id, patterns: [], cal: { base: CAL.base, svc: ['0'.repeat(CAL.days.length)] } }, name: `${id.replace(':', '_').replace(/[^\w.-]/g, '_')}.json`, li };
    pending.push(item);
    back.push([item, feed]);
    console.log(`🩹 ${id} ${route.short}: anunciada sin ningún viaje en el fichero oficial; se mantiene con su último horario`);
  }
  // los buses que sustituyen a un tren duran lo que diga el operador: no se guardan en el banco ni se alargan, y
  // donde circulan ellos no se rellena el tren (el tramo está cortado de verdad, no es un fallo del fichero)
  const regular = pending.filter((x) => !x.id.endsWith(ROAD)), byRoad = pending.filter((x) => x.id.endsWith(ROAD));
  const roadDays = analyse(byRoad, emptyBank()).lines;
  const an = analyse(regular, bank);
  // un fichero al que le faltan muchas líneas de golpe viene roto: no se publica una red a medias
  for (const [g, { base, n }] of an.groups) {
    const known = Object.entries(bank.lines).filter(([id, e]) => id.startsWith(g) && e.last >= numYmd(base)).length;
    const now = regular.filter((x) => x.group === g && an.lines.get(x.id).last >= 0).length;
    if (known >= 5 && now < 0.7 * known) throw new Error(`${g} solo trae horario de ${now} líneas de las ${known} que tenía (${n.length} días mirados)`);
  }
  // líneas que tenían horario y hoy no vienen. Alguna puede retirarse; muchas a la vez es un fichero incompleto: no se
  // publica (sigue la red de ayer y salta el aviso). Si a los 3 días sigue igual, es que las han quitado de verdad
  for (const { group, known, gone, tooMany } of goneLines(bank, new Set(regular.filter((x) => an.lines.get(x.id).last >= 0).map((x) => x.id)), today)) {
    const text = `${group} ya no trae ${gone.length} de las ${known} líneas que tenían horario: ${gone.join(', ')}`;
    if (tooMany) {
      const days = await publishedDays();
      if (!(days > 3)) throw new Error(`${text}. No se publica (la red publicada tiene ${days === null ? '?' : days.toFixed(1)} días)`);
    }
    console.warn(`   ⚠️ ${text}`);
    retire(bank, gone, today);
  }
  learn(regular, bank, an);
  const fixed = repair(regular, bank, {
    an,
    replaced: (id, day) => {
      const r = roadDays.get(id + ROAD);
      return !!r && r.n[day - r.base] > 0;
    },
    hasStop: (c) => stops.has(c),
    onStops: (id, codes) => {
      const { li } = pending.find((x) => x.id === id);
      for (const c of codes) stops.get(c)?.lines.add(li);
    },
  });
  for (const [t, m] of [['Días que faltaban', fixed.days], ['Festivos que venían como laborables', fixed.holidays], ['Líneas que se cortaban', fixed.cut], ['Líneas mal en el fichero', fixed.bad]])
    for (const [k, d] of m) console.log(`🩹 ${t} · ${k} ${lines.find((l) => l.id === k)?.short ?? ''}: ${showDays(d)} (horario estimado)`);
  for (const [k, d] of fixed.unfilled) console.warn(`   ⚠️ ${k} sin horario y sin nada con que rellenarlo: ${showDays(d)}`);
  for (const [{ json, li }, feed] of back) if (feed.mode !== 'bus') for (const p of json.patterns) if (p.m) rail.push([li, p.p]);
  saveBank(bank, bankFile);
  const estBy = new Map(); // días estimados → líneas
  for (const { json, name, li } of pending) {
    lines[li].heads = json.patterns.map((o) => o.h);
    const text = JSON.stringify(json);
    writeFileSync(join(OUT, 'lines', name), text);
    fileHashes[name] = shortHash(text);
    if (json.cal.est) estBy.set(json.cal.est, [...(estBy.get(json.cal.est) ?? []), li]);
  }

  // --- Fichero principal ---
  // estaciones con andenes separados: el punto de cada línea, sobre su línea a la altura de su andén (si está a más de
  // 4 m del de la estación: si no, ya se ve sobre ella). [código, [línea, lat, lon], …]
  const plat = [];
  for (const [k, m] of platAt) {
    const s = stops.get(k);
    if (!s) continue;
    const per = [...m].map(([li, [a, b, n]]) => [li, r5(a / n), r5(b / n)]).filter(([, la, lo]) => Math.hypot((la - s.lat) * 111000, (lo - s.lon) * 83000) > 4);
    if (per.length) plat.push([k, ...per]);
  }
  const stopList = [...stops.values()].map((s) => {
    const row = [s.code, s.name, r5(s.lat), r5(s.lon), s.ops, [...s.lines].filter((x) => x !== undefined).sort((a, b) => a - b)];
    if (s.platforms.size) row.push([...s.platforms].sort((a, b) => a - b)); // andenes de metro (códigos iMetro)
    return row;
  });
  // hasta qué día llega el horario oficial de cada operador: si caduca (el operador tarda en publicar el nuevo), la
  // app lo dice en vez de enseñar las paradas vacías. Si llega al final de la ventana, no se indica.
  const cover = {};
  for (const [op, i] of Object.entries(coverIdx)) if (i < CAL.days.length - 1) cover[op] = i < 0 ? CAL.base : ymd(CAL.days[i]);
  console.log(`Horarios: ventana ${CAL.base} + ${CAL.days.length} días${Object.keys(cover).length ? ` · acaban antes: ${Object.entries(cover).map(([o, d]) => `${o} ${d}`).join(', ')}` : ' · todos los operadores la cubren entera'}`);
  // buses que sustituyen a un tren: cuántos hace al día cada recorrido (el día que más)
  const roadTrips = new Map(byRoad.map(({ json, li }) => [li, json.patterns.map((p) => {
    const perDay = [];
    for (const [svc, ...starts] of p.t ?? []) [...json.cal.svc[svc]].forEach((on, i) => on === '1' && (perDay[i] = (perDay[i] ?? 0) + starts.length));
    return [p.p, perDay.reduce((a, b) => Math.max(a, b), 0)];
  })]));
  const index = {
    v: 1,
    generated: new Date().toISOString(),
    lines: lines.map((l) => [l.id, l.op, l.short, l.long, l.color, l.text, l.url, l.heads || [], l.mode || 'bus']),
    // líneas que comparten vía: cada una en su carril, una al lado de otra
    rail: railLanes(rail, lines, encodePolyline, simplify, roadTrips),
    stops: stopList,
    plat,
    ambStopKey,
    ambPatterns,
    stationAlias,
    // estaciones de metro/funicular de TMB como lugares buscables
    places: [], // las estaciones de metro ya son paradas buscables
    files: fileHashes,
    ...(Object.keys(cover).length ? { cover } : {}),
    // días con horario estimado: primer día de la ventana y, por cada calendario distinto, sus días en 0/1 y sus líneas
    ...(estBy.size ? { est: { base: CAL.base, days: [...estBy] } } : {}),
    xfer,
  };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'network.json'), JSON.stringify(index));
  await buildPlaces();
  await buildStations(stops, lines);
  // la app consulta este fichero diminuto para saber si hay una red más nueva que la suya
  // huella del contenido (sin la fecha): si no cambia, las apps no descargan nada
  const { generated: _g, ...content } = index;
  writeFileSync(join(OUT, 'version.json'), JSON.stringify({ generated: index.generated, hash: shortHash(JSON.stringify(content)), lines: lines.length, stops: stopList.length }));
  console.log(`Líneas: ${lines.length}. network.json: ${Math.round(JSON.stringify(index).length / 1024)} KB`);
}

// ---------- lugares de interés (OpenStreetMap) para el buscador ----------
// Monumentos, museos, hospitales, universidades, centros comerciales, estadios, playas, parques, mercados,
// teatros, hoteles, terminales del aeropuerto… de todo el área metropolitana. Si Overpass no responde,
// se usa la copia de la última vez (la búsqueda de lugares nunca se queda vacía).
const POI_BBOX = '41.20,1.80,41.70,2.55';
const POI_QUERY = `[out:json][timeout:240];
(
  nwr["tourism"~"^(attraction|museum|gallery|viewpoint|theme_park|zoo|aquarium|hotel|hostel)$"]["name"](${POI_BBOX});
  nwr["amenity"~"^(hospital|clinic|university|college|theatre|cinema|library|townhall|marketplace|arts_centre|conference_centre|exhibition_centre|bus_station|courthouse|place_of_worship|events_venue|music_venue|nightclub)$"]["name"](${POI_BBOX});
  nwr["leisure"~"^(stadium|park|sports_centre|water_park|marina|garden|beach_resort)$"]["name"](${POI_BBOX});
  nwr["natural"="beach"]["name"](${POI_BBOX});
  nwr["shop"~"^(mall|department_store)$"]["name"](${POI_BBOX});
  nwr["aeroway"="terminal"]["name"](${POI_BBOX});
  nwr["historic"~"^(monument|castle|archaeological_site|memorial)$"]["name"]["wikidata"](${POI_BBOX});
  nwr["building"~"^(stadium|cathedral|university|hospital|train_station)$"]["name"](${POI_BBOX});
);
out center tags;`;

// categoría (una letra) → la app pone el icono
function poiCat(t) {
  if (t.aeroway) return 'a';
  if (t.amenity === 'hospital' || t.amenity === 'clinic' || t.building === 'hospital') return 'h';
  if (t.amenity === 'university' || t.amenity === 'college' || t.building === 'university') return 'u';
  if (t.shop) return 's';
  if (t.leisure === 'stadium' || t.building === 'stadium' || t.leisure === 'sports_centre') return 'd';
  if (t.natural === 'beach' || t.leisure === 'beach_resort') return 'b';
  if (t.leisure === 'park' || t.leisure === 'garden') return 'p';
  if (t.tourism === 'hotel' || t.tourism === 'hostel') return 'z';
  if (t.tourism === 'museum' || t.tourism === 'gallery' || t.amenity === 'arts_centre') return 'm';
  if (t.amenity === 'theatre' || t.amenity === 'cinema' || t.amenity === 'music_venue' || t.amenity === 'events_venue' || t.amenity === 'nightclub') return 't';
  if (t.amenity === 'marketplace') return 'k';
  if (t.amenity === 'place_of_worship' || t.building === 'cathedral') return 'w';
  if (t.amenity === 'townhall' || t.amenity === 'courthouse') return 'g';
  if (t.amenity === 'library') return 'l';
  if (t.amenity === 'bus_station' || t.building === 'train_station') return 'e';
  return 'x'; // monumento, atracción, mirador…
}

async function buildPlaces() {
  const cacheFile = join(CACHE, 'pois.json');
  let raw = null;
  for (const url of ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']) {
    try {
      console.log('Descargando lugares de interés de', url);
      const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(POI_QUERY), headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'BusMet/2 (datos abiertos)' }, signal: AbortSignal.timeout(300000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      raw = await r.json();
      if (!raw.elements?.length) throw new Error('vacío');
      writeFileSync(cacheFile, JSON.stringify(raw));
      break;
    } catch (e) {
      console.warn('   ', e.message);
    }
  }
  if (!raw && existsSync(cacheFile)) {
    console.warn('   ⚠️ Se usan los lugares de la última vez');
    raw = JSON.parse(readFileSync(cacheFile, 'utf8'));
  }
  if (!raw) {
    // último recurso: la copia que sube cada versión de la app (seed/places.json en el repositorio de datos)
    const seed = join(import.meta.dirname, '..', 'seed', 'places.json');
    if (existsSync(seed)) {
      console.warn('   ⚠️ Se usan los lugares de la última versión publicada');
      writeFileSync(join(OUT, 'places.json'), readFileSync(seed));
    } else console.warn('   Sin lugares de interés');
    return;
  }
  const seen = new Map();
  for (const e of raw.elements) {
    const t = e.tags || {};
    const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
    if (lat == null || !t.name) continue;
    const name = t.name.trim();
    const key = name.toLowerCase() + '|' + lat.toFixed(3) + ',' + lon.toFixed(3);
    if (seen.has(key)) continue;
    // otros nombres por los que se busca (castellano, inglés, nombre corto u oficial)
    const alias = [...new Set([t['name:es'], t['name:en'], t['name:ca'], t.alt_name, t.short_name, t.official_name].filter((x) => x && x !== name))].join('|');
    const town = t['addr:city'] || '';
    const row = [name, r5(lat), r5(lon), poiCat(t)];
    if (alias || town) row.push(alias);
    if (town) row.push(town);
    seen.set(key, row);
  }
  const places = [...seen.values()];
  writeFileSync(join(OUT, 'places.json'), JSON.stringify({ generated: new Date().toISOString(), places }));
  console.log(`Lugares de interés: ${places.length}`);
}

// ---------- andenes y accesos del metro (OpenStreetMap) para el «mejor vagón» ----------
// Por cada estación de metro (y FGC con trazado de metro): dónde está el andén de cada línea y dónde están los
// accesos (con el nombre de su calle). Con el sentido de la marcha, la app sabe si te conviene ir delante, en
// medio o detrás para el transbordo o para la salida más cercana a tu destino.
const METRO_BBOX = '41.20,1.85,41.65,2.40';
// Centro real del andén donde el punto de parada de OSM queda a más de un vagón de él (medido el 22/12/2026 con el
// dibujo de 56 andenes: en los demás, 2 m de diferencia de mediana)
const PLATFORM_CENTER = {
  'M6660126|L1': [41.3876, 2.16896], // Catalunya
  'M6660324|L3': [41.37656, 2.17561], // Drassanes
  'M6660215|L2': [41.40044, 2.17934], // Monumental
  'M6660129|L1': [41.39475, 2.18578], // Marina
  'FPM|L7': [41.40139, 2.14741], // Pl. Molina
};
const METRO_OSM_QUERY = `[out:json][timeout:180];
rel["route"="subway"](${METRO_BBOX});
out body;
node(r)["public_transport"="stop_position"];
out;
node["railway"="subway_entrance"](${METRO_BBOX});
out;`;

async function overpassJson(query, cacheFile, label) {
  for (const url of ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']) {
    try {
      console.log(`Descargando ${label} de`, url);
      const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(query), headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'BusMet/2 (datos abiertos)' }, signal: AbortSignal.timeout(240000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const raw = await r.json();
      if (!raw.elements?.length) throw new Error('vacío');
      writeFileSync(cacheFile, JSON.stringify(raw));
      return raw;
    } catch (e) {
      console.warn('   ', e.message);
    }
  }
  if (existsSync(cacheFile)) {
    console.warn(`   ⚠️ Se usan ${label} de la última vez`);
    return JSON.parse(readFileSync(cacheFile, 'utf8'));
  }
  return null;
}

async function buildStations(stops, lines) {
  const raw = await overpassJson(METRO_OSM_QUERY, join(CACHE, 'metro-osm.json'), 'andenes y accesos del metro');
  if (!raw) {
    const seed = join(import.meta.dirname, '..', 'seed', 'stations.json');
    if (existsSync(seed)) {
      console.warn('   ⚠️ Se usan los andenes de la última versión publicada');
      writeFileSync(join(OUT, 'stations.json'), readFileSync(seed));
    } else console.warn('   Sin andenes del metro');
    return;
  }
  const nodes = new Map(raw.elements.filter((e) => e.type === 'node').map((e) => [e.id, e]));
  // estaciones de metro y FGC con los nombres de sus líneas
  const st = [...stops.values()]
    .filter((s) => s.ops & (4 | 32))
    .map((s) => ({ code: s.code, lat: s.lat, lon: s.lon, shorts: new Set([...s.lines].map((li) => lines[li]?.short).filter(Boolean)) }));
  const nearest = (lat, lon, ok, max) => {
    let best = null, bd = max;
    for (const s of st) {
      if (!ok(s)) continue;
      const d = dist([lat, lon], [s.lat, s.lon]);
      if (d < bd) [best, bd] = [s, d];
    }
    return best;
  };
  const out = {};
  const slot = (code) => (out[code] ??= { p: {}, e: [] });
  for (const rel of raw.elements.filter((e) => e.type === 'relation')) {
    const ref = rel.tags?.ref;
    if (!ref) continue;
    for (const m of rel.members ?? []) {
      if (m.type !== 'node' || !/^stop/.test(m.role)) continue;
      const n = nodes.get(m.ref);
      if (!n) continue;
      const s = nearest(n.lat, n.lon, (x) => x.shorts.has(ref), 400); // en Passeig de Gràcia el andén de la L3 está a 268 m del centro de la estación
      if (!s) continue;
      const list = (slot(s.code).p[ref] ??= []);
      if (!list.some(([la, lo]) => dist([la, lo], [n.lat, n.lon]) < 8)) list.push([r5(n.lat), r5(n.lon)]);
    }
  }
  for (const n of nodes.values()) {
    if (n.tags?.railway !== 'subway_entrance') continue;
    const s = nearest(n.lat, n.lon, () => true, 300);
    if (!s) continue;
    slot(s.code).e.push([(n.tags.name || n.tags.ref || '').trim(), r5(n.lat), r5(n.lon), n.tags.wheelchair === 'yes' ? 1 : 0]);
  }
  // FGC: las S y las R paran en los mismos andenes que la L6 (Vallès) y la L8 (Llobregat); OSM solo los da como metro
  for (const s of st)
    for (const l of s.shorts) {
      const p = out[s.code]?.p;
      const twin = /^S[12]$/.test(l) ? 'L6' : /^(S[3-9]|R[56]\d?)$/.test(l) ? 'L8' : '';
      if (p && !p[l] && p[twin]) p[l] = p[twin];
    }
  for (const [k, c] of Object.entries(PLATFORM_CENTER)) {
    const [code, l] = k.split('|');
    if (out[code]?.p[l]) out[code].p[l] = [c];
  }
  writeFileSync(join(OUT, 'stations.json'), JSON.stringify({ generated: new Date().toISOString(), st: out }));
  const withLines = Object.values(out).filter((o) => Object.keys(o.p).length).length;
  console.log(`Andenes del metro: ${withLines} estaciones con posición de andén · ${Object.values(out).reduce((a, o) => a + o.e.length, 0)} accesos`);
}

main().catch((e) => { console.error(e); process.exit(1); });


// ---------- vías de tren reales (OpenStreetMap) ----------
const RAIL_OSM_QUERY = `[out:json][timeout:240];way["railway"="rail"][!"service"](${RAIL_AREA.join(',')});out geom qt;`;
// metro, tranvía y vías de ancho métrico (FGC Llobregat-Anoia), solo en el área de Barcelona: consulta pequeña
// aparte (junto con las de toda Catalunya, los servidores no la terminaban)
const CITY_RAIL_QUERY = `[out:json][timeout:180];way["railway"~"^(narrow_gauge|subway|tram|light_rail)$"][!"service"](${METRO_AREA.join(',')});out geom qt;`;

/** red de vías de Catalunya: se descarga como mucho cada 60 días (casi no cambia); si no, la de la caché o la copia */
async function loadRailNet() {
  const cacheFile = join(CACHE, 'rail-osm.json');
  const seed = join(import.meta.dirname, '..', 'seed', 'rail-osm.json');
  const read = (f) => {
    try {
      const j = JSON.parse(readFileSync(f, 'utf8'));
      return Array.isArray(j?.ways) && j.ways.length ? j : null;
    } catch {
      return null;
    }
  };
  // la copia más nueva de las dos (la de la última versión publicada también cuenta, con su fecha)
  const kept = [read(cacheFile), read(seed)].filter(Boolean).sort((a, b) => (Date.parse(b.generated) || 0) - (Date.parse(a.generated) || 0));
  let data = kept[0] ?? null;
  // las de metro y tranvía van aparte: si falta su descarga, se conservan las que haya (si no, esas líneas salían con
  // rectas de estación a estación aunque hubiera una copia buena guardada)
  const city = kept.map((x) => x.city).filter(Boolean).sort((a, b) => (Date.parse(b.generated) || 0) - (Date.parse(a.generated) || 0))[0];
  if (data && city) data = { ...data, city };
  const old = !data || Date.now() - Date.parse(data.generated || 0) > 60 * 864e5;
  if (old) {
    for (const url of ['https://overpass.kumi.systems/api/interpreter', 'https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter']) {
      try {
        console.log('Descargando las vías de tren de', url);
        const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(RAIL_OSM_QUERY), headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'BusMet/2 (datos abiertos)' }, signal: AbortSignal.timeout(240000) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const raw = await r.json();
        const ways = raw.elements.filter((e) => e.type === 'way' && e.geometry).map((w) => w.geometry.flatMap((g) => [Math.round(g.lat * 1e6), Math.round(g.lon * 1e6)]));
        if (ways.length < 500) throw new Error('incompleto');
        data = { ...(data ?? {}), generated: new Date().toISOString(), ways };
        writeFileSync(cacheFile, JSON.stringify(data));
        break;
      } catch (e) {
        console.warn('   ', e.message);
      }
    }
  }
  if (!data) {
    console.warn('   Sin vías de tren: Rodalies se dibuja por estaciones');
    return null;
  }
  // metro, tranvía y ancho métrico: también como mucho cada 60 días; sin ellos, el trazado oficial
  const cityOld = !data.city || Date.now() - Date.parse(data.city.generated || 0) > 60 * 864e5;
  if (cityOld) {
    for (const url of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter']) {
      try {
        console.log('Descargando las vías de metro y tranvía de', url);
        const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(CITY_RAIL_QUERY), headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'BusMet/2 (datos abiertos)' }, signal: AbortSignal.timeout(200000) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const raw = await r.json();
        const els = raw.elements.filter((e) => e.type === 'way' && e.geometry);
        const geom = (w) => w.geometry.flatMap((g) => [Math.round(g.lat * 1e6), Math.round(g.lon * 1e6)]);
        const kind = (e) => e.tags?.railway;
        const city = { generated: new Date().toISOString(), narrow: els.filter((e) => kind(e) === 'narrow_gauge').map(geom), subway: els.filter((e) => kind(e) === 'subway').map(geom), tram: els.filter((e) => ['tram', 'light_rail'].includes(kind(e))).map(geom) };
        if (city.subway.length < 50 || city.tram.length < 20) throw new Error('incompleto');
        data = { ...data, city };
        writeFileSync(cacheFile, JSON.stringify(data));
        break;
      } catch (e) {
        console.warn('   ', e.message);
      }
    }
  }
  return {
    rail: railGraph([...data.ways, ...(data.city?.narrow ?? [])], 'tren'),
    subway: data.city?.subway?.length ? railGraph(data.city.subway, 'metro') : null,
    tram: data.city?.tram?.length ? railGraph(data.city.tram, 'tranvía') : null,
  };
}

/** grafo de las vías: nodos = puntos de las vías (los compartidos unen las vías entre sí) */
function railGraph(ways, label = 'tren') {
  const id = new Map();
  const lat = [], lon = [], adj = [];
  const node = (la, lo) => {
    const k = `${la},${lo}`; // texto: como número (la * 1e9 + lo) perdía precisión y juntaba nodos cercanos
    let i = id.get(k);
    if (i === undefined) {
      i = lat.length;
      id.set(k, i);
      lat.push(la / 1e6);
      lon.push(lo / 1e6);
      adj.push([]);
    }
    return i;
  };
  for (const w of ways) {
    let prev = -1;
    for (let j = 0; j < w.length; j += 2) {
      const n = node(w[j], w[j + 1]);
      if (prev >= 0 && prev !== n) {
        const d = dist([lat[prev], lon[prev]], [lat[n], lon[n]]);
        adj[prev].push(n, d);
        adj[n].push(prev, d);
      }
      prev = n;
    }
  }
  // rejilla para encontrar la vía más cercana a cada estación
  const G = 0.01, grid = new Map();
  const cell = (a, b) => `${Math.floor(a / G)},${Math.floor(b / G)}`;
  for (let i = 0; i < lat.length; i++) {
    const c = cell(lat[i], lon[i]);
    if (!grid.has(c)) grid.set(c, []);
    grid.get(c).push(i);
  }
  // «cosido»: en OpenStreetMap a veces dos tramos de la misma vía no comparten el punto de unión (quedan a pocos
  // metros); sin unirlos, el camino daba un rodeo de decenas de km. Cada final de vía se une a lo que tenga a < 25 m
  const ends = [];
  for (const w of ways) if (w.length >= 4) ends.push(id.get(`${w[0]},${w[1]}`), id.get(`${w[w.length - 2]},${w[w.length - 1]}`));
  for (const e of ends) {
    const ci = Math.floor(lat[e] / G), cj = Math.floor(lon[e] / G);
    for (let a = ci - 1; a <= ci + 1; a++)
      for (let b = cj - 1; b <= cj + 1; b++)
        for (const i of grid.get(`${a},${b}`) || []) {
          if (i === e) continue;
          const d = dist([lat[e], lon[e]], [lat[i], lon[i]]);
          if (d < 25 && !adj[e].includes(i)) {
            adj[e].push(i, d);
            adj[i].push(e, d);
          }
        }
  }
  const snap = ([la, lo]) => {
    let best = -1, bd = 400;
    const ci = Math.floor(la / G), cj = Math.floor(lo / G);
    for (let a = ci - 1; a <= ci + 1; a++)
      for (let b = cj - 1; b <= cj + 1; b++)
        for (const i of grid.get(`${a},${b}`) || []) {
          const d = dist([la, lo], [lat[i], lon[i]]);
          if (d < bd) [best, bd] = [i, d];
        }
    return best;
  };
  // A* por las vías (montículo binario)
  const route = (s, t) => {
    const g = new Map([[s, 0]]), prev = new Map(), closed = new Set();
    const h = (i) => dist([lat[i], lon[i]], [lat[t], lon[t]]);
    const heap = [[h(s), s]];
    const push = (x) => {
      heap.push(x);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p][0] <= heap[i][0]) break;
        [heap[p], heap[i]] = [heap[i], heap[p]];
        i = p;
      }
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === i) break;
          [heap[m], heap[i]] = [heap[i], heap[m]];
          i = m;
        }
      }
      return top;
    };
    let steps = 0;
    while (heap.length && steps++ < 400000) {
      const [, u] = pop();
      if (u === t) break;
      if (closed.has(u)) continue;
      closed.add(u);
      const a = adj[u];
      for (let k = 0; k < a.length; k += 2) {
        const v = a[k], nd = g.get(u) + a[k + 1];
        if (nd < (g.get(v) ?? Infinity)) {
          g.set(v, nd);
          prev.set(v, u);
          push([nd + h(v), v]);
        }
      }
    }
    if (!g.has(t)) return null;
    const out = [t];
    while (out[0] !== s) out.unshift(prev.get(out[0]));
    return { pts: out.map((i) => [lat[i], lon[i]]), len: g.get(t) };
  };
  const memo = new Map();
  /** el camino por estas vías entre dos estaciones seguidas (o null) */
  const segment = (a, b) => {
    const key = a.join() + '>' + b.join();
    let seg = memo.get(key);
    if (seg === undefined) {
      seg = null;
      const sa = snap(a), sb = snap(b);
      const straight = dist(a, b);
      if (sa >= 0 && sb >= 0 && sa !== sb) {
        const r = route(sa, sb);
        // por la vía, sin rodeos absurdos (un tren no da la vuelta por otra línea)
        if (r && r.len <= straight * 1.6 + 1500) seg = r.pts;
        if (process.env.DBG_RAIL && !seg) console.log('DBG', label, a.join(), b.join(), r ? `largo ${Math.round(r.len)} vs ${Math.round(straight)}` : 'sin camino');
      } else if (process.env.DBG_RAIL) console.log('DBG', label, a.join(), b.join(), `snap ${sa} ${sb}`);
      memo.set(key, seg);
    }
    return seg;
  };
  /** recorrido por las vías de una secuencia de estaciones; cada tramo que no se encuentre en estas vías se busca
   *  en las de `alts` (FGC: por Barcelona y l'Hospitalet sus túneles están marcados como de metro en OpenStreetMap)
   *  y, si tampoco, el trozo de `fallback` */
  const follow = (stations, fallback, alts = []) => {
    // solo puntos de la vía: el punto exacto de la estación a veces queda a decenas de metros de las vías
    // principales (Sants, Plaça de Catalunya…) y, si se añadía, la línea hacía un pico hasta él y volvía
    const out = [];
    let onRail = 0;
    for (let i = 1; i < stations.length; i++) {
      const a = stations[i - 1], b = stations[i];
      // el camino por las vías no puede alejarse del trazado oficial: la estación puede quedar junto a la vía de
      // otra línea (en Plaça de Sants, la L5 se enganchaba a la de la L1 y daba la vuelta por Hostafrancs)
      const fits = (seg) => seg && (!fallback?.fits || fallback.fits(a, b, seg));
      let seg = segment(a, b);
      if (!fits(seg)) seg = null;
      for (const g of alts) if (!seg && g) seg = fits(g.segment(a, b)) ? g.segment(a, b) : null;
      if (seg) {
        const last = out[out.length - 1];
        out.push(...(last && last[0] === seg[0][0] && last[1] === seg[0][1] ? seg.slice(1) : seg));
        onRail++;
      } else {
        if (!out.length) out.push(a);
        out.push(...(fallback ? fallback.between(a, b) : []), b);
      }
    }
    return onRail ? despike(unloop(out, stations), stations) : null;
  };
  // ¿quitar estos puntos deja una estación del recorrido lejos de la línea? (los trenes que entran en una
  // terminal y salen marcha atrás, como en Tortosa o Cerbère, hacen una ida y vuelta de verdad)
  const segDist = (p, a, b) => {
    const ax = (a[1] - p[1]) * 83000, ay = (a[0] - p[0]) * 111000, bx = (b[1] - p[1]) * 83000, by = (b[0] - p[0]) * 111000;
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
    return Math.hypot(ax + t * dx, ay + t * dy);
  };
  const needed = (stations, removed, a, b) => stations.some((st) => segDist(st, a, b) > 300 && removed.some((q) => dist(st, q) < 300));
  /** corta los rodeos: si el camino vuelve a pasar a < 30 m de un punto anterior tras dar una vuelta, sobra la vuelta */
  const unloop = (pts, stations = []) => {
    const P = pts.slice();
    for (let i = 0; i < P.length; i++) {
      let run = 0;
      for (let j = i + 1; j < Math.min(P.length, i + 80); j++) {
        run += dist(P[j - 1], P[j]);
        if (j > i + 1 && run > 120 && dist(P[i], P[j]) < 30) {
          if (!needed(stations, P.slice(i + 1, j), P[i], P[j])) P.splice(i + 1, j - i - 1);
          break;
        }
      }
    }
    return P;
  };
  /** quita las idas y vueltas (la estación enganchada a una vía secundaria hace entrar y salir de ella) */
  const despike = (pts, stations = []) => {
    const P = pts.slice();
    const vec = (a, b) => [(b[1] - a[1]) * 83000, (b[0] - a[0]) * 111000];
    for (let i = 1; i + 1 < P.length; ) {
      const u = vec(P[i], P[i - 1]), v = vec(P[i], P[i + 1]);
      const lu = Math.hypot(u[0], u[1]), lv = Math.hypot(v[0], v[1]);
      // un punto pegado (< 40 m) al siguiente esconde la ida y vuelta al medir el ángulo: se funde con él
      if (lv < 40 && i + 2 < P.length) {
        P.splice(i + 1, 1);
        continue;
      }
      // gancho en dos vértices: llega, da un paso corto (< 80 m) y sale en sentido contrario
      if (lv < 80 && i + 2 < P.length) {
        const w = vec(P[i + 1], P[i + 2]), lw = Math.hypot(w[0], w[1]);
        if (lu > 0 && lw > 0 && (-u[0] * w[0] - u[1] * w[1]) / (lu * lw) < (label === 'tranvía' ? -0.9 : -0.5) && !needed(stations, [P[i], P[i + 1]], P[i - 1], P[i + 2])) {
          P.splice(i, 2);
          i = Math.max(1, i - 1);
          continue;
        }
      }
      // un tren nunca gira más de ~125° en un vértice (sólo invierte en estación, y eso lo protege «needed»); el tranvía sí dobla esquinas
      if (lu > 0 && lv > 0 && (u[0] * v[0] + u[1] * v[1]) / (lu * lv) > (label === 'tranvía' ? 0.9 : 0.6) && !needed(stations, [P[i]], P[i - 1], P[i + 1])) {
        P.splice(i, 1);
        i = Math.max(1, i - 1);
      } else i++;
    }
    return P;
  };
  console.log(`Vías de ${label}: ${lat.length} puntos`);
  return { follow, despike, segment };
}
