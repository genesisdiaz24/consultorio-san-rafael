/**
 * Utilidades de fechas escritas por el usuario (servidor).
 * Aceptan DD/MM/AAAA (también DD-MM-AAAA) y AAAA-MM-DD, y devuelven AAAA-MM-DD.
 */

// Convierte DD/MM/AAAA o AAAA-MM-DD a AAAA-MM-DD; null si el formato o la fecha no existen (p. ej. 31/02)
function normalizarFecha(str) {
  if (!str || typeof str !== 'string') return null;
  const s = str.trim();
  let y;
  let m;
  let d;

  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    [y, m, d] = s.split('-').map(Number);
  } else {
    const match = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (!match) return null;
    d = parseInt(match[1], 10);
    m = parseInt(match[2], 10);
    y = parseInt(match[3], 10);
  }

  const fecha = new Date(Date.UTC(y, m - 1, d));
  if (fecha.getUTCFullYear() !== y || fecha.getUTCMonth() !== m - 1 || fecha.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// Fecha de hoy (AAAA-MM-DD) en la hora de República Dominicana
function hoyRD() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Santo_Domingo' });
}

/**
 * Valida una fecha de nacimiento: formato válido, no futura y no anterior a 1900.
 * @returns {{ iso: string } | { error: string }}
 */
function validarFechaNacimiento(str) {
  if (!str || !String(str).trim()) return { error: 'La fecha de nacimiento es obligatoria.' };
  const iso = normalizarFecha(String(str));
  if (!iso) return { error: 'La fecha de nacimiento no es válida. Escríbala como DD/MM/AAAA (ej: 15/05/1990).' };
  if (iso < '1900-01-01') return { error: 'La fecha de nacimiento no puede ser anterior a 1900.' };
  if (iso > hoyRD()) return { error: 'La fecha de nacimiento no puede ser una fecha futura.' };
  return { iso };
}

// ---------------------------------------------------------------------------
// Mostrar fechas en hora de República Dominicana
// ---------------------------------------------------------------------------
// El servidor en Cloud Run está en UTC: un instante (p. ej. 8:45 p. m. del 7 dic en RD) formateado
// sin zona horaria sale como 12:45 a. m. del 8 dic. Estas funciones lo muestran siempre en hora RD.
// Las fechas de calendario (columnas DATE: nacimiento, vencimiento, fecha de la cita) llegan como
// medianoche local y NO se convierten, porque no son un instante y se correrían un día.
const TZ_RD = 'America/Santo_Domingo';

function aFecha(valor) {
  if (valor instanceof Date) return valor;
  const s = String(valor);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d);
  }
  return new Date(s);
}

const esFechaCalendario = (d) => d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0 && d.getMilliseconds() === 0;

// "7 dic 2026"
function formatearFechaRD(valor, opciones = { year: 'numeric', month: 'short', day: 'numeric' }) {
  if (!valor) return 'N/A';
  const d = aFecha(valor);
  if (Number.isNaN(d.getTime())) return String(valor);
  return d.toLocaleDateString('es-DO', esFechaCalendario(d) ? opciones : { ...opciones, timeZone: TZ_RD });
}

// "7 dic 2026, 08:45 p. m.". Con { convertir: false } muestra la hora tal cual llega
// (para valores que la consulta SQL ya convirtió a hora RD, como en los reportes).
function formatearFechaHoraRD(valor, { convertir = true, ...opciones } = {}) {
  if (!valor) return 'N/A';
  const d = aFecha(valor);
  if (Number.isNaN(d.getTime())) return String(valor);
  const formato = Object.keys(opciones).length
    ? opciones
    : { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  return d.toLocaleString('es-DO', convertir ? { ...formato, timeZone: TZ_RD } : formato);
}

// "08:45 p. m."
function formatearHoraRD(valor) {
  if (!valor) return 'N/A';
  const d = aFecha(valor);
  if (Number.isNaN(d.getTime())) return String(valor);
  return d.toLocaleTimeString('es-DO', { hour: '2-digit', minute: '2-digit', timeZone: TZ_RD });
}

module.exports = {
  normalizarFecha, validarFechaNacimiento, hoyRD, TZ_RD, formatearFechaRD, formatearFechaHoraRD, formatearHoraRD,
};
