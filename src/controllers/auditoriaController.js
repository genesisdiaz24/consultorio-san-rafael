/**
 * Trazabilidad: consulta de la bitácora (solo administrador) con filtros, páginas y exportación a Excel.
 */
const db = require('../config/db');
const { ACCIONES } = require('../services/auditoriaService');

const POR_PAGINA = 100;
const RESULTADO_TEXTO = { EXITO: 'Éxito', RECHAZADO: 'Rechazado', DENEGADO: 'Rechazado', ERROR: 'Error' };
const FECHA_RD = `(a.fecha::timestamptz AT TIME ZONE 'America/Santo_Domingo')`;

// Filtros válidos del querystring → condiciones SQL parametrizadas
function construirFiltros(q) {
  const cond = [];
  const params = [];
  const agregar = (sql, valor) => { params.push(valor); cond.push(sql.replace('?', `$${params.length}`)); };
  const fecha = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : '');
  const filtros = {
    desde: fecha(q.desde),
    hasta: fecha(q.hasta),
    usuario_id: /^\d+$/.test(q.usuario_id || '') ? q.usuario_id : '',
    modulo: String(q.modulo || '').slice(0, 40),
    accion: ACCIONES[q.accion] ? q.accion : '',
    resultado: ['EXITO', 'RECHAZADO', 'DENEGADO', 'ERROR'].includes(q.resultado) ? q.resultado : '',
    entidad: /^[a-z_]{1,40}$/.test(q.entidad || '') ? q.entidad : '',
    entidad_id: /^\d+$/.test(q.entidad_id || '') ? q.entidad_id : '',
    texto: String(q.texto || '').trim().slice(0, 100),
  };
  if (filtros.desde) agregar(`${FECHA_RD} >= ?::date`, filtros.desde);
  if (filtros.hasta) agregar(`${FECHA_RD} < (?::date + 1)`, filtros.hasta);
  if (filtros.usuario_id) agregar('a.usuario_id = ?::int', filtros.usuario_id);
  if (filtros.modulo) agregar('a.modulo = ?', filtros.modulo);
  if (filtros.accion) agregar('a.accion = ?', filtros.accion);
  // "Rechazado" incluye los accesos sin permiso registrados antes como DENEGADO
  if (filtros.resultado) agregar('a.resultado = ANY(?::text[])', filtros.resultado === 'RECHAZADO' ? ['RECHAZADO', 'DENEGADO'] : [filtros.resultado]);
  if (filtros.entidad) agregar('a.entidad = ?', filtros.entidad);
  if (filtros.entidad_id) agregar('a.entidad_id = ?', filtros.entidad_id);
  if (filtros.texto) {
    params.push(`%${filtros.texto}%`);
    const p = `$${params.length}`;
    cond.push(`(a.descripcion ILIKE ${p} OR a.usuario_nombre ILIKE ${p} OR a.ip ILIKE ${p} OR a.ruta ILIKE ${p} OR a.motivo ILIKE ${p} OR a.valor_anterior ILIKE ${p} OR a.valor_nuevo ILIKE ${p})`);
  }
  return { filtros, where: cond.length ? `WHERE ${cond.join(' AND ')}` : '', params };
}

const SELECT = `
  SELECT a.id, TO_CHAR(${FECHA_RD}, 'YYYY-MM-DD') AS fecha_iso, TO_CHAR(${FECHA_RD}, 'HH12:MI:SS AM') AS hora,
         a.usuario_id, REGEXP_REPLACE(COALESCE(a.usuario_nombre, u.nombre, ''), '\\s*\\([^)]*\\)\\s*$', '') AS usuario_nombre,
         COALESCE(a.rol, u.rol) AS rol, a.accion, a.modulo, a.descripcion, a.entidad, a.entidad_id,
         a.resultado, a.metodo, a.ruta, a.estado_http, a.ip, a.agente, a.motivo, a.valor_anterior, a.valor_nuevo
  FROM auditoria a LEFT JOIN usuarios u ON u.id = a.usuario_id`;

