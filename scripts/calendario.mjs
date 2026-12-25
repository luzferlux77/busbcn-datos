// Calendario a prueba de huecos. Los ficheros oficiales traen a veces días enteros sin servicio que en realidad lo
// tienen, y copiarlos tal cual dejaba la app vacía esos días. Visto el 21-12-2026:
// - TMB: ningún bus los sábados (salvo festivos) y ningún metro los viernes, de enero a agosto de 2027;
// - Trambesòs: se acaba el 15-1, cinco días antes que el Trambaix;
// - Aerobús, N5, B82 y el funicular de Vallvidrera: se cortan el 31-12, el límite del fichero de ese año;
// - AMB: el 1 y el 6 de enero como laborables corrientes (casi el doble de buses de los que salen un festivo).
//
// Aquí se hace dos cosas con los ficheros de línea ya generados:
// 1. `learn`: guarda en el «banco» el último horario oficial bueno de cada línea para cada tipo de día (lunes…
//    domingo y festivo). Sobrevive de una generación a otra.
// 2. `repair`: encuentra los días con hueco y los rellena con el mismo tipo de día del propio fichero o, si no queda
//    ninguno, con el del banco. Un día con horario oficial solo se cambia si es un festivo de toda Catalunya que el
//    fichero trae como laborable.
// Los días rellenados quedan marcados (`cal.est`) y la app avisa de que el horario es estimado.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

const DAY = 86400000;
export const dayNum = (ymd) => Math.round(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)) / DAY);
export const numYmd = (n) => new Date(n * DAY).toISOString().slice(0, 10).replace(/-/g, '');

/** un día con menos de esta parte de los viajes normales de su tipo es un hueco del fichero, no poco servicio */
const HOLE = 0.4;
/** un festivo con más de estas veces los viajes de un domingo es un festivo que al fichero se le ha olvidado */
const BUSY = 1.5;
/** una línea que desaparece del fichero mientras las demás siguen: se mantiene estimada como mucho estos días */
const CUT_DAYS = 45;
/** un horario del banco más viejo que esto ya no se usa */
const BANK_DAYS = 200;

/** domingo de Pascua (número de día) */
function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = b >> 2, e = b % 4;
  const g = Math.floor((8 * b + 13) / 25), h = (19 * a + b - d - g + 15) % 30;
  const i = c >> 2, k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 19 * l) / 433);
  const mo = Math.floor((h + l - 7 * m + 90) / 25), da = (h + l - 7 * m + 33 * mo + 19) % 32;
  return dayNum(`${y}${String(mo).padStart(2, '0')}${String(da).padStart(2, '0')}`);
}
const FIXED = new Set(['0101', '0106', '0501', '0624', '0815', '0911', '0924', '1012', '1101', '1206', '1208', '1225', '1226']);
/** festivo en Barcelona (los que cambian el servicio de transporte) */
export function isHoliday(n) {
  const s = numYmd(n);
  if (FIXED.has(s.slice(4))) return true;
  const e = easter(+s.slice(0, 4));
  return n === e - 2 || n === e + 1 || n === e + 50; // Viernes Santo, Lunes de Pascua y Lunes de Pascua Granada
}
/** festivo en toda Catalunya (sin los locales de Barcelona: la Mercè y la Pascua Granada) */
export const isHolidayAll = (n) => isHoliday(n) && !numYmd(n).endsWith('0924') && n !== easter(+numYmd(n).slice(0, 4)) + 50;
/** tipo de día: '0' domingo … '6' sábado, 'F' festivo */
export const dayClass = (n) => (isHoliday(n) ? 'F' : String((((n + 4) % 7) + 7) % 7));
/** vísperas con servicio especial: no sirven de modelo para otro día */
const isEve = (n) => /(1224|1231|0105)$/.test(numYmd(n));

/** si de un tipo de día no se sabe nada, los que más se le parecen (sábado → festivo: mejor de menos que de más) */
const LIKE = {
  0: ['F'], F: ['0'], 6: ['F', '0'],
  1: ['2', '3', '4', '5'], 2: ['3', '4', '1', '5'], 3: ['2', '4', '1', '5'], 4: ['3', '2', '1', '5'], 5: ['4', '3', '2', '1'],
};
const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : 0);

