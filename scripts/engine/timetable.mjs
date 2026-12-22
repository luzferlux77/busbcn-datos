// Copia generada por npm run release a partir de src/timetable.ts: no editar aquí
// Motor de horarios: los viajes programados de un recorrido en un día de servicio, con su hora en cada parada.
// Es la única pieza que interpreta los horarios de los ficheros de línea. La usan las salidas de las paradas
// (schedule.ts), los vehículos según horario (fleet.ts) y el planificador (planner/engine.ts); antes cada una lo
// hacía por su cuenta.
//
// Formato de cada recorrido (lo escribe scripts/build-data.mjs):
// - `s`: paradas, en orden.
// - `o`: minutos desde la salida hasta cada parada de un viaje tipo. Se usa para dibujar y para estimar la posición.
// - `t`: salidas por servicio: `[servicio, salida1, +diferencia, +diferencia…]`, en minutos desde la medianoche del
//   día de servicio (pueden pasar de 1440: viajes de madrugada que pertenecen al día anterior).
// - `q` (opcional): perfiles de tiempos de verdad, uno por cada forma distinta de recorrer las paradas. Antes todos
//   los viajes usaban `o`, y en hora punta un bus podía llegar 10-40 minutos más tarde de lo que se enseñaba.
//   Cada perfil va en diferencias de minutos entre paradas atendidas. Las paradas por las que no pasa ese viaje
//   (variantes cortas, trenes que no paran) llevan `null`.
// - `tq` (opcional): perfil de cada viaje, en paralelo a `t` (sin el servicio). Sin `tq`, todos usan el perfil 0.
// - `qw` (opcional): para cada perfil, minutos que espera en cada parada (llega antes de salir: los trenes en
//   algunas estaciones), o 0 si no espera en ninguna. La hora de llegada es la de salida menos la espera.
// - `qf` (opcional): para cada perfil, en qué paradas no se puede subir (1) o bajar (2), o 0 si en todas se puede.
// - `ti` (opcional): identificador de cada viaje, en paralelo a `t` (FGC: viaje; Rodalies: número de tren).
// - `cal`: `base` (AAAAMMDD, primer día de la ventana) y `svc`: para cada servicio, sus días activos en 0/1.

import { dayNumber, madridParts, ymdNumber } from './time.mjs';

                            
              
               
                 
                          
                  
                        
                        
                  
 

                        
               
                
     
                                                                                                           
                                                                                                        
     
               
     
                                                                                                                      
                                                                        
     
               
 

                          
                                                                   
             
            
                                                                   
                
                                                                                 
                                   
                                                                              
                           
                                                        
                            
                                           
              
 

const decoded = new WeakMap                                ();

/** perfiles de un recorrido, en minutos desde la salida (decodificados una sola vez) */
export function profiles(p           )                      {
  let out = decoded.get(p);
  if (out) return out;
  if (p.q?.length) {
    out = p.q.map((enc) => {
      let acc = 0;
      let seen = false;
      return enc.map((d) => {
        if (d === null) return null;
        acc = seen ? acc + d : d;
        seen = true;
        return acc;
      });
    });
  } else out = p.o ? [p.o] : [];
  decoded.set(p, out);
  return out;
}

/** ¿circula el servicio `si` el día `day` (número de día)? */
export function serviceRuns(cal       , si        , day        )          {
  // pasado el último día con horario oficial (el operador aún no ha publicado el nuevo, o la app lleva mucho sin
  // poner al día la red): el mismo día de la semana de la última semana publicada, mejor que dejar la parada vacía
  if (cal.end !== undefined && day > cal.end) day -= 7 * Math.ceil((day - cal.end) / 7);
  const mask = cal.svc[si];
  const i = day - ymdNumber(cal.base);
  return !!mask && i >= 0 && i < mask.length && mask[i] === '1';
}

// El mismo calendario se consulta para muchas paradas y vehículos. Compartir sus viajes sin
// retener otros calendarios ni acumular días si la app se queda abierta.
const days = new WeakMap                                                         ();