exports.index = async (req, res, next) => {
  try {
    const { filtros, where, params } = construirFiltros(req.query);
    const pagina = Math.max(1, parseInt(req.query.pagina, 10) || 1);

    const { rows: total } = await db.query(`SELECT COUNT(*)::int AS n FROM auditoria a ${where}`, params);
    const { rows: eventos } = await db.query(
      `${SELECT} ${where} ORDER BY a.fecha DESC, a.id DESC LIMIT ${POR_PAGINA} OFFSET ${(pagina - 1) * POR_PAGINA}`,
      params
    );
    const { rows: [resumen] } = await db.query(`
      SELECT COUNT(*) FILTER (WHERE (fecha::timestamptz AT TIME ZONE 'America/Santo_Domingo')::date = (NOW() AT TIME ZONE 'America/Santo_Domingo')::date)::int AS hoy,
             COUNT(*) FILTER (WHERE accion IN ('INICIO_SESION_FALLIDO') OR (accion = 'VERIFICACION_2FA' AND resultado = 'RECHAZADO'))::int AS fallidos_24h,
             COUNT(*) FILTER (WHERE accion = 'ACCESO_DENEGADO')::int AS denegados_24h
      FROM auditoria WHERE fecha > (CURRENT_TIMESTAMP - INTERVAL '24 hours') OR
            (fecha::timestamptz AT TIME ZONE 'America/Santo_Domingo')::date = (NOW() AT TIME ZONE 'America/Santo_Domingo')::date`);
    const { rows: [dosPasos] } = await db.query(
      `SELECT COUNT(*) FILTER (WHERE totp_activo)::int AS activos, COUNT(*)::int AS total FROM usuarios WHERE activo = true`
    );
    const { rows: usuarios } = await db.query(`SELECT id, nombre FROM usuarios ORDER BY nombre`);
    const { rows: modulos } = await db.query(`SELECT DISTINCT modulo FROM auditoria ORDER BY modulo`);

    const qs = new URLSearchParams(Object.entries(filtros).filter(([, v]) => v)).toString();
    res.render('auditoria/index', {
      title: 'Trazabilidad del sistema',
      eventos,
      filtros,
      total: total[0].n,
      pagina,
      paginas: Math.max(1, Math.ceil(total[0].n / POR_PAGINA)),
      resumen,
      dosPasos,
      usuarios,
      modulos: modulos.map((m) => m.modulo),
      acciones: ACCIONES,
      qs,
    });
  } catch (error) {
    next(error);
  }
};

// Exportación a Excel (CSV) con los mismos filtros
exports.csv = async (req, res, next) => {
  try {
    const { where, params } = construirFiltros(req.query);
    const { rows } = await db.query(`${SELECT} ${where} ORDER BY a.fecha DESC, a.id DESC LIMIT 50000`, params);
    const celda = (v) => {
      let t = v === null || v === undefined ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(t) && !/^-?\d+(\.\d+)?$/.test(t)) t = `'${t}`;
      return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
    };
    const lineas = [['Fecha', 'Hora', 'Usuario', 'Rol', 'Acción', 'Módulo', 'Descripción', 'Motivo', 'Valor anterior', 'Valor nuevo', 'Registro', 'Resultado', 'IP', 'Ruta'].join(',')];
    for (const e of rows) {
      lineas.push([
        e.fecha_iso, e.hora, e.usuario_nombre || 'Sin sesión', e.rol || '', ACCIONES[e.accion] || e.accion, e.modulo,
        e.descripcion, e.motivo || '', e.valor_anterior || '', e.valor_nuevo || '',
        e.entidad ? `${e.entidad} #${e.entidad_id || ''}` : '', RESULTADO_TEXTO[e.resultado] || e.resultado, e.ip, `${e.metodo || ''} ${e.ruta || ''}`.trim(),
      ].map(celda).join(','));
    }
    const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Santo_Domingo' });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="trazabilidad_${hoy}.csv"`);
    res.send(`﻿${lineas.join('\r\n')}\r\n`);
  } catch (error) {
    next(error);
  }
};