// ---------- horario de un día ----------

const decode = (enc) => {
  let acc = 0, seen = false;
  return enc.map((d) => (d === null ? null : ((acc = seen ? acc + d : d), (seen = true), acc)));
};
const encode = (prof) => {
  let prev = null;
  return prof.map((x) => {
    if (x === null) return null;
    const d = prev === null ? x : x - prev;
    prev = x;
    return d;
  });
};
const lineLen = (j) => Math.max(0, ...j.cal.svc.map((m) => m.length));

/** viajes de la línea cada día de la ventana (solo los oficiales) */
export function countDays(j) {
  const n = new Array(lineLen(j)).fill(0);
  const per = j.cal.svc.map(() => 0);
  for (const p of j.patterns) for (const g of p.t ?? []) per[g[0]] += g.length - 1;
  j.cal.svc.forEach((m, si) => {
    for (let i = 0; i < m.length; i++) if (m[i] === '1' && j.cal.est?.[i] !== '1') n[i] += per[si];
  });
  return n;
}

/** el horario de la línea el día `i`, suelto: por recorrido, sus viajes [salida, perfil, espera, avisos, id] */
function takeDay(j, i) {
  const out = [];
  for (const p of j.patterns) {
    const profs = p.q?.length ? p.q.map(decode) : [p.o];
    const trips = [];
    (p.t ?? []).forEach((g, gi) => {
      if (j.cal.svc[g[0]]?.[i] !== '1') return;
      let m = 0;
      for (let k = 0; k < g.length - 1; k++) {
        m += g[k + 1];
        const q = p.tq?.[gi]?.[k] ?? 0;
        trips.push([m, profs[q], p.qw?.[q] || 0, p.qf?.[q] || 0, p.ti?.[gi]?.[k] ?? '']);
      }
    });
    if (trips.length) out.push({ d: p.d, h: p.h, s: p.s, p: p.p, o: p.o, trips: trips.sort((a, b) => a[0] - b[0]) });
  }
  return out;
}

/** añade a la línea un servicio nuevo (con esos días activos) hecho con los viajes de `day` */
function addService(j, day, mask, hasStop) {
  const si = j.cal.svc.length;
  let added = 0;
  const newStops = new Set();
  for (let src of day) {
    let target = j.patterns.find((p) => p.d === src.d && p.s.length === src.s.length && p.s.every((c, k) => c === src.s[k]));
    if (!target) {
      // recorrido que ya no está en la red: se añade, sin las paradas que han desaparecido
      const keep = src.s.map((c, k) => (hasStop(c) ? k : -1)).filter((k) => k >= 0);
      if (keep.length < 2) continue;
      if (keep.length < src.s.length) {
        const cut = (a) => (Array.isArray(a) ? keep.map((k) => a[k]) : a);
        src = { ...src, s: cut(src.s), o: cut(src.o), trips: src.trips.map(([m, pr, w, f, id]) => [m, cut(pr), cut(w), cut(f), id]) };
      }
      target = { d: src.d, h: src.h, m: 0, n: 0, s: src.s, p: src.p, o: src.o, t: [] };
      j.patterns.push(target);
      for (const c of src.s) newStops.add(c);
    }
    // perfiles del recorrido: los suyos y, detrás, los que falten
    const key = (pr, w, f) => `${pr.join()}|${w ? w.join() : 0}|${f ? f.join() : 0}`;
    const n0 = target.q?.length ?? (target.t?.length ? 1 : 0);
    const profs = Array.from({ length: n0 }, (_, q) => [target.q ? decode(target.q[q]) : target.o, target.qw?.[q] || 0, target.qf?.[q] || 0]);
    const idx = new Map(profs.map((x, q) => [key(...x), q]));
    const g = [si], tq = [], ti = [];
    let prev = 0;
    for (const [m, pr, w, f, id] of src.trips) {
      if (pr.filter((x) => x !== null).length < 2) continue;
      const k = key(pr, w, f);
      if (!idx.has(k)) {
        idx.set(k, profs.length);
        profs.push([pr, w, f]);
      }
      g.push(m - prev);
      prev = m;
      tq.push(idx.get(k));
      ti.push(id);
    }
    if (g.length < 2) continue;
    const hadIds = !!target.ti;
    target.t = [...(target.t ?? []), g];
    if (profs.length > 1 || profs[0][0].join() !== target.o.join()) {
      const before = target.t.slice(0, -1).map((x, gi) => target.tq?.[gi] ?? new Array(x.length - 1).fill(0));
      target.q = profs.map(([pr]) => encode(pr));
      if (profs.length > 1) target.tq = [...before, tq];
    }
    if (profs.some(([, w]) => w)) target.qw = profs.map(([, w]) => w || 0);
    if (profs.some(([, , f]) => f)) target.qf = profs.map(([, , f]) => f || 0);
    if (hadIds || ti.some(Boolean)) target.ti = [...(target.ti ?? target.t.slice(0, -1).map((x) => new Array(x.length - 1).fill(''))), ti];
    added += g.length - 1;
  }
  if (added) j.cal.svc.push(mask);
  return { added, newStops };
}