/** viajes del recorrido que pertenecen al día de servicio `day` (número de día) */
export function tripsOn(p           , cal                   , day        )            {
  const out            = [];
  if (!cal || !p.t) return out;
  let entry = days.get(p);
  if (entry?.cal !== cal) {
    entry = { cal, runs: new Map() };
    days.set(p, entry);
  }
  const cached = entry.runs.get(day);
  if (cached) return cached;
  const profs = profiles(p);
  if (!profs.length || profs[0].length !== p.s.length) return out;
  p.t.forEach((g, gi) => {
    if (!serviceRuns(cal, g[0], day)) return;
    let m = 0;
    for (let k = 0; k < g.length - 1; k++) {
      m += g[k + 1];
      // un perfil de tiempos que no cuadra con las paradas (fichero dañado) no se usa: el principal
      const q = p.tq?.[gi]?.[k] ?? 0;
      const pi = profs[q]?.length === p.s.length ? q : 0;
      const id = p.ti?.[gi]?.[k];
      const wait = p.qw?.[pi] || undefined, flags = p.qf?.[pi] || undefined;
      out.push({ gi, k, start: m, prof: profs[pi], ...(wait ? { wait } : {}), ...(flags ? { flags } : {}), ...(id ? { id } : {}) });
    }
  });
  if (entry.runs.size >= 4) entry.runs.delete(entry.runs.keys().next().value );
  entry.runs.set(day, out);
  return out;
}

/** minutos que tarda el viaje entero (de su primera a su última parada atendida) */
export function tripSpan(prof                            )                   {
  let a = Infinity, b = -Infinity;
  for (const x of prof) if (x !== null) [a, b] = [Math.min(a, x), Math.max(b, x)];
  return a === Infinity ? [0, 0] : [a, b];
}

/** salida de la parada `idx` (minutos desde la medianoche del día de servicio), o null si no para */
export function depAt(run         , idx        )                {
  const x = run.prof[idx];
  return x === null || x === undefined ? null : run.start + x;
}

/** llegada a la parada `idx` (antes que la salida si el vehículo espera allí), o null si no para */
export function arrAt(run         , idx        )                {
  const d = depAt(run, idx);
  return d === null ? null : d - (run.wait?.[idx] ?? 0);
}

/** ¿se puede subir en la parada `idx` de este viaje? (para, se permite subir y no es la última a la que llega) */
export function boardsAt(run         , idx        )          {
  const prof = run.prof;
  if (prof[idx] === null || prof[idx] === undefined || (run.flags?.[idx] ?? 0) & 1) return false;
  for (let j = idx + 1; j < prof.length; j++) if (prof[j] !== null) return true;
  return false;
}

/** ¿se puede bajar en la parada `idx`? (para, se permite bajar y no es la primera) */
export function alightsAt(run         , idx        )          {
  const prof = run.prof;
  if (prof[idx] === null || prof[idx] === undefined || (run.flags?.[idx] ?? 0) & 2) return false;
  for (let j = idx - 1; j >= 0; j--) if (prof[j] !== null) return true;
  return false;
}

// ---------- tiempos del viaje concreto ----------
// Las horas en directo (o la posición por GPS) dicen cuándo pasa un vehículo por una parada; para las siguientes
// hacen falta los tiempos entre paradas. Antes salían del viaje tipo (`o`): a las 8 de la mañana un bus tarda
// bastante más que a las 11 de la noche, y los trenes no esperan lo mismo en cada estación. Ahora salen del viaje
// programado que pasa por esa parada a esa hora: sus tiempos de verdad.

/** calendario de cada recorrido (lo registra net.ts al cargar la línea) */
export const patternCals = new WeakMap               ();

/**
 * llegada a cada parada (minutos desde la salida) de un viaje, con las paradas en las que no para rellenadas
 * entre las vecinas con la forma de `shape` (el viaje tipo) y siempre en orden creciente
 */
