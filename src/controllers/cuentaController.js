/**
 * Seguridad de la cuenta del usuario conectado: activar / desactivar la verificación en 2 pasos
 * (Google Authenticator u otra app TOTP) y gestionar los códigos de respaldo.
 */
const QRCode = require('qrcode');
const db = require('../config/db');
const totp = require('../services/totpService');
const auditoria = require('../services/auditoriaService');
const { verifyPassword } = require('../utils/auth');

const EMISOR = 'Consultorio San Rafael';
const CONFIGURACION_MS = 10 * 60 * 1000; // 10 minutos para escanear el QR y confirmar

async function cargarUsuario(id) {
  const { rows } = await db.query(
    `SELECT id, nombre, usuario, correo, rol, contrasena, salt, totp_secreto, totp_activo, totp_activado_en,
            totp_ultimo_paso, jsonb_array_length(totp_codigos_respaldo) AS respaldos_restantes
     FROM usuarios WHERE id = $1`,
    [id]
  );
  return rows[0];
}

// Valida un código de la app (o, si se permite, un código de respaldo) del usuario con 2FA activo
async function validarSegundoFactor(usuario, codigo, { permitirRespaldo = true } = {}) {
  const limpio = String(codigo || '').trim();
  if (/^\d{6}$/.test(limpio)) {
    const paso = totp.verificarCodigo(totp.descifrar(usuario.totp_secreto), limpio, { ultimoPaso: usuario.totp_ultimo_paso });
    if (paso === null) return false;
    const { rowCount } = await db.query(
      `UPDATE usuarios SET totp_ultimo_paso = $2 WHERE id = $1 AND (totp_ultimo_paso IS NULL OR totp_ultimo_paso < $2)`,
      [usuario.id, paso]
    );
    return rowCount === 1;
  }
  if (!permitirRespaldo) return false;
  const { rowCount } = await db.query(
    `UPDATE usuarios SET totp_codigos_respaldo = totp_codigos_respaldo - $2::text WHERE id = $1 AND totp_codigos_respaldo ? $2::text`,
    [usuario.id, totp.hashRespaldo(limpio)]
  );
  return rowCount === 1;
}

function mostrarCodigos(res, codigos, titulo) {
  res.render('cuenta/codigos-respaldo', { title: 'Códigos de respaldo - Seguridad de la cuenta', codigos, titulo });
}

// GET /cuenta/seguridad
exports.seguridad = async (req, res, next) => {
  try {
    const usuario = await cargarUsuario(req.session.usuario.id);
    res.render('cuenta/seguridad', { title: 'Seguridad de la cuenta', cuenta: usuario });
  } catch (error) {
    next(error);
  }
};

// POST /cuenta/seguridad/2fa/iniciar → genera una clave nueva (aún no activa) y muestra el QR
exports.iniciarActivacion = async (req, res, next) => {
  try {
    const usuario = await cargarUsuario(req.session.usuario.id);
    if (usuario.totp_activo) {
      req.flash('info', 'La verificación en 2 pasos ya está activa en su cuenta.');
      return res.redirect('/cuenta/seguridad');
    }
    req.session.configuracion2fa = { secreto: totp.cifrar(totp.generarSecreto()), expira: Date.now() + CONFIGURACION_MS };
    return req.session.save(() => res.redirect('/cuenta/seguridad/2fa/configurar'));
  } catch (error) {
    next(error);
  }
};

// GET /cuenta/seguridad/2fa/configurar → QR + clave manual + campo del primer código
exports.configurar = async (req, res, next) => {
  try {
    const conf = req.session.configuracion2fa;
    if (!conf || conf.expira < Date.now()) {
      delete req.session.configuracion2fa;
      req.flash('warning', 'La configuración expiró. Pulse "Activar" para empezar de nuevo.');
      return res.redirect('/cuenta/seguridad');
    }
    const secreto = totp.descifrar(conf.secreto);
    const cuenta = req.session.usuario.usuario || req.session.usuario.correo || String(req.session.usuario.id);
    const qr = await QRCode.toDataURL(totp.uriOtpauth(secreto, cuenta, EMISOR), { width: 220, margin: 1, errorCorrectionLevel: 'M' });
    res.render('cuenta/configurar-2fa', {
      title: 'Activar verificación en 2 pasos',
      qr,
      claveManual: totp.formatearSecreto(secreto),
      cuenta,
      emisor: EMISOR,
    });
  } catch (error) {
    next(error);
  }
};

