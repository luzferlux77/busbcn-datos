// Copia generada por npm run release a partir de src/time.ts: no editar aquí
// La hora de Barcelona, aunque el móvil esté en otra zona horaria (p. ej. el de un turista que no la ha cambiado).
// Los servicios de Rodalies, Renfe y TRAM dan horas sin zona («2026-11-20T19:49:38»): son de Barcelona, no del móvil.

const FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Madrid',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function madridFields(ms        )                         {
  const o                         = {};
  for (const p of FMT.formatToParts(new Date(ms))) if (p.type !== 'literal') o[p.type] = +p.value;
  if (o.hour === 24) o.hour = 0; // algunos motores escriben 24:00 a medianoche
  return o;
}

/** diferencia (ms) entre la hora de Barcelona y la UTC en ese instante (+1 h en invierno, +2 h en verano) */
function madridOffset(ms        )         {
  const f = madridFields(ms);
  return Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second) - Math.floor(ms / 1000) * 1000;
}

/** «AAAAMMDD» de Barcelona */
export function madridDateStr(ms = Date.now())         {
  const f = madridFields(ms);
  return `${f.year}${String(f.month).padStart(2, '0')}${String(f.day).padStart(2, '0')}`;
}

/**
 * Hora de un directo (segundos) → ms: la primera de `secs` que sea posible, a menos de dos días de ahora; 0 si ninguna.
 * El TRAM manda el número máximo (9·10¹⁸) cuando no sabe la hora de la última parada: no es ni una fecha.
 */
export function feedMs(...secs           )         {
  const now = Date.now();
  for (const s of secs) {
    const t = Number(s ?? 0) * 1000;
    if (t > 0 && Math.abs(t - now) < 2 * 86400000) return t;
  }
  return 0;
}

/** hora sin zona de un servicio de Barcelona → instante (si trae zona, se respeta) */
export function parseMadridLocal(s                )         {
  if (!s) return NaN;
  const t0 = s.trim();
  if (/(?:[zZ]|[+-]\d\d:?\d\d)$/.test(t0)) return Date.parse(t0);
  const m = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?/.exec(t0);
  if (!m) return Date.parse(t0);
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  const t = wall - madridOffset(wall);
  return wall - madridOffset(t); // segunda pasada: exacto también junto al cambio de hora
}

// ---------- horario: días y horas de reloj de Barcelona (rápido: se llama miles de veces) ----------
// Antes los horarios se calculaban con la zona horaria del móvil: con el móvil en otra zona (un turista que no la
// cambia), las salidas, los trenes «según horario» y el planificador salían desplazados varias horas.

/** diferencia con UTC por cuartos de hora (el cambio de hora cae siempre en una hora en punto) */
const offCache = new Map                ();
function off(ms        )         {
  const k = Math.floor(ms / 900000);
  let o = offCache.get(k);
  if (o === undefined) {
    o = madridOffset(k * 900000);
    if (offCache.size > 4000) offCache.clear();
    offCache.set(k, o);
  }
  return o;
}

                            
            
                       
             
            
 

/** fecha, día de la semana (0 = domingo) y minutos de reloj de Barcelona de un instante */
export function madridParts(ms = Date.now())                                           {
  const w = new Date(ms + off(ms));
  return { y: w.getUTCFullYear(), m0: w.getUTCMonth(), d: w.getUTCDate(), dow: w.getUTCDay(), min: w.getUTCHours() * 60 + w.getUTCMinutes() + w.getUTCSeconds() / 60 + w.getUTCMilliseconds() / 60000 };
}

/** el día de Barcelona de hoy (o `dayShift` días antes / después) */
export function madridDay(dayShift = 0, base = Date.now())            {
  const p = madridParts(base);
  const u = new Date(Date.UTC(p.y, p.m0, p.d + dayShift));
  return { y: u.getUTCFullYear(), m0: u.getUTCMonth(), d: u.getUTCDate() };
}

/** número de día (para restar fechas de calendario sin líos de horas) */
export const dayNumber = (day           ) => Math.round(Date.UTC(day.y, day.m0, day.d) / 86400000);
/** número de día → fecha */
export function dayFromNumber(n        )            {
  const u = new Date(n * 86400000);
  return { y: u.getUTCFullYear(), m0: u.getUTCMonth(), d: u.getUTCDate() };
}
/** «AAAAMMDD» → número de día */
export const ymdNumber = (s        ) => Math.round(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)) / 86400000);

/** hora de reloj de Barcelona de ese día (minutos desde su medianoche; pueden pasar de 24:00) → instante */
export function madridWall(day           , minutes        )         {
  const wall = Date.UTC(day.y, day.m0, day.d) + minutes * 60000;
  const t = wall - off(wall);
  return wall - off(t); // segunda pasada: exacto también junto al cambio de hora
}

/** minutos de reloj de Barcelona de un instante, contando desde la medianoche de hoy (mañana a las 0:30 = 1470) */
export function madridMinutesFrom(t        , base = Date.now())         {
  const a = madridParts(t), b = madridParts(base);
  return (dayNumber(a) - dayNumber(b)) * 1440 + a.min;
}

/** «09:05» de Barcelona */
export function madridHM(t        )         {
  const m = Math.floor(madridParts(t).min);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
