// Verificador de horarios: compara las salidas que calcula la app con las de los GTFS oficiales, parada a parada.
//
//   node scripts/check-horarios.mjs [AAAAMMDD ...] [--data=public/data] [--feeds=tmb,amb,metro,tram,renfe,fgc]
//
// Lee los GTFS de .cache/ (los descarga build-data) con un lector propio, independiente del de build-data, y
// calcula para cada línea y parada las salidas «de verdad» del día entero. Las de la app salen del motor
// de horarios (src/timetable.ts) con los ficheros de public/data. Solo cuenta las paradas con hora publicada en el
// GTFS (TMB solo publica la de algunas paradas: el resto la interpola la app y no hay con qué compararla).
// Termina con código 1 si hay diferencias por encima del umbral (sirve de prueba antes de publicar).
//
// También corre cada noche en el repositorio de datos (GitHub), después de regenerar la red: allí no hay código de
// la app ni vite, así que usa la copia del motor que deja `npm run release` en scripts/engine/. Los GTFS se leen de
// CACHE_DIR si está definida.
import { isHolidayAll, loadBank, lostLines } from './calendario.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';

const ROOT = join(import.meta.dirname, '..');
const args = process.argv.slice(2);
const opt = (k, d) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const DATA = resolve(ROOT, opt('data', 'public/data'));
const CACHE = process.env.CACHE_DIR ? resolve(process.env.CACHE_DIR) : join(ROOT, '.cache');
const FEEDS = opt('feeds', 'tmb,amb,metro,tram,renfe,fgc').split(',');
const VERBOSE = args.includes('-v');

// ---------- GTFS (lector propio) ----------
function parseLine(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else q = false;
      } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}
function* rows(zip, name, pre) {
  const raw = zip[name];
  if (!raw) return;
  const text = strFromU8(raw).replace(/^﻿/, '');
  let header = null, start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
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
const secs = (t) => {
  const m = /^(\d+):(\d\d):(\d\d)$/.exec((t || '').trim());
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : -1;
};
const dayNum = (ymd) => Math.round(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)) / 86400000);
const numYmd = (n) => new Date(n * 86400000).toISOString().slice(0, 10).replace(/-/g, '');
const WD = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** ¿circula el servicio ese día? (calendar.txt + calendar_dates.txt, según la especificación GTFS) */
function serviceDays(zip) {
  const cal = new Map(), exc = new Map();
  for (const c of rows(zip, 'calendar.txt')) cal.set(c.service_id, c);
  for (const c of rows(zip, 'calendar_dates.txt')) {
    if (!exc.has(c.service_id)) exc.set(c.service_id, new Map());
    exc.get(c.service_id).set(c.date, c.exception_type);
  }
  return (sid, ymd) => {
    const x = exc.get(sid)?.get(ymd);
    if (x === '1') return true;
    if (x === '2') return false;
    const c = cal.get(sid);
    if (!c || ymd < c.start_date || ymd > c.end_date) return false;
    return c[WD[new Date(dayNum(ymd) * 86400000).getUTCDay()]] === '1';
  };
}

const zips = new Map();
const zipOf = (name, filter) => {
  if (!zips.has(name)) {
    const p = join(CACHE, name);
    if (!existsSync(p)) throw new Error(`falta ${p} (ejecuta antes build-data)`);
    zips.set(name, unzipSync(new Uint8Array(readFileSync(p)), filter ? { filter } : undefined));
  }
  return zips.get(name);
};
const GTFS_FILES = /^(agency|routes|trips|stops|stop_times|calendar|calendar_dates|frequencies).txt$/;