// POST /cuenta/seguridad/2fa/confirmar → valida el primer código y activa
exports.confirmarActivacion = async (req, res, next) => {
  try {
    const conf = req.session.configuracion2fa;
    if (!conf || conf.expira < Date.now()) {
      delete req.session.configuracion2fa;
      req.flash('warning', 'La configuración expiró. Pulse "Activar" para empezar de nuevo.');
      return res.redirect('/cuenta/seguridad');
    }
    const paso = totp.verificarCodigo(totp.descifrar(conf.secreto), req.body.codigo);
    if (paso === null) {
      req.flash('error', 'El código no coincide. Revise que escaneó el QR de esta pantalla y escriba el código que muestra ahora la aplicación.');
      return res.redirect('/cuenta/seguridad/2fa/configurar');
    }
    const { codigos, hashes } = totp.generarCodigosRespaldo();
    await db.query(
      `UPDATE usuarios
          SET totp_secreto = $2, totp_activo = true, totp_activado_en = CURRENT_TIMESTAMP,
              totp_ultimo_paso = $3, totp_codigos_respaldo = $4::jsonb
        WHERE id = $1`,
      [req.session.usuario.id, conf.secreto, paso, JSON.stringify(hashes)]
    );
    delete req.session.configuracion2fa;
    await auditoria.registrar(req, {
      accion: 'SEGURIDAD', modulo: 'Seguridad', descripcion: 'Activó la verificación en 2 pasos (Google Authenticator)',
      entidad: 'usuario', entidadId: req.session.usuario.id,
    });
    return mostrarCodigos(res, codigos, 'Verificación en 2 pasos activada');
  } catch (error) {
    next(error);
  }
};

// POST /cuenta/seguridad/2fa/codigos → nuevos códigos de respaldo (invalida los anteriores)
exports.regenerarCodigos = async (req, res, next) => {
  try {
    const usuario = await cargarUsuario(req.session.usuario.id);
    if (!usuario.totp_activo) return res.redirect('/cuenta/seguridad');
    if (!(await validarSegundoFactor(usuario, req.body.codigo, { permitirRespaldo: false }))) {
      req.flash('error', 'Código de la aplicación incorrecto. No se generaron códigos nuevos.');
      return res.redirect('/cuenta/seguridad');
    }
    const { codigos, hashes } = totp.generarCodigosRespaldo();
    await db.query(`UPDATE usuarios SET totp_codigos_respaldo = $2::jsonb WHERE id = $1`, [usuario.id, JSON.stringify(hashes)]);
    await auditoria.registrar(req, {
      accion: 'SEGURIDAD', modulo: 'Seguridad', descripcion: 'Generó nuevos códigos de respaldo (los anteriores dejaron de servir)',
      entidad: 'usuario', entidadId: usuario.id,
    });
    return mostrarCodigos(res, codigos, 'Nuevos códigos de respaldo');
  } catch (error) {
    next(error);
  }
};

// POST /cuenta/seguridad/2fa/desactivar → requiere contraseña y código
exports.desactivar = async (req, res, next) => {
  try {
    const usuario = await cargarUsuario(req.session.usuario.id);
    if (!usuario.totp_activo) return res.redirect('/cuenta/seguridad');
    const claveOk = verifyPassword(String(req.body.contrasena || ''), usuario.contrasena, usuario.salt).esValida;
    const codigoOk = claveOk && (await validarSegundoFactor(usuario, req.body.codigo));
    if (!claveOk || !codigoOk) {
      await auditoria.registrar(req, {
        accion: 'SEGURIDAD', modulo: 'Seguridad', resultado: 'RECHAZADO', entidad: 'usuario', entidadId: usuario.id,
        descripcion: 'Intentó desactivar la verificación en 2 pasos con datos incorrectos',
      });
      req.flash('error', 'Contraseña o código incorrectos. La verificación en 2 pasos sigue activa.');
      return res.redirect('/cuenta/seguridad');
    }
    await db.query(
      `UPDATE usuarios SET totp_activo = false, totp_secreto = NULL, totp_activado_en = NULL,
              totp_ultimo_paso = NULL, totp_codigos_respaldo = '[]'::jsonb WHERE id = $1`,
      [usuario.id]
    );
    await auditoria.registrar(req, {
      accion: 'SEGURIDAD', modulo: 'Seguridad', descripcion: 'Desactivó la verificación en 2 pasos',
      entidad: 'usuario', entidadId: usuario.id,
    });
    req.flash('success', 'La verificación en 2 pasos se desactivó. Puede volver a activarla cuando quiera.');
    return res.redirect('/cuenta/seguridad');
  } catch (error) {
    next(error);
  }
};

// Reutilizados por la restauración de respaldos (exige contraseña + código de la app)
exports.cargarUsuario = cargarUsuario;
exports.validarSegundoFactor = validarSegundoFactor;