// ---------- banco ----------

export const emptyBank = () => ({ v: 1, groups: {}, lines: {}, retired: {} });

/** guarda un día suelto en la entrada del banco de la línea; los días iguales se guardan una vez */
function storeDay(entry, day) {
  const sched = day.map((src) => {
    const key = `${src.d}|${src.s.join()}`;
    let pi = entry.pats.findIndex((p) => `${p.d}|${p.s.join()}` === key);
    if (pi < 0) pi = entry.pats.push({ d: src.d, h: src.h, s: src.s, p: src.p, o: src.o, q: [] }) - 1;
    const pat = entry.pats[pi];
    const known = new Map(pat.q.map((x, k) => [JSON.stringify(x), k]));
    let prev = 0;
    const t = [], tq = [], ti = [];
    for (const [m, pr, w, f, id] of src.trips) {
      const x = [encode(pr), w || 0, f || 0], k = JSON.stringify(x);
      if (!known.has(k)) known.set(k, pat.q.push(x) - 1);
      t.push(m - prev);
      prev = m;
      tq.push(known.get(k));
      ti.push(id);
    }
    return [pi, t, tq, ti.some(Boolean) ? ti : 0];
  });
  const js = JSON.stringify(sched);
  const at = entry.scheds.findIndex((x) => JSON.stringify(x) === js);
  return at >= 0 ? at : entry.scheds.push(sched) - 1;
}

/** saca un día del banco, en el mismo formato que `takeDay` */
function loadDay(entry, k) {
  return (entry.scheds[k] ?? []).map(([pi, t, tq, ti]) => {
    const p = entry.pats[pi];
    let m = 0;
    return { d: p.d, h: p.h, s: p.s, p: p.p, o: p.o, trips: t.map((x, i) => { m += x; const [q, w, f] = p.q[tq[i]]; return [m, decode(q), w, f, ti ? ti[i] : '']; }) };
  });
}

/** quita los horarios y recorridos que ya no usa ningún tipo de día */
function compact(e) {
  const days = Object.entries(e.cls).filter(([, c]) => c.k >= 0).map(([c, x]) => [c, x, loadDay(e, x.k)]);
  e.pats = [];
  e.scheds = [];
  for (const [, x, day] of days) x.k = storeDay(e, day);
}

export function loadBank(...files) {
  const bank = emptyBank();
  for (const f of files) {
    if (!f || !existsSync(f)) continue;
    try {
      const b = JSON.parse(strFromU8(unzipSync(new Uint8Array(readFileSync(f)))['banco.json']));
      if (b.v !== 1) continue;
      for (const [g, cls] of Object.entries(b.groups)) for (const [c, x] of Object.entries(cls)) if (!(bank.groups[g]?.[c]?.at >= x.at)) (bank.groups[g] ??= {})[c] = x;
      Object.assign(bank.retired, b.retired);
      for (const [id, e] of Object.entries(b.lines)) {
        const cur = bank.lines[id];
        if (!cur) {
          bank.lines[id] = e;
          continue;
        }
        cur.last = cur.last > e.last ? cur.last : e.last;
        for (const [c, x] of Object.entries(e.cls)) if (!(cur.cls[c]?.at >= x.at)) cur.cls[c] = { ...x, k: x.k < 0 ? -1 : storeDay(cur, loadDay(e, x.k)) };
        compact(cur);
      }
    } catch (err) {
      console.warn(`   ⚠️ Banco de horarios ${f} ilegible (${err.message}): se sigue sin él`);
    }
  }
  return bank;
}