const CFG = {
  tmb: { zip: 'tmb.zip', P: 't:', types: ['3', '700'], bus: true },
  amb: { zip: 'amb.zip', P: 'a:', types: ['3', '700'], bus: true },
  metro: { zip: 'tmb.zip', P: 'm:', types: ['1', '7'], prefix: 'M', codeOf: (id) => id.replace(/^\D+/, '') },
  tram0: { zip: 'tram0.zip', P: 'r0:', types: ['0', '2', '900'], road: ['3', '700'], prefix: 'T', codeOf: (id) => id.replace(/^\D+/, '') },
  tram1: { zip: 'tram1.zip', P: 'r1:', types: ['0', '2', '900'], road: ['3', '700'], prefix: 'T', codeOf: (id) => id.replace(/^\D+/, '') },
  renfe: { zip: 'renfe.zip', P: 'rod:', types: ['2'], road: ['3', '700'], prefix: 'R', codeOf: (id) => id.replace(/^0+(?=\d)/, ''), groupShort: true, route: (r) => r.route_id.startsWith('51T'), pre: { trips: (l) => l.startsWith('51T'), stop_times: (l) => l.startsWith('51') } },
  fgc: { zip: 'fgc.zip', P: 'fgc:', types: ['1', '2', '7'], road: ['3', '700'], prefix: 'F', codeOf: (id) => id },
};
const feedNames = FEEDS.flatMap((f) => (f === 'tram' ? ['tram0', 'tram1'] : [f]));

// ---------- datos de la app ----------
const net = JSON.parse(readFileSync(join(DATA, 'network.json'), 'utf8'));
const stopCodes = new Set(net.stops.map((s) => s[0]));
const lineIds = new Set(net.lines.map((l) => l[0]));
const fileOf = (id) => `${id.replace(':', '_').replace(/[^\w.-]/g, '_')}.json`;
const lineCache = new Map();
const lineJson = (id) => {
  if (!lineCache.has(id)) {
    const p = join(DATA, 'lines', fileOf(id));
    lineCache.set(id, existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null);
  }
  return lineCache.get(id);
};

// el motor de horarios de la app: el código fuente si está (con vite) o la copia en JavaScript del repositorio de datos
let vite = null;
let TT;
if (existsSync(join(ROOT, 'src', 'timetable.ts'))) {
  const { createServer } = await import('vite');
  vite = await createServer({ root: ROOT, server: { middlewareMode: true, hmr: false }, appType: 'custom', logLevel: 'silent', optimizeDeps: { noDiscovery: true } });
  TT = await vite.ssrLoadModule('/src/timetable.ts');
} else TT = await import(new URL('./engine/timetable.mjs', import.meta.url).href);

// el día entero, de las 2:30 a las 2:30 del siguiente: así la madrugada que cruza la medianoche se mira seguida y sin
// contar nada dos veces (antes, solo cuatro franjas: a mediodía o a media tarde un fallo no se habría visto)
const DAY_FROM = 150, DAY_TO = DAY_FROM + 1440;
const inWin = (m) => m >= DAY_FROM && m < DAY_TO;

/** ¿es estimado el horario de la línea ese día (número de día)? */
function estimated(lineId, day) {
  const cal = lineJson(lineId)?.cal;
  return !!cal?.est && cal.est[day - dayNum(cal.base)] === '1';
}