export function filledArrivals(run         , shape                    )           {
  const n = run.prof.length;
  const a                    = run.prof.map((x, i) => (x === null || x === undefined ? null : x - (run.wait?.[i] ?? 0)));
  const ok = shape && shape.length === n;
  const out = new Array        (n);
  const served = a.flatMap((x, i) => (x === null ? [] : [i]));
  if (!served.length) return shape ? [...shape] : out.fill(0);
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] !== null) {
      out[i] = a[i] ;
      if (served[k] === i) k++;
      continue;
    }
    const lo = k > 0 ? served[k - 1] : -1, hi = k < served.length ? served[k] : -1;
    if (lo >= 0 && hi >= 0) {
      const span = ok ? shape [hi] - shape [lo] : hi - lo;
      const f = span > 0 ? ((ok ? shape [i] - shape [lo] : i - lo) / span) : 0;
      out[i] = a[lo]  + f * (a[hi]  - a[lo] );
    } else if (lo >= 0) out[i] = a[lo]  + (ok ? shape [i] - shape [lo] : (i - lo) * 2);
    else out[i] = a[hi]  - (ok ? shape [hi] - shape [i] : (hi - i) * 2);
  }
  for (let i = 1; i < n; i++) if (out[i] < out[i - 1]) out[i] = out[i - 1];
  return out;
}

// Índice ordenado de paso. No basta con ordenar las salidas de cabecera: hay adelantamientos,
// servicios parciales y paradas que solo atienden algunos viajes. Se construye bajo demanda.
                                                         
const visits = new WeakMap                                ();

export function visitsAt(p           , cal       , day        , idx        )         {
  const all = tripsOn(p, cal, day);
  let stops = visits.get(all);
  if (!stops) visits.set(all, (stops = new Map()));
  const cached = stops.get(idx);
  if (cached) return cached;
  const runs = all.filter((r) => r.prof[idx] != null);
  const time = (r         ) => r.start + r.prof[idx] ;
  runs.sort((a, b) => time(a) - time(b));
  const result = { runs, times: Float64Array.from(runs, time) };
  if (stops.size >= 8) stops.delete(stops.keys().next().value );
  stops.set(idx, result);
  return result;
}

/** Primer paso estrictamente posterior al minuto indicado. */
function upperBound(times              , min        ) {
  let lo = 0, hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] <= min) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Viaje más cercano, contando el servicio anterior y el siguiente alrededor de medianoche. */
export function nearestRun(p           , cal                   , day        , idx        , min        , maxDiff = Infinity)                 {
  if (!cal || !p.t || idx < 0 || idx >= p.s.length || !Number.isFinite(min)) return null;
  let best                 = null, bd = maxDiff, bestDay = -Infinity;
  for (const sh of [-1, 0, 1]) {
    const { runs, times } = visitsAt(p, cal, day + sh, idx);
    if (!times.length) continue;
    const target = min - sh * 1440;
    const pos = upperBound(times, target);
    for (let i = Math.max(0, pos - 1); i <= pos && i < times.length; i++) {
      const d = Math.abs(times[i] + sh * 1440 - min);
      if (d <= bd) {
        // Con dos salidas simultáneas se mantiene el último viaje publicado, igual que en el barrido completo.
        const run = runs[i === pos && times[i + 1] === times[i] ? upperBound(times, times[i]) - 1 : i];
        if (d === bd && best && sh === bestDay && (run.gi < best.gi || (run.gi === best.gi && run.k < best.k))) continue;
        best = run;
        bestDay = sh;
        bd = d;
      }
    }
  }
  return best;
}

/** como mucho tan lejos (min) de la hora consultada; si no hay ningún viaje, el viaje tipo */
const NEAR_MAX = 120;
// El perfil se almacena por viaje, nunca por franja de tres minutos: dos buses seguidos
// pueden tardar tiempos distintos aunque pasen por la misma parada en el mismo minuto.
const shapes = new WeakMap                            ();

/**
 * llegada a cada parada (minutos desde la salida) del viaje programado que pasa por la parada `idx` más cerca del
 * instante `t` (hora punta, noche, festivo…). Sirve para las diferencias entre paradas; sin horario, el viaje tipo.
 */
export function shapeNear(p           , idx        , t        , cal                    = patternCals.get(p))                                {
  if (!cal || !p.t || !Number.isFinite(t)) return p.o;
  const mp = madridParts(t);
  const run = nearestRun(p, cal, dayNumber(mp), Math.max(0, Math.min(p.s.length - 1, idx)), mp.min, NEAR_MAX);
  if (!run || run.prof.length !== p.s.length) return p.o;
  const cached = shapes.get(run);
  if (cached) return cached;
  const out = filledArrivals(run, p.o);
  shapes.set(run, out);
  return out;
}