export function saveBank(bank, file) {
  writeFileSync(file, zipSync({ 'banco.json': strToU8(JSON.stringify(bank)) }, { level: 9 }));
}

/**
 * Líneas del banco con horario vigente el día `today` (aaaammdd) que ya no vienen en los ficheros (`have`: las que sí), por
 * operador. `tooMany`: más de una y más del 5 %. Las que sustituyen a un tren cortado no cuentan (van y vienen).
 */
export function goneLines(bank, have, today) {
  const by = new Map();
  for (const [id, e] of Object.entries(bank.lines)) {
    if (!(e.last >= today) || bank.retired[id]) continue;
    const group = id.slice(0, id.indexOf(':') + 1);
    const g = by.get(group) ?? by.set(group, { group, known: 0, gone: [] }).get(group);
    g.known++;
    if (!have.has(id)) g.gone.push(id);
  }
  return [...by.values()].filter((g) => g.gone.length).map((g) => ({ ...g, tooMany: g.gone.length > Math.max(1, Math.round(g.known * 0.05)) }));
}

/** esas líneas ya no existen: se dejan de echar en falta (si vuelven, se aprenden otra vez) */
export function retire(bank, ids, day) {
  for (const id of ids) bank.retired[id] = day;
}

// ---------- análisis de la ventana ----------

/**
 * Qué días tienen hueco. `items`: [{ id, group, json }].
 * Devuelve por grupo sus viajes por día y los días con hueco, y por línea sus viajes y su último día oficial.
 */
export function analyse(items, bank) {
  const groups = new Map(), lines = new Map();
  for (const it of items) {
    const n = countDays(it.json);
    const base = dayNum(it.json.cal.base);
    lines.set(it.id, { n, base, group: it.group, last: n.findLastIndex((x) => x > 0) });
    let g = groups.get(it.group);
    if (!g) groups.set(it.group, (g = { base, n: [] }));
    n.forEach((x, i) => (g.n[i] = (g.n[i] ?? 0) + x));
  }
  for (const [name, g] of groups) {
    // lo normal de cada tipo de día: en este fichero y, si no tiene ninguno, en el banco
    const sunday = median(g.n.filter((x, i) => x > 0 && dayClass(g.base + i) === '0')) || (bank.groups[name]?.['0']?.n ?? 0);
    g.wrong = g.n.map((x, i) => sunday > 0 && x > BUSY * sunday && isHolidayAll(g.base + i));
    const typical = {};
    g.n.forEach((x, i) => { if (x > 0 && !g.wrong[i] && !isEve(g.base + i)) (typical[dayClass(g.base + i)] ??= []).push(x); });
    const known = bank.groups[name] ?? {};
    const top = Math.max(0, ...Object.values(typical).map(median), ...Object.values(known).map((x) => x.n));
    // una mediana ridícula (el fichero tiene casi vacíos todos los viernes) no es lo normal: cuenta la del banco
    const norm = (c) => {
      const own = median(typical[c] ?? []), old = known[c]?.n ?? 0;
      return own && (!old || own >= HOLE * old) && own >= 0.1 * top ? own : old;
    };
    const expected = (c) => norm(c) || LIKE[c].map(norm).find(Boolean) || 0;
    g.expected = g.n.map((_, i) => expected(dayClass(g.base + i)));
    g.hole = g.n.map((x, i) => x < HOLE * g.expected[i]);
    g.last = g.n.findLastIndex((x, i) => x > 0 && !g.hole[i]);
  }
  return { groups, lines };
}