/** salidas oficiales: Map(línea → Map(parada → [minutos])) para el día `ymd` */
function reference(name, ymd) {
  const c = CFG[name];
  const zip = zipOf(c.zip, c.zip === 'renfe.zip' || c.zip === 'fgc.zip' ? (f) => GTFS_FILES.test(f.name) : undefined);
  const runs = serviceDays(zip);
  const routes = new Map();
  for (const r of rows(zip, 'routes.txt')) {
    const byRoad = !!c.road?.includes(r.route_type); // buses que sustituyen a un tren: línea aparte (rod:R3-BUS)
    if ((!c.types.includes(r.route_type) && !byRoad) || (c.route && !c.route(r))) continue;
    routes.set(r.route_id, c.P + (c.groupShort ? r.route_short_name || r.route_id : r.route_id) + (byRoad ? '-BUS' : ''));
  }
  const stops = new Map(), parents = new Map();
  const all = [...rows(zip, 'stops.txt')];
  for (const s of all) if (s.location_type === '1') parents.set(s.stop_id, s);
  for (const s of all) {
    if (s.location_type && s.location_type !== '0') continue;
    let code;
    if (c.bus) {
      const base = (s.stop_code || s.stop_id).replace(/^0+(?=\d)/, '');
      code = name === 'amb' && net.ambStopKey?.[s.stop_id] ? net.ambStopKey[s.stop_id] : stopCodes.has(`${name}-${base}`) ? `${name}-${base}` : base;
    } else {
      const par = parents.get(s.parent_station) || s;
      code = c.prefix + c.codeOf(par.stop_code || par.stop_id);
      code = net.stationAlias?.[code] ?? code;
    }
    stops.set(s.stop_id, code);
  }
  // días de servicio que pueden caer en las franjas: el anterior (horas de más de 24:00), el mismo y el siguiente
  const d0 = dayNum(ymd);
  const days = [-1, 0, 1].map((sh) => [sh, numYmd(d0 + sh)]);
  // los días con horario estimado (huecos y festivos mal puestos del fichero oficial, scripts/calendario.mjs) no se
  // comparan con él: precisamente son los que trae mal. De ellos responde la comprobación de cobertura, al final
  const trips = new Map();
  const seenTrip = new Set();
  for (const t of rows(zip, 'trips.txt', c.pre?.trips)) {
    const line = routes.get(t.route_id);
    if (!line || !lineIds.has(line) || seenTrip.has(t.trip_id)) continue;
    seenTrip.add(t.trip_id);
    const shifts = days.filter(([sh, y]) => runs(t.service_id, y) && !estimated(line, d0 + sh)).map(([sh]) => sh);
    trips.set(t.trip_id, { line, shifts, st: [] });
  }
  for (const s of rows(zip, 'stop_times.txt', c.pre?.stop_times)) {
    const t = trips.get(s.trip_id);
    if (t) t.st.push([+s.stop_sequence, s.stop_id, s.departure_time || s.arrival_time, s.pickup_type, s.arrival_time || s.departure_time, s.drop_off_type]);
  }
  const freq = new Map();
  for (const f of rows(zip, 'frequencies.txt')) {
    if (!freq.has(f.trip_id)) freq.set(f.trip_id, []);
    freq.get(f.trip_id).push([secs(f.start_time), secs(f.end_time), +f.headway_secs]);
  }
  const out = new Map();
  const outA = new Map(); // llegadas (donde se puede bajar: todas menos la primera)
  const push = (map, line, code, m) => {
    if (!map.has(line)) map.set(line, new Map());
    const byStop = map.get(line);
    if (!byStop.has(code)) byStop.set(code, []);
    byStop.get(code).push(m);
  };
  // paradas con hora publicada de cada línea (cualquier día): donde se puede decir si una salida de la app sobra
  const timed = new Map();
  const untimed = new Map(); // paradas por las que pasa ese día sin hora publicada (la app la interpola)
  for (const [tid, t] of trips) {
    t.st.sort((a, b) => a[0] - b[0]);
    if (!timed.has(t.line)) timed.set(t.line, new Set());
    for (let i = 0; i < t.st.length - 1; i++) if (secs(t.st[i][2]) >= 0 && stops.get(t.st[i][1])) timed.get(t.line).add(stops.get(t.st[i][1]));
    if (!t.shifts.length) continue;
    if (!untimed.has(t.line)) untimed.set(t.line, new Set());
    for (const x of t.st) if (secs(x[2]) < 0 && stops.get(x[1])) untimed.get(t.line).add(stops.get(x[1]));
    const firstS = t.st.map((x) => secs(x[2])).find((x) => x >= 0);
    // con frecuencias, el viaje es una plantilla: se repite cada X segundos con los mismos tiempos entre paradas
    const starts = freq.get(tid)?.flatMap(([a, b, h]) => { const l = []; for (let x = a; x < b && h > 0; x += h) l.push(x - firstS); return l; }) ?? [0];
    // la app solo conoce el tramo dentro del área (Rodalies que vienen de Tarragona, etc.): fuera de él no hay
    // dónde subir ni de dónde venir
    const inArea = t.st.map((x) => { const c = stops.get(x[1]); return !!c && stopCodes.has(c); });
    const firstIn = inArea.indexOf(true), lastIn = inArea.lastIndexOf(true);
    for (let i = 0; i < t.st.length; i++) {
      const [, sid, tm, pick, atm, drop] = t.st[i];
      const sec = secs(tm), asec = secs(atm);
      const code = stops.get(sid);
      if (!code || !stopCodes.has(code)) continue;
      for (const sh of t.shifts)
        for (const st of starts) {
          // salida: en todas menos la última del área, si se puede subir
          const m = Math.round((sec + st) / 60) + sh * 1440;
          if (i < lastIn && sec >= 0 && pick !== '1' && inWin(m)) push(out, t.line, code, m);
          // llegada: en todas menos la primera del área, si se puede bajar
          const ma = Math.round((asec + st) / 60) + sh * 1440;
          if (i > firstIn && asec >= 0 && drop !== '1' && inWin(ma)) push(outA, t.line, code, ma);
        }
    }
  }
  return { out, outA, timed, untimed };
}

