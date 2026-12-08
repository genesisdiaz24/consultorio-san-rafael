/**
 * Trazabilidad del sistema: registra quién hizo qué, cuándo, desde qué IP y con qué resultado.
 *
 * - registrar(): evento explícito (inicio de sesión, verificación en 2 pasos, etc.).
 * - middleware(): registro automático de toda acción que modifica datos (POST) y de la consulta
 *   de información clínica sensible (fichas, historiales, consultas, recetas) y exportaciones.
 * Nunca guarda contraseñas, códigos ni el contenido de los formularios: solo la acción y el registro afectado.
 * Si el registro falla, la operación del usuario continúa (se informa en el log del servidor).
 */
const db = require('../config/db');

const ACCIONES = {
  INICIO_SESION: 'Inicio de sesión',
  INICIO_SESION_FALLIDO: 'Inicio de sesión fallido',
  CIERRE_SESION: 'Cierre de sesión',
  VERIFICACION_2FA: 'Verificación en 2 pasos',
  SEGURIDAD: 'Seguridad de la cuenta',
  CREAR: 'Registro',
  ACTUALIZAR: 'Modificación',
  ELIMINAR: 'Eliminación',
  ENTRADA_STOCK: 'Entrada de stock',
  AJUSTE_STOCK: 'Ajuste de stock',
  CAMBIO_PRECIO: 'Cambio de precio',
  RESPALDO_GENERAR: 'Generación de respaldo',
  RESPALDO_DESCARGAR: 'Descarga de respaldo',
  RESPALDO_RESTAURAR: 'Restauración de respaldo',
  CONSULTAR: 'Consulta de datos clínicos',
  EXPORTAR: 'Exportación',
  ACCESO_DENEGADO: 'Acceso denegado',
};

