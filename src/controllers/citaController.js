const db = require('../config/db');
const auditoria = require('../services/auditoriaService');
const espera = require('../services/esperaService');
const { formatearEspera } = require('../utils/espera');

// Listar citas con filtros de fecha, estado o canal
exports.listar = async (req, res, next) => {
  try {
    const { fecha, estado, canal } = req.query;
    let queryText = `
      SELECT c.*,
             p.nombre AS paciente_nombre,
             p.apellido AS paciente_apellido,
             p.identificacion AS paciente_identificacion,
             s.nombre AS servicio_nombre
      FROM citas c
      INNER JOIN pacientes p ON c.paciente_id = p.id
      LEFT JOIN servicios s ON c.servicio_id = s.id
      WHERE 1=1
    `;
    const params = [];

    if (fecha) {
      params.push(fecha);
      queryText += ` AND c.fecha = $${params.length}`;
    }

    if (estado) {
      params.push(estado);
      queryText += ` AND c.estado = $${params.length}`;
    }

    if (canal) {
      params.push(canal);
      queryText += ` AND c.canal_solicitud = $${params.length}`;
    }

    queryText += ` ORDER BY c.fecha DESC, c.hora ASC LIMIT 150`;

    const { rows: citas } = await db.query(queryText, params);

    res.render('citas/index', {
      citas,
      filtros: { fecha: fecha || '', estado: estado || '', canal: canal || '' },
      title: 'Gestión y Agenda de Citas',
    });
  } catch (error) {
    next(error);
  }
};

// Muestra el formulario de cita. Si viene de un intento fallido, conserva lo escrito y marca el campo con error.
async function renderFormulario(res, { pacienteId = null, valores = {}, errores = {}, mensajeError = null, status = 200 } = {}) {
  let pacienteSeleccionado = null;
  const idPaciente = parseInt(pacienteId, 10);
  if (idPaciente > 0) {
    const { rows } = await db.query(`SELECT * FROM pacientes WHERE id = $1`, [idPaciente]);
    if (rows.length > 0) pacienteSeleccionado = rows[0];
  }

  const { rows: pacientes } = await db.query(
    `SELECT id, identificacion, nombre, apellido, telefono, correo, fecha_nacimiento FROM pacientes WHERE activo = true ORDER BY nombre ASC`
  );

  const { rows: servicios } = await db.query(
    `SELECT id, codigo, nombre, precio_base FROM servicios WHERE activo = true ORDER BY nombre ASC`
  );

  if (mensajeError) res.locals.mensajes.error = [...(res.locals.mensajes.error || []), mensajeError];

  res.status(status).render('citas/form', {
    pacientes,
    servicios,
    pacienteSeleccionado,
    cita: {},
    valores,
    errores,
    title: 'Agendar Nueva Cita',
  });
}

// Formulario para nueva cita
exports.formularioCrear = async (req, res, next) => {
  try {
    await renderFormulario(res, { pacienteId: req.query.paciente_id });
  } catch (error) {
    next(error);
  }
};

// Validación y normalización de fechas escritas (AAAA-MM-DD o DD/MM/AAAA): utilidad compartida
const { normalizarFecha } = require('../utils/fechas');
exports.normalizarFecha = normalizarFecha;

const HORAS_VALIDAS = [
  '08:00:00', '08:30:00', '09:00:00', '09:30:00', '10:00:00', '10:30:00', '11:00:00', '11:30:00',
  '14:00:00', '14:30:00', '15:00:00', '15:30:00', '16:00:00', '16:30:00', '17:00:00',
];