/** guarda en el banco lo que este fichero trae bien */
export function learn(items, bank, an = analyse(items, bank)) {
  for (const [name, g] of an.groups) {
    const cls = (bank.groups[name] ??= {});
    const seen = new Set();
    g.n.forEach((x, i) => {
      const d = g.base + i, c = dayClass(d);
      if (seen.has(c) || !x || g.hole[i] || g.wrong[i] || isEve(d)) return;
      seen.add(c);
      cls[c] = { n: x, at: numYmd(d) };
    });
  }
  for (const { id, json } of items) {
    const L = an.lines.get(id), g = an.groups.get(L.group);
    if (L.last < 0) continue; // sin ningún viaje oficial: se queda lo que hubiera
    const e = (bank.lines[id] ??= { last: '', pats: [], scheds: [], cls: {} });
    e.last = numYmd(L.base + L.last);
    delete bank.retired[id];
    const byCls = {};
    for (let i = 0; i <= L.last; i++) {
      const d = L.base + i;
      if (!g.hole[i] && !g.wrong[i] && !isEve(d)) (byCls[dayClass(d)] ??= []).push(i);
    }
    for (const [c, days] of Object.entries(byCls)) {
      const run = days.filter((i) => L.n[i] > 0);
      const i = run[0] ?? days[0];
      e.cls[c] = { at: numYmd(L.base + i), n: run.length, k: run.length ? storeDay(e, takeDay(json, i)) : -1 };
    }
    compact(e);
  }
  return bank;
}

// ---------- reparación ----------

/**
 * Rellena los huecos en los propios ficheros de línea (modifica `json`). `hasStop(código)`: ¿existe la parada?
 * `onStops(id, códigos)`: paradas de un recorrido recuperado que la línea puede no tener apuntadas.
 * `replaced(id, día)`: ese día la sustituyen buses (vía cortada): no se alarga con su horario de antes.
 */
export function repair(items, bank, { hasStop = () => true, onStops = () => {}, replaced = () => false, an = analyse(items, bank) } = {}) {
  const report = { days: new Map(), holidays: new Map(), cut: new Map(), unfilled: new Map(), lines: 0 };
  const note = (map, k, v) => (map.has(k) || map.set(k, new Set()), map.get(k).add(v));
  for (const { id, json } of items) {
    const L = an.lines.get(id), g = an.groups.get(L.group), e = bank.lines[id];
    const lastDay = Math.max(L.last < 0 ? -Infinity : L.base + L.last, e?.last ? dayNum(e.last) : -Infinity);
    if (lastDay === -Infinity) continue; // nunca se le ha visto un horario
    // ¿la línea se corta mientras las demás de su red siguen?
    const cut = lastDay < L.base + g.last - 6;
    const daysRun = L.n.filter(Boolean).length;
    const own = {}; // tipo de día → días de este fichero en que se sabe qué hace la línea
    for (let i = 0; i < L.n.length; i++) {
      const d = L.base + i;
      if (d <= lastDay && !g.hole[i] && !g.wrong[i] && !isEve(d)) (own[dayClass(d)] ??= []).push(i);
    }
    /** de dónde sacar un día de tipo `c`: día de este fichero, horario del banco, 'none' (ese día no circula) o null */
    const donor = (c, i) => {
      const days = own[c] ?? [];
      const run = days.filter((k) => L.n[k] > 0);
      if (run.length) {
        const prev = run.filter((k) => k < i);
        return { own: prev.length ? prev.at(-1) : run[0], n: run.length };
      }
      const b = e?.cls[c];
      const fresh = b && L.base + i - dayNum(b.at) <= BANK_DAYS;
      if (fresh && b.k >= 0) return { bank: b.k, n: b.n };
      return days.length || fresh ? 'none' : null;
    };
    const len = L.n.length;
    const est = new Array(len).fill('0');
    const masks = json.cal.svc.map((m) => [...m.padEnd(len, '0')]);
    const official = masks.map((m) => [...m]);
    const fromBank = new Map();
    for (let i = 0; i < len; i++) {
      const d = L.base + i, c = dayClass(d);
      const wrong = g.wrong[i] && L.n[i] > 0;
      if (L.n[i] > 0 && !wrong) continue; // con horario oficial no se toca
      const inHole = g.hole[i];
      if (!inHole && !wrong && !(cut && d > lastDay)) continue;
      if (cut && d > lastDay + CUT_DAYS) continue;
      if (cut && !wrong && replaced(id, d)) continue;
      let from = donor(c, i);
      for (const alt of LIKE[c]) if (from === null) from = donor(alt, i);
      if (wrong && from) {
        // festivo que el fichero trae como laborable: fuera los viajes de laborable (y los de festivo, si los tiene)
        for (const m of masks) m[i] = '0';
        est[i] = '1';
        note(report.holidays, L.group, numYmd(d));
        if (from === 'none') continue;
        if (from.own !== undefined) official.forEach((m, si) => m[from.own] === '1' && (masks[si][i] = '1'));
        else fromBank.set(from.bank, [...(fromBank.get(from.bank) ?? []), i]);
        continue;
      }
      if (!from || from === 'none') {
        if (inHole && from === null) note(report.unfilled, L.group, numYmd(d));
        continue;
      }
      // una línea que se corta solo se mantiene si era regular (no un lanzadera de dos días de fiestas)
      if (cut && !inHole && daysRun < 8 && !(from.n >= 2 && c !== 'F')) continue;
      if (cut && !inHole) note(report.cut, id, numYmd(d));
      else note(report.days, L.group, numYmd(d));
      est[i] = '1';
      if (from.own !== undefined) official.forEach((m, si) => m[from.own] === '1' && (masks[si][i] = '1'));
      else fromBank.set(from.bank, [...(fromBank.get(from.bank) ?? []), i]);
    }
    if (!est.includes('1')) continue;
    json.cal.svc = masks.map((m) => m.join(''));
    for (const [k, days] of fromBank) {
      const mask = Array.from({ length: len }, (_, i) => (days.includes(i) ? '1' : '0')).join('');
      const { added, newStops } = addService(json, loadDay(e, k), mask, hasStop);
      if (!added) for (const i of days) est[i] = '0';
      if (newStops.size) onStops(id, newStops);
    }
    if (est.includes('1')) {
      json.cal.est = est.join('');
      report.lines++;
    }
  }
  return report;
}

