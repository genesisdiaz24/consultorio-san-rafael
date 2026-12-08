/**
 * Respaldo (backup) de la base de datos — solo Administrador.
 * Toda acción queda en Trazabilidad: generar, descargar y restaurar (con usuario, fecha, hora e IP).
 */
const crypto = require('crypto');
const fs = require('fs');
const db = require('../config/db');
const respaldo = require('../services/respaldoService');
const auditoria = require('../services/auditoriaService');
const { verifyPassword } = require('../utils/auth');
const { cargarUsuario, validarSegundoFactor } = require('./cuentaController');

const ipDe = (req) => String(req.ip || '').replace(/^::ffff:/, '').slice(0, 64);
const tamanoTexto = (b) => {
  const n = Number(b) || 0;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
};

// GET /respaldos
exports.index = async (req, res, next) => {
  try {
    const { rows: historial } = await db.query(`
      SELECT r.*, TO_CHAR((r.fecha::timestamptz AT TIME ZONE 'America/Santo_Domingo'), 'YYYY-MM-DD') AS fecha_iso,
             TO_CHAR((r.fecha::timestamptz AT TIME ZONE 'America/Santo_Domingo'), 'HH12:MI:SS AM') AS hora
      FROM respaldos r ORDER BY r.fecha DESC, r.id DESC LIMIT 100`);
    const { rows: [resumen] } = await db.query(`
      SELECT COUNT(*) FILTER (WHERE estado = 'EXITO' AND tipo <> 'RESTAURACION')::int AS exitosos,
             COUNT(*) FILTER (WHERE tipo = 'AUTOMATICO' AND estado = 'EXITO' AND disponible)::int AS automaticos_guardados,
             MAX(fecha) FILTER (WHERE tipo = 'AUTOMATICO' AND estado = 'EXITO') AS ultimo_automatico,
             MAX(fecha) FILTER (WHERE estado = 'EXITO' AND tipo <> 'RESTAURACION') AS ultimo
      FROM respaldos`);
    const cuenta = await cargarUsuario(req.session.usuario.id);
    const descargar = /^\d+$/.test(String(req.query.descargar || '')) ? Number(req.query.descargar) : null;
    res.render('respaldos/index', {
      title: 'Respaldo de la base de datos',
      historial, resumen, estado: respaldo.estado(), tamanoTexto, tiene2fa: Boolean(cuenta && cuenta.totp_activo), descargar,
    });
  } catch (error) {
    next(error);
  }
};

// POST /respaldos/generar → crea el .sql, lo guarda y abre la descarga
exports.generar = async (req, res, next) => {
  try {
    const fila = await respaldo.crearRespaldo({ tipo: 'MANUAL', usuario: req.session.usuario, ip: ipDe(req) });
    if (fila.estado !== 'EXITO') {
      auditoria.detallar(res, { entidadId: fila.id, descripcion: `Intentó generar un respaldo y falló: ${fila.error}` });
      req.flash('error', `No se pudo generar el respaldo: ${fila.error}`);
      return res.redirect('/respaldos');
    }
    auditoria.detallar(res, {
      entidadId: fila.id,
      descripcion: `Generó el respaldo ${fila.archivo} (${tamanoTexto(fila.tamano_bytes)})`,
      nuevo: `SHA-256: ${fila.sha256.slice(0, 16)}…`,
    });
    req.flash('success', `Respaldo generado: ${fila.archivo} (${tamanoTexto(fila.tamano_bytes)}). La descarga comenzará en un momento.`);
    return res.redirect(`/respaldos?descargar=${fila.id}`);
  } catch (error) {
    req.flash('error', error.message);
    return res.redirect('/respaldos');
  }
};