// Guardar cita con verificación de disponibilidad de horario.
// La secretaria no registra información clínica: el motivo de consulta lo anota el médico al atender.
// La fecha de nacimiento se muestra del expediente y no se modifica desde aquí.
exports.crear = async (req, res, next) => {
  const { paciente_id, servicio_id, fecha, hora, canal_solicitud, telefono_contacto, correo_contacto } = req.body;
  const valores = { paciente_id, servicio_id, fecha, hora, canal_solicitud, telefono_contacto, correo_contacto };
  const volver = (opciones) => renderFormulario(res, { pacienteId: paciente_id, valores, ...opciones });

  try {
    if (!paciente_id || !fecha || !hora || !canal_solicitud || !telefono_contacto || !String(telefono_contacto).trim()) {
      return await volver({ status: 422, mensajeError: 'Por favor complete todos los datos requeridos para la cita (*).' });
    }

    if (!HORAS_VALIDAS.includes(hora)) {
      return await volver({ status: 422, errores: { hora: 'Seleccione una hora de la lista.' } });
    }

    // 1. Validar y normalizar formato de fecha de la cita (permite escritura manual y calendario)
    const fechaNormalizada = normalizarFecha(fecha);
    if (!fechaNormalizada) {
      return await volver({
        status: 422,
        mensajeError: 'El formato de la fecha de la cita no es válido. Utilice AAAA-MM-DD (ej: 2026-10-20) o DD/MM/AAAA (ej: 20/10/2026).',
      });
    }
    valores.fecha = fechaNormalizada;

    // 2. Verificación interna de disponibilidad: un solo paciente por horario
    const { rows: existentes } = await db.query(
      `SELECT c.id FROM citas c
       WHERE c.fecha = $1 AND c.hora = $2 AND c.estado NOT IN ('Cancelada')`,
      [fechaNormalizada, hora]
    );
    const horarioOcupado = 'Este horario ya está ocupado para la fecha elegida. Seleccione otra hora.';
    if (existentes.length > 0) {
      return await volver({ status: 409, errores: { hora: horarioOcupado } });
    }

    // 3. Inserción de la cita (sin motivo ni notas: no son datos de recepción)
    const insertQuery = `
      INSERT INTO citas (
        paciente_id, servicio_id, fecha, hora,
        canal_solicitud, telefono_contacto, correo_contacto, estado
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'Programada')
      RETURNING id
    `;

    const values = [
      parseInt(paciente_id, 10),
      servicio_id ? parseInt(servicio_id, 10) : null,
      fechaNormalizada,
      hora,
      canal_solicitud,
      telefono_contacto.trim(),
      correo_contacto ? correo_contacto.trim() : null,
    ];

    try {
      const { rows: [nueva] } = await db.query(insertQuery, values);
      auditoria.detallar(res, {
        entidadId: nueva.id,
        descripcion: `Agendó la cita #${nueva.id} para el ${fechaNormalizada} a las ${hora}`,
        nuevo: `Estado: Programada · Fecha: ${fechaNormalizada} ${hora}`,
      });
    } catch (error) {
      // El mismo paciente ya tuvo una cita (aunque cancelada) en ese día y hora: restricción única de la tabla
      if (error.code === '23505') {
        return await volver({ status: 409, errores: { hora: 'El paciente ya tiene registrada una cita en este día y hora. Seleccione otra hora.' } });
      }
      throw error;
    }

    req.flash('success', 'Cita agendada correctamente.');
    res.redirect('/citas');
  } catch (error) {
    next(error);
  }
};

// Confirmar llegada del paciente ("Check-in") y avisar al médico
exports.confirmarLlegada = async (req, res, next) => {
  try {
    const { id } = req.params;

    const { rows: [antes] } = await db.query(`SELECT estado FROM citas WHERE id = $1`, [id]);
    const queryText = `
      UPDATE citas
      SET estado = 'En sala de espera',
          fecha_llegada = CURRENT_TIMESTAMP,
          medico_notificado = true
      WHERE id = $1
      RETURNING *
    `;

    const { rows } = await db.query(queryText, [id]);

    if (rows.length === 0) {
      req.flash('error', 'Cita no encontrada.');
      return res.redirect('/citas');
    }

    auditoria.detallar(res, { anterior: `Estado: ${antes ? antes.estado : '—'}`, nuevo: 'Estado: En sala de espera' });
    req.flash(
      'success',
      '¡Llegada confirmada! El paciente ha sido puesto en Sala de Espera y el médico ha recibido la notificación de disponibilidad.'
    );
    res.redirect('/citas/sala-espera');
  } catch (error) {
    next(error);
  }
};