/** días seguidos en forma corta: 20270102, 20270109… → «02/01, 09/01» (o «16/01-20/02» si son seguidos) */
export function showDays(set) {
  const a = [...set].sort().map(dayNum), out = [];
  const f = (n) => numYmd(n).replace(/^\d{4}(\d\d)(\d\d)$/, '$2/$1');
  for (let i = 0; i < a.length; ) {
    let j = i;
    while (a[j + 1] === a[j] + 1) j++;
    out.push(j > i + 1 ? `${f(a[i])}-${f(a[j])}` : a.slice(i, j + 1).map(f).join(', '));
    i = j + 1;
  }
  return out.join(', ');
}

// ---------- uso a mano: node scripts/calendario.mjs --sembrar=<carpeta data> --banco=<fichero.zip> ----------

if (process.argv[1]?.endsWith('calendario.mjs')) {
  const opt = (n) => process.argv.find((x) => x.startsWith(`--${n}=`))?.slice(n.length + 3);
  const dir = opt('sembrar'), file = opt('banco');
  if (!dir || !file) {
    console.error('Uso: node scripts/calendario.mjs --sembrar=<carpeta data> --banco=<fichero.zip>');
    process.exit(1);
  }
  const bank = loadBank(file);
  learn(readItems(dir), bank);
  saveBank(bank, file);
  console.log(`Banco: ${Object.keys(bank.lines).length} líneas en ${file}`);
}

/** los ficheros de línea de una red ya generada, con su grupo (prefijo del identificador) */
export function readItems(dir) {
  const net = JSON.parse(readFileSync(join(dir, 'network.json'), 'utf8'));
  const items = [];
  for (const [id] of net.lines) {
    const p = join(dir, 'lines', `${id.replace(':', '_').replace(/[^\w.-]/g, '_')}.json`);
    if (!existsSync(p)) continue;
    const json = JSON.parse(readFileSync(p, 'utf8'));
    if (json.cal?.svc?.length) items.push({ id, group: id.slice(0, id.indexOf(':') + 1), json });
  }
  return items;
}
