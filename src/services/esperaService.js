/**
 * Sala de espera: un paciente no se queda "esperando" de un día para otro.
 * Al terminar el día (hora de República Dominicana) las esperas abiertas se cierran como
 * "No atendido / Se retiró" y cada cierre queda en Trazabilidad.
 *
 * Se ejecuta: a las 11:59 p. m. (Cloud Scheduler), al iniciar el servidor y antes de mostrar el panel
 * o la sala de espera (así se cierran aunque la tarea programada no haya corrido).
 */
const db = require('../config/db');
const auditoria = require('./auditoriaService');
const { formatearEspera } = require('../utils/espera');

const TZ = 'America/Santo_Domingo';
// Expresiones SQL en hora de República Dominicana
const HOY_RD = `(NOW() AT TIME ZONE '${TZ}')::date`;
const DIA_LLEGADA_RD = (alias = 'c') => `(COALESCE(${alias}.fecha_llegada::timestamptz AT TIME ZONE '${TZ}', ${alias}.fecha::timestamp))::date`;
const MINUTOS_ESPERA = (alias = 'c') => `GREATEST(0, ROUND(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - ${alias}.fecha_llegada::timestamptz)) / 60))::int`;
const ESTADO_TEXTO = 'No atendido / Se retiró';

// Pseudo-solicitud para la bitácora cuando el cierre lo hace el sistema
const SOLICITUD_SISTEMA = {
  session: null, method: 'SISTEMA', originalUrl: '/sistema/cierre-sala-espera', ip: '', socket: {},
  get: () => 'Tarea automática del servidor',
};
const SISTEMA = { id: null, nombre: 'Sistema (cierre automático del día)', rol: null };

/**
 * Cierra las esperas de días anteriores. Devuelve las citas cerradas.
 * @param {{ incluirHoy?: boolean, req?: object }} opciones  incluirHoy: cierre de las 11:59 p. m. (también las de hoy)
 * (la consulta usa el índice por estado: es barata y se puede ejecutar en cada carga del panel)
 */
async function cerrarEsperasVencidas({ incluirHoy = false, req = null } = {}) {
  const { rows } = await db.query(`
    WITH vencidas AS (
      SELECT c.id, ${MINUTOS_ESPERA('c')} AS minutos,
             TO_CHAR(c.fecha_llegada::timestamptz AT TIME ZONE '${TZ}', 'DD/MM/YYYY HH12:MI AM') AS llegada_rd
      FROM citas c
      WHERE c.estado = 'En sala de espera' AND ${incluirHoy ? `${DIA_LLEGADA_RD('c')} <= ${HOY_RD}` : `${DIA_LLEGADA_RD('c')} < ${HOY_RD}`}
      FOR UPDATE
    )
    UPDATE citas c SET estado = 'No atendido', retiro_en = CURRENT_TIMESTAMP, retiro_automatico = true,
           retiro_motivo = 'Seguía en sala de espera al terminar el día (cierre automático)'
    FROM vencidas v, pacientes p
    WHERE c.id = v.id AND p.id = c.paciente_id
    RETURNING c.id, c.paciente_id, p.nombre || ' ' || p.apellido AS paciente, v.minutos, v.llegada_rd`);

  for (const c of rows) {
    await auditoria.registrar(req || SOLICITUD_SISTEMA, {
      usuario: SISTEMA, accion: 'ACTUALIZAR', modulo: 'Citas', entidad: 'cita', entidadId: c.id,
      descripcion: `Cierre automático de la sala de espera: ${c.paciente} llegó el ${c.llegada_rd || '—'} y no fue atendido ese día`,
      motivo: 'El paciente seguía en sala de espera al terminar el día',
      anterior: `Estado: En sala de espera · Espera: ${formatearEspera(c.minutos)}`,
      nuevo: `Estado: ${ESTADO_TEXTO}`,
    });
  }
  if (rows.length) console.log(`[SALA DE ESPERA] ${rows.length} espera(s) de días anteriores cerradas como "${ESTADO_TEXTO}".`);
  return rows;
}

module.exports = { cerrarEsperasVencidas, HOY_RD, DIA_LLEGADA_RD, MINUTOS_ESPERA, ESTADO_TEXTO };