// GET /respaldos/:id/descargar
exports.descargar = async (req, res, next) => {
  try {
    const { rows: [fila] } = await db.query(`SELECT * FROM respaldos WHERE id = $1`, [parseInt(req.params.id, 10) || 0]);
    if (!fila || fila.estado !== 'EXITO' || !fila.disponible || !fila.ubicacion) {
      req.flash('error', 'Ese respaldo no está disponible para descargar (falló o ya se eliminó por la retención de 7 días).');
      return res.redirect('/respaldos');
    }
    let flujo;
    try {
      flujo = await respaldo.abrirDescarga(fila);
    } catch (error) {
      req.flash('error', `No se pudo abrir el archivo: ${error.message}`);
      return res.redirect('/respaldos');
    }
    auditoria.detallar(res, { descripcion: `Descargó el respaldo ${fila.archivo} (${tamanoTexto(fila.tamano_bytes)})` });
    res.setHeader('Content-Type', 'application/sql; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fila.archivo}"`);
    if (fila.tamano_bytes) res.setHeader('Content-Length', String(fila.tamano_bytes));
    flujo.on('error', (e) => { console.error('[RESPALDO] Descarga interrumpida:', e.message); res.destroy(e); });
    flujo.pipe(res);
  } catch (error) {
    next(error);
  }
};

// POST /respaldos/restaurar (multipart: archivo .sql + contraseña + código 2 pasos + confirmación)
exports.restaurar = async (req, res) => {
  const archivo = req.file;
  const responder = (status, ok, mensaje, detalle = {}) => {
    if (archivo) fs.promises.rm(archivo.path, { force: true }).catch(() => {});
    auditoria.detallar(res, { descripcion: ok ? mensaje : `Intento de restauración rechazado: ${mensaje}`, ...detalle });
    return res.status(status).json({ ok, mensaje });
  };
  try {
    if (String(req.body.confirmacion || '').trim().toUpperCase() !== 'RESTAURAR') {
      return responder(400, false, 'Escriba RESTAURAR para confirmar que entiende que los datos actuales serán reemplazados.');
    }
    const cuenta = await cargarUsuario(req.session.usuario.id);
    if (!cuenta.totp_activo) {
      return responder(400, false, 'Para restaurar debe tener activa la verificación en 2 pasos (menú Seguridad).');
    }
    if (!verifyPassword(String(req.body.contrasena || ''), cuenta.contrasena, cuenta.salt).esValida) {
      return responder(400, false, 'La contraseña no es correcta.');
    }
    if (!(await validarSegundoFactor(cuenta, req.body.codigo, { permitirRespaldo: false }))) {
      return responder(400, false, 'El código de verificación en 2 pasos no es válido o ya se usó. Espere el siguiente código.');
    }
    if (!archivo) return responder(400, false, 'Seleccione el archivo .sql del respaldo.');

    const inicio = await fs.promises.readFile(archivo.path, { encoding: 'utf8' }).then((t) => t.slice(0, 2000));
    if (!inicio.includes('PostgreSQL database dump')) {
      return responder(400, false, 'El archivo no es un respaldo .sql de PostgreSQL.');
    }
    const sha = await respaldo.sha256Archivo(archivo.path);
    const origen = await respaldo.buscarPorHash(sha);
    if (!origen) {
      return responder(400, false, 'Ese archivo no coincide con ningún respaldo generado por el sistema (o fue modificado). Por seguridad solo se restauran respaldos íntegros del historial.');
    }

    const resultado = await respaldo.restaurar({ rutaArchivo: archivo.path, origen, usuario: req.session.usuario, ip: ipDe(req) });
    req.flash('success', `Base de datos restaurada desde ${origen.archivo}. Antes se guardó un respaldo de seguridad del estado anterior (#${resultado.seguridad.id}).`);
    return responder(200, true, `Restauró la base de datos desde el respaldo ${origen.archivo} (#${origen.id})`, {
      entidadId: origen.id,
      motivo: `Respaldo de seguridad previo: #${resultado.seguridad.id} ${resultado.seguridad.archivo}`,
      anterior: `Datos al momento de restaurar (respaldo #${resultado.seguridad.id})`,
      nuevo: `Datos del respaldo #${origen.id} ${origen.archivo}`,
    });
  } catch (error) {
    console.error('[RESPALDO] Restauración fallida:', error.message);
    return responder(500, false, error.message);
  }
};

// POST /api/respaldos/automatico (Cloud Scheduler, una vez al día) — protegido con token secreto
exports.automatico = async (req, res) => {
  const esperado = process.env.BACKUP_CRON_TOKEN || '';
  const recibido = String(req.get('x-respaldo-token') || '');
  const valido = esperado.length >= 32 && recibido.length === esperado.length
    && crypto.timingSafeEqual(Buffer.from(recibido), Buffer.from(esperado));
  if (!valido) return res.status(404).json({ error: 'No encontrado' });

  const sistema = { id: null, nombre: 'Sistema (respaldo automático)', rol: null };
  try {
    const fila = await respaldo.crearRespaldo({ tipo: 'AUTOMATICO', usuario: sistema, ip: ipDe(req) });
    const borrados = fila.estado === 'EXITO' ? await respaldo.aplicarRetencion() : 0;
    await auditoria.registrar(req, {
      usuario: sistema, accion: 'RESPALDO_GENERAR', modulo: 'Respaldo', entidad: 'respaldo', entidadId: fila.id,
      descripcion: fila.estado === 'EXITO'
        ? `Respaldo automático diario ${fila.archivo} (${tamanoTexto(fila.tamano_bytes)}) guardado en ${respaldo.estado().enNube ? 'Cloud Storage' : 'la carpeta local'}${borrados ? `; se eliminaron ${borrados} respaldo(s) automático(s) antiguos (se conservan los últimos ${respaldo.CONSERVAR_AUTOMATICOS})` : ''}`
        : `Falló el respaldo automático diario: ${fila.error}`,
      resultado: fila.estado === 'EXITO' ? 'EXITO' : 'ERROR', estadoHttp: fila.estado === 'EXITO' ? 200 : 500,
    });
    return res.status(fila.estado === 'EXITO' ? 200 : 500).json({ ok: fila.estado === 'EXITO', id: fila.id, archivo: fila.archivo, borrados });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message });
  }
};
