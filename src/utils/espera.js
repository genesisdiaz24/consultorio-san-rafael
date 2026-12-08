/**
 * Tiempo de espera legible y su color (se usa en panel, sala de espera, reportes y Excel).
 *   formatearEspera(45)    → "45 min"
 *   formatearEspera(85)    → "1 h 25 min"
 *   formatearEspera(14364) → "9 d 23 h"
 * Colores: verde < 30 min · amarillo de 30 min a 1 hora · rojo > 1 hora.
 */
function formatearEspera(minutos) {
  if (minutos === null || minutos === undefined || minutos === '' || Number.isNaN(Number(minutos))) return '—';
  const total = Math.max(0, Math.round(Number(minutos)));
  if (total < 60) return `${total} min`;
  if (total < 1440) {
    const h = Math.floor(total / 60);
    const m = total % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  return h ? `${d} d ${h} h` : `${d} d`;
}

// Para diferencias con signo (puntualidad): "+1 h 5 min" tarde, "−20 min" antes, "0 min" a tiempo
function formatearDiferencia(minutos) {
  if (minutos === null || minutos === undefined || minutos === '' || Number.isNaN(Number(minutos))) return '—';
  const n = Math.round(Number(minutos));
  if (n === 0) return '0 min';
  return `${n > 0 ? '+' : '−'}${formatearEspera(Math.abs(n))}`;
}

// 'success' (verde) < 30 min · 'warning' (amarillo) 30–60 min · 'danger' (rojo) > 60 min
function nivelEspera(minutos) {
  const n = Math.max(0, Math.round(Number(minutos) || 0));
  if (n < 30) return 'success';
  if (n <= 60) return 'warning';
  return 'danger';
}

// Clases de Bootstrap para una etiqueta de espera
function claseEspera(minutos) {
  return { success: 'bg-success', warning: 'bg-warning text-dark', danger: 'bg-danger' }[nivelEspera(minutos)];
}

module.exports = { formatearEspera, formatearDiferencia, nivelEspera, claseEspera };