function ipDe(req) {
  return String(req.ip || (req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '').slice(0, 64);
}

const texto = (v, max) => (v === null || v === undefined || v === '' ? null : String(v).slice(0, max));

async function registrar(req, {
  usuario, accion, modulo, descripcion, entidad = null, entidadId = null, resultado = 'EXITO', estadoHttp = null,
  motivo = null, anterior = null, nuevo = null,
}) {
  const u = usuario || (req.session && req.session.usuario) || null;
  try {
    await db.pool.query(
      `INSERT INTO auditoria (usuario_id, usuario_nombre, rol, accion, modulo, descripcion, entidad, entidad_id,
                              resultado, metodo, ruta, estado_http, ip, agente, motivo, valor_anterior, valor_nuevo)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [
        u ? u.id : null, u ? u.nombre : null, u ? u.rol : null,
        accion, modulo, String(descripcion).slice(0, 1000), entidad, entidadId === null ? null : String(entidadId),
        resultado, req.method, String(req.originalUrl || '').split('?')[0].slice(0, 300), estadoHttp,
        ipDe(req), String(req.get('user-agent') || '').slice(0, 300),
        texto(motivo, 500), texto(anterior, 1000), texto(nuevo, 1000),
      ]
    );
  } catch (error) {
    console.error('[TRAZABILIDAD] No se pudo registrar el evento:', error.message);
  }
}

/**
 * Detalle del cambio que el controlador conoce y el middleware no: qué registro se creó, el motivo
 * y el valor anterior → nuevo. Se guarda junto con el evento de la ruta al terminar la respuesta.
 *   auditoria.detallar(res, { descripcion, entidadId, motivo, anterior: 'Stock: 50', nuevo: 'Stock: 48' })
 */
function detallar(res, detalle) {
  res.locals.auditoria = { ...(res.locals.auditoria || {}), ...detalle };
}

// Arma "Campo: antes" / "Campo: después" solo con los campos que cambiaron
function cambios(antes, despues, etiquetas) {
  const a = [];
  const n = [];
  const fmt = (v) => (v === null || v === undefined || v === '' ? '(vacío)' : v instanceof Date ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}` : String(v));
  for (const [campo, etiqueta] of Object.entries(etiquetas)) {
    if (!(campo in despues)) continue;
    if (fmt(antes[campo]) === fmt(despues[campo])) continue;
    a.push(`${etiqueta}: ${fmt(antes[campo])}`);
    n.push(`${etiqueta}: ${fmt(despues[campo])}`);
  }
  return { anterior: a.join(' · ') || null, nuevo: n.join(' · ') || null, hayCambios: a.length > 0 };
}

// Nombre legible de la sección para los accesos rechazados por permisos (403)
const SECCIONES = [
  [/^\/farmacia\/inventario\/\d+\/(precio|coberturas)/, 'Precios y coberturas de medicamentos'],
  [/^\/farmacia\/inventario/, 'Inventario de farmacia'],
  [/^\/farmacia\/dispensar/, 'Dispensación de recetas'],
  [/^\/farmacia\/movimientos/, 'Movimientos de stock (Kardex)'],
  [/^\/farmacia\/chat/, 'Asistente IA de farmacia'],
  [/^\/pacientes/, 'Pacientes'],
  [/^\/citas\/sala-espera/, 'Sala de espera'],
  [/^\/citas/, 'Agenda de citas'],
  [/^\/consultas\/historial/, 'Historial clínico'],
  [/^\/consultas\/recetas/, 'Recetas médicas'],
  [/^\/consultas/, 'Consultas médicas'],
  [/^\/ars\/cobrar/, 'Cobros'],
  [/^\/ars\/calcular/, 'Calculadora de copago'],
  [/^\/ars/, 'Aseguradoras (ARS)'],
  [/^\/ecf/, 'Facturación electrónica (e-CF)'],
  [/^\/pagos\/paypal/, 'Pagos PayPal'],
  [/^\/usuarios/, 'Gestión de usuarios'],
  [/^\/reportes/, 'Reportes'],
  [/^\/auditoria/, 'Trazabilidad'],
  [/^\/respaldos/, 'Respaldo de la base de datos'],
];
const seccionDe = (ruta) => (SECCIONES.find(([p]) => p.test(ruta)) || [null, ruta])[1];

// Catálogo de acciones: [método, patrón, módulo, acción, entidad, descripción]
// (en las descripciones, :1 es el primer parámetro de la ruta)
const RUTAS = [
  ['POST', /^\/pacientes\/?$/, 'Pacientes', 'CREAR', 'paciente', 'Registró un paciente'],
  ['POST', /^\/pacientes\/(\d+)$/, 'Pacientes', 'ACTUALIZAR', 'paciente', 'Modificó la ficha del paciente #:1'],
  ['POST', /^\/citas\/?$/, 'Citas', 'CREAR', 'cita', 'Agendó una cita'],
  ['POST', /^\/citas\/(\d+)\/confirmar-llegada$/, 'Citas', 'ACTUALIZAR', 'cita', 'Confirmó la llegada de la cita #:1'],
  ['POST', /^\/citas\/(\d+)\/cancelar$/, 'Citas', 'ACTUALIZAR', 'cita', 'Canceló la cita #:1'],
  ['POST', /^\/citas\/(\d+)\/no-atendido$/, 'Citas', 'ACTUALIZAR', 'cita', 'Marcó la cita #:1 como No atendido / Se retiró'],
  ['POST', /^\/consultas\/?$/, 'Consultas', 'CREAR', 'consulta', 'Registró una consulta médica'],
  ['POST', /^\/ars\/cobrar\/(\d+)$/, 'Cobros', 'ACTUALIZAR', 'consulta', 'Registró el cobro de la consulta #:1'],
  ['POST', /^\/ars\/cobrar\/(\d+)\/liquidar$/, 'Cobros', 'ACTUALIZAR', 'consulta', 'Recalculó la liquidación de la consulta #:1'],
  ['POST', /^\/ars\/?$/, 'ARS', 'CREAR', 'ars', 'Registró una aseguradora (ARS)'],
  ['POST', /^\/ars\/(\d+)\/editar$/, 'ARS', 'ACTUALIZAR', 'ars', 'Modificó la ARS #:1'],
  ['POST', /^\/ars\/(\d+)\/estado$/, 'ARS', 'ACTUALIZAR', 'ars', 'Activó o desactivó la ARS #:1'],
  ['POST', /^\/ars\/(\d+)\/tarifas$/, 'ARS', 'ACTUALIZAR', 'ars', 'Guardó una tarifa de la ARS #:1'],
  ['POST', /^\/ars\/(\d+)\/tarifas\/(\d+)\/eliminar$/, 'ARS', 'ELIMINAR', 'ars', 'Eliminó la tarifa #:2 de la ARS #:1'],
  ['POST', /^\/ecf\/verificar-conexion$/, 'Facturación e-CF', 'CONSULTAR', null, 'Verificó la conexión con IMECF'],
  ['POST', /^\/ecf\/factura\/(\d+)\/actualizar-liquidacion$/, 'Facturación e-CF', 'ACTUALIZAR', 'consulta', 'Actualizó la liquidación de la factura #:1'],
  ['POST', /^\/ecf\/factura\/(\d+)\/registrar-cobro$/, 'Facturación e-CF', 'ACTUALIZAR', 'consulta', 'Registró el cobro de la factura #:1'],
  ['POST', /^\/ecf\/factura\/(\d+)\/emitir$/, 'Facturación e-CF', 'CREAR', 'consulta', 'Emitió un comprobante e-CF de la factura #:1'],
  ['POST', /^\/ecf\/documento\/(\d+)\/(consultar-estado|consultar-track)$/, 'Facturación e-CF', 'CONSULTAR', 'ecf', 'Consultó el estado DGII del e-CF #:1'],
  ['POST', /^\/ecf\/documento\/(\d+)\/enviar-correo$/, 'Facturación e-CF', 'ACTUALIZAR', 'ecf', 'Envió por correo el e-CF #:1'],
  ['POST', /^\/ecf\/documento\/(\d+)\/conciliar$/, 'Facturación e-CF', 'ACTUALIZAR', 'ecf', 'Concilió el e-CF #:1'],
  ['POST', /^\/pagos\/paypal\/crear-orden\/(\d+)$/, 'Pagos PayPal', 'CREAR', 'consulta', 'Creó una orden PayPal de la consulta #:1'],
  ['POST', /^\/pagos\/paypal\/capturar-orden\/(\d+)$/, 'Pagos PayPal', 'ACTUALIZAR', 'consulta', 'Capturó el pago PayPal de la consulta #:1'],
  ['POST', /^\/pagos\/paypal\/cancelar-orden\/(\d+)$/, 'Pagos PayPal', 'ACTUALIZAR', 'consulta', 'Canceló la orden PayPal de la consulta #:1'],
  ['POST', /^\/farmacia\/inventario\/?$/, 'Farmacia', 'CREAR', 'medicamento', 'Registró un medicamento'],
  ['POST', /^\/farmacia\/inventario\/(\d+)\/editar$/, 'Farmacia', 'ACTUALIZAR', 'medicamento', 'Editó el medicamento #:1'],
  ['POST', /^\/farmacia\/inventario\/(\d+)\/ajustar$/, 'Farmacia', 'AJUSTE_STOCK', 'medicamento', 'Registró un movimiento de stock del medicamento #:1'],
  ['POST', /^\/farmacia\/inventario\/(\d+)\/precio$/, 'Farmacia', 'CAMBIO_PRECIO', 'medicamento', 'Cambió el precio del medicamento #:1'],
  ['POST', /^\/farmacia\/inventario\/(\d+)\/coberturas$/, 'Farmacia', 'ACTUALIZAR', 'medicamento', 'Guardó una cobertura ARS del medicamento #:1'],
  ['POST', /^\/farmacia\/inventario\/(\d+)\/coberturas\/(\d+)\/eliminar$/, 'Farmacia', 'ELIMINAR', 'medicamento', 'Eliminó la cobertura #:2 del medicamento #:1'],
  ['POST', /^\/farmacia\/dispensar\/(\d+)\/entregar$/, 'Farmacia', 'ACTUALIZAR', 'receta_detalle', 'Entregó el medicamento recetado #:1'],
  ['POST', /^\/farmacia\/dispensar\/(\d+)\/no-entregar$/, 'Farmacia', 'ACTUALIZAR', 'receta_detalle', 'Registró como no entregado el medicamento recetado #:1'],
  ['POST', /^\/farmacia\/chat\/mensaje$/, 'Farmacia', 'CONSULTAR', null, 'Consultó al Asistente IA de farmacia'],
  ['POST', /^\/respaldos\/generar$/, 'Respaldo', 'RESPALDO_GENERAR', 'respaldo', 'Generó un respaldo de la base de datos'],
  ['GET', /^\/respaldos\/(\d+)\/descargar$/, 'Respaldo', 'RESPALDO_DESCARGAR', 'respaldo', 'Descargó el respaldo #:1'],
  ['POST', /^\/respaldos\/restaurar$/, 'Respaldo', 'RESPALDO_RESTAURAR', 'respaldo', 'Restauró la base de datos desde un respaldo'],
  ['POST', /^\/usuarios\/?$/, 'Usuarios', 'CREAR', 'usuario', 'Creó un usuario'],
  ['POST', /^\/usuarios\/(\d+)\/estado$/, 'Usuarios', 'ACTUALIZAR', 'usuario', 'Activó o desactivó el usuario #:1'],
  ['POST', /^\/usuarios\/(\d+)\/2fa\/restablecer$/, 'Usuarios', 'SEGURIDAD', 'usuario', 'Restableció la verificación en 2 pasos del usuario #:1'],
  // Consulta de información clínica sensible y exportaciones
  ['GET', /^\/pacientes\/(\d+)$/, 'Pacientes', 'CONSULTAR', 'paciente', 'Abrió la ficha del paciente #:1'],
  ['GET', /^\/consultas\/historial\/(\d+)$/, 'Consultas', 'CONSULTAR', 'paciente', 'Abrió el historial clínico del paciente #:1'],
  ['GET', /^\/consultas\/(\d+)$/, 'Consultas', 'CONSULTAR', 'consulta', 'Abrió la consulta médica #:1'],
  ['GET', /^\/consultas\/recetas\/(\d+)$/, 'Consultas', 'CONSULTAR', 'receta', 'Abrió la receta #:1'],
  ['GET', /^\/reportes\/([a-z0-9-]+)\/csv$/, 'Reportes', 'EXPORTAR', 'reporte', 'Exportó a Excel el reporte ":1"'],
];

// Rutas con registro explícito en su controlador o sin valor de auditoría
const EXCLUIDAS = /^\/(login|logout|recuperar-contrasena|restablecer-contrasena|api\/session|cuenta\/seguridad|api\/paypal\/webhook|api\/respaldos|api\/citas)/;

// Módulo por el primer segmento de la ruta (para accesos denegados y acciones no catalogadas)
const MODULOS = {
  pacientes: 'Pacientes', citas: 'Citas', consultas: 'Consultas', farmacia: 'Farmacia', ars: 'ARS',
  ecf: 'Facturación e-CF', pagos: 'Pagos PayPal', usuarios: 'Usuarios', reportes: 'Reportes', auditoria: 'Trazabilidad', respaldos: 'Respaldo',
};
const moduloDe = (ruta) => MODULOS[ruta.split('/')[1]] || 'Sistema';

// La ruta se toma al entrar: cuando la respuesta termina, req.path ya viene recortado por el sub-router
function clasificar(req, ruta) {
  for (const [metodo, patron, modulo, accion, entidad, descripcion] of RUTAS) {
    if (metodo !== req.method) continue;
    const m = ruta.match(patron);
    if (m) {
      return {
        modulo,
        accion,
        entidad,
        entidadId: m[1] && /^\d+$/.test(m[1]) ? m[1] : null,
        descripcion: descripcion.replace(/:(\d)/g, (_, i) => m[Number(i)] || ''),
      };
    }
  }
  return null;
}

function middleware(req, res, next) {
  const ruta = req.path;
  if (EXCLUIDAS.test(ruta)) return next();

  // Mensajes de error que el controlador deja para el usuario: indican que la acción fue rechazada
  const errores = [];
  if (typeof req.flash === 'function') {
    const flashOriginal = req.flash.bind(req);
    req.flash = (tipo, mensaje) => {
      if (tipo === 'error' && mensaje) errores.push(String(mensaje));
      return flashOriginal(tipo, mensaje);
    };
  }

  res.on('finish', () => {
    const usuario = req.session && req.session.usuario;
    if (!usuario) return; // sin sesión: el middleware de autenticación ya redirige al login
    const estado = res.statusCode;
    const evento = clasificar(req, ruta);

    // Accesos a pantallas o acciones no permitidas para el rol
    if (estado === 403) {
      const accionTexto = req.method === 'GET' ? 'abrir' : 'usar';
      registrar(req, {
        usuario, accion: 'ACCESO_DENEGADO', modulo: evento ? evento.modulo : moduloDe(ruta),
        descripcion: `Intentó ${accionTexto} la sección «${seccionDe(ruta)}» sin permiso (${req.method} ${ruta})`,
        resultado: 'RECHAZADO', estadoHttp: estado,
      });
      return;
    }
    const detalle = res.locals.auditoria || null;
    if (!evento) {
      // Cualquier otra modificación no catalogada también queda registrada
      if (req.method !== 'GET' && req.method !== 'HEAD' && detalle) {
        registrar(req, { usuario, accion: 'ACTUALIZAR', modulo: moduloDe(ruta), resultado: estado >= 400 ? 'ERROR' : 'EXITO', estadoHttp: estado, ...detalle });
      } else if (req.method !== 'GET' && req.method !== 'HEAD') {
        registrar(req, { usuario, accion: 'ACTUALIZAR', modulo: moduloDe(ruta), descripcion: `${req.method} ${ruta}`, resultado: estado >= 400 ? 'ERROR' : 'EXITO', estadoHttp: estado });
      }
      return;
    }
    if (req.method === 'GET' && estado >= 300) return; // la consulta no llegó a mostrarse
    let resultado = 'EXITO';
    if (detalle && detalle.omitir) return; // el controlador ya registró el evento con todo su detalle
    let descripcion = (detalle && detalle.descripcion) || evento.descripcion;
    if (estado >= 500) resultado = 'ERROR';
    else if (estado >= 400 || errores.length > 0) {
      resultado = 'RECHAZADO';
      if (errores.length > 0) descripcion += ` — ${errores[0]}`;
    }
    // Una acción rechazada no cambió nada: se conserva el motivo pero no los valores anterior/nuevo
    const extra = detalle ? { ...detalle } : {};
    delete extra.descripcion;
    if (resultado !== 'EXITO') { delete extra.anterior; delete extra.nuevo; }
    registrar(req, { usuario, ...evento, ...extra, descripcion, resultado, estadoHttp: estado });
  });
  next();
}

module.exports = { registrar, middleware, detallar, cambios, ACCIONES, RUTAS, SECCIONES };