// Vista de Sala de Espera (Monitor para Recepción y Médico)
exports.salaEspera = async (req, res, next) => {
  try {
    // Las alergias son información clínica: solo se consultan para el médico y el administrador
    const rol = req.session && req.session.usuario ? req.session.usuario.rol : '';
    const alergias = ['MEDICO', 'ADMINISTRADOR'].includes(rol) ? 'p.antecedentes_alergicos' : 'NULL';
    // Esperas de días anteriores → "No atendido / Se retiró"; aquí solo se ven las llegadas de HOY (hora RD)
    await espera.cerrarEsperasVencidas();
    const queryText = `
      SELECT c.*,
             p.id AS paciente_id,
             p.nombre AS paciente_nombre,
             p.apellido AS paciente_apellido,
             p.identificacion AS paciente_identificacion,
             p.telefono AS paciente_telefono,
             ${alergias} AS antecedentes_alergicos,
             a.nombre AS ars_nombre,
             s.nombre AS servicio_nombre,
             ${espera.MINUTOS_ESPERA('c')} AS minutos_espera
      FROM citas c
      INNER JOIN pacientes p ON c.paciente_id = p.id
      LEFT JOIN ars a ON p.ars_id = a.id
      LEFT JOIN servicios s ON c.servicio_id = s.id
      WHERE c.estado = 'En sala de espera' AND ${espera.DIA_LLEGADA_RD('c')} = ${espera.HOY_RD}
      ORDER BY c.fecha_llegada ASC
    `;

    const { rows: enEspera } = await db.query(queryText);

    res.render('citas/sala-espera', {
      enEspera,
      title: 'Sala de Espera - Pacientes Listos para Atención',
    });
  } catch (error) {
    next(error);
  }
};

// Cancelar cita
exports.cancelar = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { rows: [antes] } = await db.query(`SELECT estado, fecha, hora FROM citas WHERE id = $1`, [id]);
    await db.query(`UPDATE citas SET estado = 'Cancelada' WHERE id = $1`, [id]);
    if (antes) auditoria.detallar(res, { anterior: `Estado: ${antes.estado}`, nuevo: 'Estado: Cancelada' });
    req.flash('info', 'Cita cancelada.');
    res.redirect('/citas');
  } catch (error) {
    next(error);
  }
};

// Marcar manualmente que el paciente se retiró de la sala de espera sin ser atendido
// (recepción, secretaría o médico). Queda en Trazabilidad con el tiempo que esperó.
const VOLVER_PERMITIDO = ['/', '/citas', '/citas/sala-espera'];
exports.marcarNoAtendido = async (req, res, next) => {
  const volver = VOLVER_PERMITIDO.includes(req.body.volver) ? req.body.volver : '/citas/sala-espera';
  try {
    const id = parseInt(req.params.id, 10);
    const motivo = String(req.body.motivo || '').trim().slice(0, 200) || 'Se retiró sin ser atendido';
    const { rows: [c] } = await db.query(`
      WITH actual AS (
        SELECT c.id, ${espera.MINUTOS_ESPERA('c')} AS minutos FROM citas c
        WHERE c.id = $1 AND c.estado = 'En sala de espera' FOR UPDATE
      )
      UPDATE citas c SET estado = 'No atendido', retiro_en = CURRENT_TIMESTAMP, retiro_automatico = false, retiro_motivo = $2
      FROM actual a, pacientes p
      WHERE c.id = a.id AND p.id = c.paciente_id
      RETURNING c.id, p.nombre || ' ' || p.apellido AS paciente, a.minutos`, [id, motivo]);

    if (!c) {
      req.flash('error', 'Esa cita ya no está en sala de espera.');
      return res.redirect(volver);
    }
    auditoria.detallar(res, {
      descripcion: `Marcó que ${c.paciente} se retiró sin ser atendido (cita #${c.id})`,
      motivo,
      anterior: `Estado: En sala de espera · Espera: ${formatearEspera(c.minutos)}`,
      nuevo: `Estado: ${espera.ESTADO_TEXTO}`,
    });
    req.flash('info', `${c.paciente} quedó como "${espera.ESTADO_TEXTO}" después de ${formatearEspera(c.minutos)} de espera.`);
    return res.redirect(volver);
  } catch (error) {
    next(error);
  }
};

// POST /api/citas/cerrar-esperas (Cloud Scheduler, 11:59 p. m. hora RD) — protegido con el token de tareas programadas
exports.cerrarEsperasProgramado = async (req, res) => {
  const crypto = require('crypto');
  const esperado = process.env.BACKUP_CRON_TOKEN || '';
  const recibido = String(req.get('x-respaldo-token') || '');
  const valido = esperado.length >= 32 && recibido.length === esperado.length
    && crypto.timingSafeEqual(Buffer.from(recibido), Buffer.from(esperado));
  if (!valido) return res.status(404).json({ error: 'No encontrado' });
  try {
    // A las 11:59 p. m. todavía es "hoy": se cierran las llegadas de hoy y de días anteriores
    const cerradas = await espera.cerrarEsperasVencidas({ incluirHoy: true });
    return res.json({ ok: true, cerradas: cerradas.length });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message });
  }
};