/** salidas (o llegadas) de la app (motor de horarios) para esa línea y parada */
function app(lineId, code, ymd, arrivals = false) {
  const d = lineJson(lineId);
  const res = [];
  if (!d?.cal) return res;
  const d0 = dayNum(ymd);
  for (const p of d.patterns) {
    const idxs = p.s.flatMap((c, k) => (c === code ? [k] : []));
    if (!idxs.length) continue;
    for (const sh of [-1, 0, 1].filter((x) => !estimated(lineId, d0 + x)))
      for (const tr of TT.tripsOn(p, d.cal, d0 + sh))
        for (const idx of idxs) {
          if (arrivals ? !TT.alightsAt(tr, idx) : !TT.boardsAt(tr, idx)) continue;
          const m = (arrivals ? TT.arrAt(tr, idx) : TT.depAt(tr, idx)) + sh * 1440;
          if (inWin(m)) res.push(m);
        }
  }
  return res;
}

/** emparejar dos listas de minutos: iguales, desfasadas (con su error) y sobrantes de cada lado */
function compare(ref, got) {
  const a = [...ref].sort((x, y) => x - y), b = [...got].sort((x, y) => x - y);
  const used = new Uint8Array(b.length);
  let exact = 0;
  const rest = [];
  // primero las iguales
  let j = 0;
  for (const x of a) {
    while (j < b.length && (b[j] < x || used[j])) j++;
    if (j < b.length && b[j] === x) { used[j] = 1; exact++; j++; } else rest.push(x);
  }
  const left = b.filter((_, i) => !used[i]);
  // luego las desfasadas: la más cercana (como mucho 45 min)
  const off = [];
  const missing = [];
  const lu = new Uint8Array(left.length);
  for (const x of rest) {
    let bi = -1, bd = 46;
    left.forEach((y, i) => { if (!lu[i] && Math.abs(y - x) < bd) [bi, bd] = [i, Math.abs(y - x)]; });
    if (bi >= 0) { lu[bi] = 1; off.push(bd); } else missing.push(x);
  }
  const extra = left.filter((_, i) => !lu[i]);
  return { exact, off, missing, extra };
}

const dates = args.filter((a) => /^\d{8}$/.test(a));
if (!dates.length) {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Madrid' }));
  const today = dayNum(`${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`);
  // hoy, el próximo sábado y el próximo domingo
  const dow = new Date(today * 86400000).getUTCDay();
  dates.push(numYmd(today), numYmd(today + ((6 - dow + 7) % 7 || 7)), numYmd(today + ((7 - dow) % 7 || 7)));
}

let bad = 0;
const total = { ref: 0, exact: 0, off1: 0, off: 0, missing: 0, extra: 0 };
for (const ymd of dates) {
  for (const name of feedNames) {
    const { out: ref, outA, timed, untimed } = reference(name, ymd);
    const s = { ref: 0, exact: 0, off1: 0, off: 0, missing: 0, extra: 0 };
    const worst = [];
    for (const [line, byStop] of ref) {
      for (const [code, mins] of byStop) {
        const r = compare(mins, app(line, code, ymd));
        s.ref += mins.length;
        s.exact += r.exact;
        s.off1 += r.off.filter((x) => x <= 1).length;
        s.off += r.off.filter((x) => x > 1).length;
        s.missing += r.missing.length;
        s.extra += r.extra.length;
        const score = r.off.filter((x) => x > 1).length + r.missing.length + r.extra.length;
        if (score) worst.push([score, line, code, Math.max(0, ...r.off), r.missing.slice(0, 3), r.extra.slice(0, 3)]);
      }
    }
    // salidas «fantasma»: las que la app enseña en paradas con hora publicada donde el GTFS no tiene ninguna de
    // esa línea en esas franjas
    for (const [line, codes] of timed)
      for (const code of codes) {
        if (ref.get(line)?.has(code) || untimed.get(line)?.has(code)) continue;
        const extra = app(line, code, ymd);
        if (!extra.length) continue;
        s.extra += extra.length;
        worst.push([extra.length, line, code, 0, [], extra.slice(0, 3)]);
      }
    // llegadas (los trenes esperan en algunas estaciones: la de llegada es antes que la de salida)
    const a = { ref: 0, exact: 0, bad: 0 };
    for (const [line, byStop] of outA)
      for (const [code, mins] of byStop) {
        const r = compare(mins, app(line, code, ymd, true));
        a.ref += mins.length;
        a.exact += r.exact;
        const nb = r.off.length + r.missing.length + r.extra.length;
        a.bad += nb;
        if (nb) worst.push([nb, line, code + ' (llegadas)', Math.max(0, ...r.off), r.missing.slice(0, 3), r.extra.slice(0, 3)]);
      }
    bad += a.bad;
    total.arr = (total.arr ?? 0) + a.ref;
    total.arrBad = (total.arrBad ?? 0) + a.bad;
    for (const k of Object.keys(s)) total[k] += s[k];
    const pct = (x) => ((100 * x) / Math.max(1, s.ref)).toFixed(2) + '%';
    console.log(`${ymd} ${name.padEnd(6)} salidas ${String(s.ref).padStart(6)} · exactas ${pct(s.exact)} · ±1 min ${pct(s.off1)} · desfasadas >1 min ${s.off} · faltan ${s.missing} · sobran ${s.extra} · llegadas ${a.ref} (distintas ${a.bad})`);
    if (VERBOSE) for (const w of worst.sort((a, b) => b[0] - a[0]).slice(0, 6)) console.log('    ', JSON.stringify(w.slice(1)));
    bad += s.off + s.missing + s.extra;
    // todos estos transportes circulan cada día del año: sin ninguna salida, el horario oficial está caducado o
    // incompleto (y la app enseñaría las paradas vacías)
    const guessed = net.lines.filter(([id]) => id.startsWith(CFG[name].P) && estimated(id, dayNum(ymd))).length;
    if (guessed) console.log(`   🩹 ${name}: ${guessed} líneas con horario estimado ese día`);
    if (!s.ref && !guessed) {
      console.log(`   ⚠️  ${name}: ninguna salida en el GTFS oficial ese día (¿horario caducado o incompleto?)`);
      bad++;
    }
  }
}
// ---------- cobertura ----------
// Comparar con el fichero oficial no basta: si el fichero trae un sábado sin buses, la copia es exacta y la app se
// queda vacía. Aquí se miran todos los días que vienen con el motor de la app: ninguno puede tener muchos menos (ni
// muchos más, en festivo) viajes que los demás de su tipo.
{
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Madrid' }));
  const today = dayNum(`${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`);
  const per = new Map(); // red → viajes por día
  let base = 0;
  for (const [id] of net.lines) {
    const d = lineJson(id);
    if (!d?.cal || id.endsWith('-BUS')) continue; // los buses de unas obras empiezan y acaban cuando toca
    const g = id.slice(0, id.indexOf(':') + 1);
    base = dayNum(d.cal.base);
    const len = Math.max(...d.cal.svc.map((m) => m.length));
    if (!per.has(g)) per.set(g, new Array(len).fill(0));
    const n = per.get(g);
    for (const p of d.patterns) for (let i = 0; i < len; i++) n[i] += TT.tripsOn(p, d.cal, base + i).length;
  }
  const mid = (a) => (a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : 0);
  for (const [g, n] of per) {
    const wd = (i) => new Date((base + i) * 86400000).getUTCDay();
    const work = mid(n.filter((x, i) => wd(i) % 6 && x)), rest = mid(n.filter((x, i) => wd(i) === 0 && x));
    const weird = [];
    n.forEach((x, i) => {
      if (base + i < today) return;
      const holiday = isHolidayAll(base + i);
      const min = 0.4 * (wd(i) % 6 && !holiday ? work : rest);
      if (x < min || !x || (holiday && rest && x > 1.5 * rest)) weird.push([i, x]);
    });
    if (!weird.length) continue;
    // en las dos próximas semanas, error (no se publica); más allá, aviso: el fichero todavía puede completarse
    const near = weird.filter(([i]) => base + i < today + 14);
    console.log(`${near.length ? '❌' : '⚠️ '} cobertura ${g} laborable ${work}, domingo ${rest} · días raros: ${weird.slice(0, 8).map(([i, x]) => `${numYmd(base + i)} (${x})`).join(', ')}`);
    bad += near.length;
  }
  console.log(`Cobertura: ${per.size} redes miradas día a día`);

  // y línea a línea: el total de la red no delata que a una le falte el festivo entero o un sentido. Solo autobuses: en
  // los trenes, menos servicio suele ser una obra. Lo que falle aquí en las dos próximas semanas no se publica
  const sunday = (d) => wdOf(d) === 0;
  const wdOf = (d) => new Date(d * 86400000).getUTCDay();
  const broken = [], quiet = [];
  for (const [id, , short] of net.lines) {
    const d = lineJson(id);
    if (!d?.cal?.svc?.length || id.endsWith('-BUS')) continue;
    const b = dayNum(d.cal.base), len = Math.max(...d.cal.svc.map((m) => m.length));
    const dirs = {};
    for (const p of d.patterns) {
      const n = (dirs[p.d] ??= new Array(len).fill(0));
      for (let i = 0; i < len; i++) n[i] += TT.tripsOn(p, d.cal, b + i).length;
    }
    const total = Array.from({ length: len }, (_, i) => Object.values(dirs).reduce((x, n) => x + n[i], 0));
    const from = Math.max(0, today - b);
    if (!total.slice(from, from + 7).some(Boolean)) quiet.push(short);
    if (!/^[at]:/.test(id)) continue;
    const days = total.map((_, i) => i);
    for (let i = from; i < Math.min(len, from + 14); i++) {
      const day = b + i, party = isHolidayAll(day) && !sunday(day);
      const around = days.filter((k) => sunday(b + k) && Math.abs(k - i) <= 7);
      if (party && !total[i] && !/(1225|0101)$/.test(numYmd(day)) && around.length && around.every((k) => total[k])) broken.push(`${short} vacía el festivo ${numYmd(day)}`);
      if (party && total[i] && !days.some((k) => total[k] && !(isHolidayAll(b + k) && !sunday(b + k)))) broken.push(`${short} solo sale en festivos (${numYmd(day)})`);
      if (party || !total[i]) continue;
      const same = days.filter((k) => wdOf(b + k) === wdOf(day) && !isHolidayAll(b + k));
      const best = same.reduce((x, k) => (total[k] > total[x] ? k : x), i);
      for (const [k, n] of Object.entries(dirs)) {
        const o = Object.entries(dirs).find(([x, m]) => x !== k && m[best] > 0)?.[1];
        if (!o || n[best] < 0.5 * o[best]) continue;
        const back = o[i] / o[best];
        if (n[i] < 0.4 * n[best] && back >= 0.8 && back <= 1.3) broken.push(`${short} casi sin buses en un sentido el ${numYmd(day)} (${n[i]} de ${n[best]})`);
      }
    }
  }
  if (broken.length) console.log(`❌ líneas con el horario mal: ${broken.slice(0, 12).join(' · ')}${broken.length > 12 ? ` y ${broken.length - 12} más` : ''}`);
  bad += broken.length;
  // líneas de siempre que han desaparecido de la red: aviso (puede que las hayan retirado)
  const lost = lostLines(loadBank(join(CACHE, 'banco.zip')), new Set(net.lines.map((l) => l[0])), numYmd(today));
  if (lost.length) console.log(`⚠️  líneas de siempre que ya no están en la red: ${lost.map((x) => x.id).join(', ')}`);
  if (quiet.length) console.log(`   sin ningún viaje en los próximos 7 días: ${quiet.join(', ')}`);
  console.log(`Cobertura: ${net.lines.length} líneas miradas una a una`);
}

const pct = (x) => ((100 * x) / Math.max(1, total.ref)).toFixed(2) + '%';
console.log(`TOTAL salidas ${total.ref} · exactas ${pct(total.exact)} · ±1 min ${pct(total.off1)} · desfasadas >1 min ${pct(total.off)} · faltan ${pct(total.missing)} · sobran ${total.extra} · llegadas ${total.arr ?? 0} (distintas ${total.arrBad ?? 0})`);
await vite?.close();
const limit = +opt('max', '-1');
process.exit(limit >= 0 && bad > limit ? 1 : 0);
