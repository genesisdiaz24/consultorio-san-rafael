const db = require('../config/db');
const farmaciaIaService = require('../services/farmaciaIaService');
const farmaciaChatService = require('../services/farmaciaChatService');
const cobertura = require('../services/coberturaFarmaciaService');
const { normalizarFecha, hoyRD } = require('../utils/fechas');
const auditoria = require('../services/auditoriaService');

// Vista del Inventario de Medicamentos con Estimación de Demanda IA y Sugerencias de Reposición
exports.inventario = async (req, res, next) => {
  try {
    const { q, estado } = req.query;
    let queryText = `
      SELECT *,
        CASE
          WHEN stock_actual <= 0 THEN 'Agotado'
          WHEN stock_actual <= stock_minimo THEN 'Stock Bajo'
          ELSE 'Disponible'
        END AS estado_stock,
        (fecha_vencimiento - (NOW() AT TIME ZONE 'America/Santo_Domingo')::date) AS dias_para_vencer
      FROM medicamentos
      WHERE activo = true
    `;
    // Se cargan todos los medicamentos activos: la búsqueda y el estado se filtran en el navegador
    // mientras se escribe (?q= y ?estado= solo dejan el filtro preseleccionado).
    const params = [];
    queryText += ` ORDER BY stock_actual ASC, nombre ASC`;

    const { rows: medicamentos } = await db.query(queryText, params);

    // El análisis de IA NO se ejecuta al cargar la página. Permanece en espera hasta que el usuario presione "Consultar IA"
    const analisisIa = null;

    res.render('farmacia/inventario', {
      medicamentos,
      puedeEditarPrecio: esAdmin(req),
      motivosAjuste: MOTIVOS_AJUSTE,
      presentaciones: PRESENTACIONES,
      analisisIa,
      q: q || '',
      estado: estado || '',
      title: 'Inventario de Farmacia Interna',
    });
  } catch (error) {
    next(error);
  }
};

// Endpoint JSON para consultar el análisis de demanda y sugerencias de la IA
exports.obtenerEstimacionesIaJson = async (req, res) => {
  try {
    const ventanaDias = parseInt(req.query.dias, 10) || 30;
    const analisisIa = await farmaciaIaService.obtenerEstimacionDemandaInventario({ ventanaDias });
    return res.json({
      success: true,
      ...analisisIa,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: 'Error al calcular estimación de demanda con IA: ' + error.message,
    });
  }
};

// ============================================================================
// CATÁLOGO E INVENTARIO
// Permisos: Farmacia y Administrador ven el inventario, registran medicamentos, entradas y ajustes.
// El precio lo fija y lo cambia SOLO el Administrador (validado aquí, no solo ocultando el campo).
// Todo cambio queda en Trazabilidad con usuario, motivo y valor anterior → nuevo.
// ============================================================================

const esAdmin = (req) => req.session.usuario && req.session.usuario.rol === 'ADMINISTRADOR';
const dinero = (n) => `RD$ ${Number(n || 0).toFixed(2)}`;
const fechaIso = (v) => (v ? (v instanceof Date ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}` : String(v).slice(0, 10)) : null);

// Motivos de un ajuste de stock (obligatorio). Vencido y dañado siempre restan unidades.
const MOTIVOS_AJUSTE = {
  VENCIDO: { texto: 'Vencido', sentido: 'DISMINUIR' },
  DANADO: { texto: 'Dañado', sentido: 'DISMINUIR' },
  CONTEO_FISICO: { texto: 'Conteo físico', sentido: null },
  DEVOLUCION: { texto: 'Devolución', sentido: null },
  OTRO: { texto: 'Otro', sentido: null },
};
exports.MOTIVOS_AJUSTE = MOTIVOS_AJUSTE;

const PRESENTACIONES = ['Tabletas', 'Cápsulas', 'Jarabe', 'Ampollas', 'Suspensión', 'Gotas', 'Crema / Ungüento', 'Inhalador'];

// Lee un precio del formulario: undefined si no se envió, NaN si es inválido
function leerPrecio(valor) {
  if (valor === undefined || valor === null || String(valor).trim() === '') return undefined;
  const n = Number(valor);
  return Number.isFinite(n) && n >= 0 ? cobertura.redondear2(n) : NaN;
}

// Crear nuevo medicamento en el catálogo (Farmacia y Administrador)
exports.crearMedicamento = async (req, res, next) => {
  const volver = (msg) => { req.flash('error', msg); return res.redirect('/farmacia/inventario'); };
  const client = await db.pool.connect();
  try {
    const b = req.body;
    const codigo = String(b.codigo || '').trim();
    const nombre = String(b.nombre || '').trim();
    const presentacion = String(b.presentacion || '').trim();
    const stockInicial = b.stock_actual === undefined || b.stock_actual === '' ? 0 : Number(b.stock_actual);
    const stockMinimo = b.stock_minimo === undefined || b.stock_minimo === '' ? 5 : Number(b.stock_minimo);
    const lote = String(b.lote || '').trim();

    if (!codigo || !nombre || !presentacion) return volver('Código, nombre y presentación son obligatorios.');
    if (!Number.isInteger(stockInicial) || stockInicial < 0) return volver('El stock inicial debe ser un número entero mayor o igual a 0.');
    if (!Number.isInteger(stockMinimo) || stockMinimo < 0) return volver('El stock mínimo debe ser un número entero mayor o igual a 0.');

    // Precio: solo el administrador lo fija. Si otro rol lo envía, se rechaza (no se ignora en silencio).
    let precio = leerPrecio(b.precio_unitario);
    if (Number.isNaN(precio)) return volver('El precio unitario debe ser un número mayor o igual a 0.');
    if (!esAdmin(req) && precio !== undefined && precio > 0) {
      return volver('Solo el administrador puede fijar el precio de un medicamento. Regístrelo sin precio y el administrador lo asignará.');
    }
    if (precio === undefined) precio = 0;

    // Con existencias iniciales es una entrada de stock: lote y vencimiento obligatorios
    let vencimiento = null;
    if (stockInicial > 0 || b.fecha_vencimiento) {
      vencimiento = normalizarFecha(String(b.fecha_vencimiento || ''));
      if (stockInicial > 0 && !lote) return volver('Si registra existencias iniciales, el número de lote es obligatorio.');
      if (stockInicial > 0 && !vencimiento) return volver('Si registra existencias iniciales, la fecha de vencimiento es obligatoria.');
      if (b.fecha_vencimiento && !vencimiento) return volver('La fecha de vencimiento no es válida.');
      if (vencimiento && vencimiento < hoyRD()) return volver('La fecha de vencimiento no puede ser una fecha pasada.');
    }

    const { rows: exist } = await client.query(`SELECT id FROM medicamentos WHERE codigo = $1`, [codigo]);
    if (exist.length > 0) return volver(`Ya existe un medicamento con el código "${codigo}".`);

    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO medicamentos (codigo, nombre, principio_activo, presentacion, concentracion, stock_actual,
                                 stock_minimo, ubicacion, lote, fecha_vencimiento, precio_unitario)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [codigo, nombre, String(b.principio_activo || '').trim() || null, presentacion,
        String(b.concentracion || '').trim() || null, stockInicial, stockMinimo,
        String(b.ubicacion || '').trim() || null, lote || null, vencimiento, precio]
    );
    const medId = rows[0].id;
    if (stockInicial > 0) {
      await client.query(
        `INSERT INTO farmacia_movimientos (medicamento_id, tipo_movimiento, cantidad, stock_anterior, stock_nuevo, motivo, usuario_id, lote, lote_vencimiento)
         VALUES ($1, 'ENTRADA_STOCK', $2, 0, $2, 'Carga inicial de inventario', $3, $4, $5)`,
        [medId, stockInicial, req.session.usuario.id, lote, vencimiento]
      );
    }
    await client.query('COMMIT');

    auditoria.detallar(res, {
      entidadId: medId,
      descripcion: `Registró el medicamento ${nombre} (${codigo})`,
      nuevo: [`Stock: ${stockInicial}`, `Stock mínimo: ${stockMinimo}`, `Precio: ${dinero(precio)}`,
        lote ? `Lote: ${lote}` : null, vencimiento ? `Vence: ${vencimiento}` : null].filter(Boolean).join(' · '),
    });
    req.flash('success', `Medicamento "${nombre}" registrado en el inventario.${!esAdmin(req) ? ' El administrador debe asignarle el precio.' : ''}`);
    return res.redirect('/farmacia/inventario');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    next(error);
  } finally {
    client.release();
  }
};

// Editar datos del medicamento (Farmacia y Administrador). El precio solo lo cambia el Administrador.
exports.editarMedicamento = async (req, res, next) => {
  const volver = (msg) => { req.flash('error', msg); return res.redirect('/farmacia/inventario'); };
  try {
    const med = await cargarMedicamento(req.params.id);
    if (!med) return volver('Medicamento no encontrado.');
    const b = req.body;

    const precio = leerPrecio(b.precio_unitario);
    if (Number.isNaN(precio)) return volver('El precio unitario debe ser un número mayor o igual a 0.');
    const cambiaPrecio = precio !== undefined && precio !== cobertura.redondear2(Number(med.precio_unitario));
    if (cambiaPrecio && !esAdmin(req)) {
      // Validación en el servidor: aunque alguien envíe el campo a mano, el farmacéutico no cambia precios
      auditoria.detallar(res, { motivo: 'Intento de cambiar el precio sin ser administrador' });
      req.flash('error', 'Solo el administrador puede cambiar el precio de un medicamento.');
      return res.redirect('/farmacia/inventario');
    }

    const datos = {
      nombre: String(b.nombre || '').trim(),
      principio_activo: String(b.principio_activo || '').trim() || null,
      concentracion: String(b.concentracion || '').trim() || null,
      presentacion: String(b.presentacion || '').trim(),
      stock_minimo: Number(b.stock_minimo),
      ubicacion: String(b.ubicacion || '').trim() || null,
    };
    if (!datos.nombre || !datos.presentacion) return volver('Nombre y presentación son obligatorios.');
    if (!Number.isInteger(datos.stock_minimo) || datos.stock_minimo < 0) return volver('El stock mínimo debe ser un número entero mayor o igual a 0.');
    if (cambiaPrecio) datos.precio_unitario = precio;

    const c = auditoria.cambios(
      { ...med, precio_unitario: dinero(med.precio_unitario) },
      { ...datos, ...(cambiaPrecio ? { precio_unitario: dinero(precio) } : {}) },
      { nombre: 'Nombre', principio_activo: 'Principio activo', concentracion: 'Concentración', presentacion: 'Presentación',
        stock_minimo: 'Stock mínimo', ubicacion: 'Ubicación', precio_unitario: 'Precio' }
    );
    if (!c.hayCambios) {
      auditoria.detallar(res, { omitir: true });
      req.flash('info', `No hubo cambios en "${med.nombre}".`);
      return res.redirect('/farmacia/inventario');
    }

    const campos = Object.keys(datos);
    await db.query(
      `UPDATE medicamentos SET ${campos.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${campos.length + 1}`,
      [...campos.map((k) => datos[k]), med.id]
    );
    auditoria.detallar(res, {
      accion: cambiaPrecio ? 'CAMBIO_PRECIO' : 'ACTUALIZAR',
      descripcion: `Editó el medicamento ${datos.nombre} (${med.codigo})${cambiaPrecio ? ' incluyendo el precio' : ''}`,
      anterior: c.anterior,
      nuevo: c.nuevo,
    });
    req.flash('success', `Medicamento "${datos.nombre}" actualizado.`);
    return res.redirect('/farmacia/inventario');
  } catch (error) {
    next(error);
  }
};

// Movimiento de Stock: ENTRADA (compra/donación, con lote y vencimiento) o AJUSTE (con motivo obligatorio).
// Todo en una transacción con el medicamento bloqueado: el stock nunca queda negativo y el
// movimiento queda en el Kardex y en Trazabilidad con el usuario, el motivo y el stock antes → después.
exports.ajustarStock = async (req, res, next) => {
  const volver = (tipo, msg) => { req.flash(tipo, msg); return res.redirect('/farmacia/inventario'); };
  const { id } = req.params;
  let tipo = String(req.body.tipo || '').trim();
  if (tipo === 'SALIDA') tipo = 'AJUSTE'; // compatibilidad con el formulario anterior (salida = ajuste que resta)
  const cant = Number(req.body.cantidad);
  const lote = String(req.body.lote || '').trim();
  const comentario = String(req.body.comentario || req.body.motivo || '').trim().slice(0, 250);

  if (!['ENTRADA', 'AJUSTE'].includes(tipo)) return volver('error', 'Seleccione el tipo de movimiento.');
  if (!Number.isInteger(cant) || cant <= 0) return volver('error', 'La cantidad debe ser un número entero mayor que cero.');

  let vencimiento = null;
  let motivoTexto;
  let sentido = 'AUMENTAR';
  if (tipo === 'ENTRADA') {
    if (!lote) return volver('error', 'En una entrada el número de lote es obligatorio.');
    vencimiento = normalizarFecha(String(req.body.fecha_vencimiento || ''));
    if (!vencimiento) return volver('error', 'En una entrada la fecha de vencimiento es obligatoria (DD/MM/AAAA).');
    if (vencimiento < hoyRD()) return volver('error', 'La fecha de vencimiento del lote no puede ser una fecha pasada.');
    motivoTexto = comentario || 'Entrada de stock (compra / donación)';
  } else {
    // Ajuste: sin motivo no se guarda
    const clave = String(req.body.motivo_ajuste || (req.body.tipo === 'SALIDA' && comentario ? 'OTRO' : '')).trim();
    const motivo = MOTIVOS_AJUSTE[clave];
    if (!motivo) return volver('error', 'Seleccione el motivo del ajuste (vencido, dañado, conteo físico, devolución u otro).');
    if (clave === 'OTRO' && !comentario) return volver('error', 'Si el motivo es "Otro", escriba un comentario que lo explique.');
    sentido = motivo.sentido || String(req.body.sentido || (req.body.tipo === 'SALIDA' ? 'DISMINUIR' : '')).trim();
    if (!['AUMENTAR', 'DISMINUIR'].includes(sentido)) return volver('error', 'Indique si el ajuste aumenta o disminuye las existencias.');
    motivoTexto = comentario ? `${motivo.texto}: ${comentario}` : motivo.texto;
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM medicamentos WHERE id = $1 FOR UPDATE`, [id]);
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return volver('error', 'Medicamento no encontrado.');
    }
    const med = rows[0];
    const stockAnterior = parseInt(med.stock_actual, 10) || 0;

    if (sentido === 'DISMINUIR' && cant > stockAnterior) {
      await client.query('ROLLBACK');
      return volver('error', `No se puede registrar el ajuste: ${med.nombre} tiene ${stockAnterior} unidad(es) y quedaría en negativo.`);
    }

    const stockNuevo = sentido === 'AUMENTAR' ? stockAnterior + cant : stockAnterior - cant;
    const loteAntes = med.lote;
    const vencAntes = fechaIso(med.fecha_vencimiento);
    let reemplazar = false;

    if (tipo === 'ENTRADA') {
      // Un medicamento guarda un solo lote/vencimiento: se muestra el lote que vence primero.
      // El lote nuevo reemplaza al actual si no quedaba stock, si no había lote o si vence antes.
      reemplazar = stockAnterior === 0 || !med.lote || !vencAntes || vencimiento < vencAntes;
      await client.query(
        `UPDATE medicamentos
            SET stock_actual = $1,
                lote = CASE WHEN $3 THEN $4 ELSE lote END,
                fecha_vencimiento = CASE WHEN $3 THEN $5::date ELSE fecha_vencimiento END
          WHERE id = $2`,
        [stockNuevo, id, reemplazar, lote, vencimiento]
      );
    } else {
      await client.query(`UPDATE medicamentos SET stock_actual = $1 WHERE id = $2`, [stockNuevo, id]);
    }

    await client.query(
      `INSERT INTO farmacia_movimientos
         (medicamento_id, tipo_movimiento, cantidad, stock_anterior, stock_nuevo, motivo, usuario_id, lote, lote_vencimiento)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, tipo === 'ENTRADA' ? 'ENTRADA_STOCK' : 'AJUSTE', cant, stockAnterior, stockNuevo,
        tipo === 'ENTRADA' ? motivoTexto : `Ajuste (${sentido === 'AUMENTAR' ? '+' : '−'}${cant}): ${motivoTexto}`,
        req.session.usuario.id, tipo === 'ENTRADA' ? lote : null, vencimiento]
    );
    await client.query('COMMIT');

    const signo = sentido === 'AUMENTAR' ? '+' : '−';
    auditoria.detallar(res, {
      accion: tipo === 'ENTRADA' ? 'ENTRADA_STOCK' : 'AJUSTE_STOCK',
      descripcion: tipo === 'ENTRADA'
        ? `Entrada de stock de ${med.nombre}: +${cant} unid. (lote ${lote}, vence ${vencimiento})`
        : `Ajuste de stock de ${med.nombre}: ${signo}${cant} unid.`,
      motivo: motivoTexto,
      anterior: [`Stock: ${stockAnterior}`, reemplazar ? `Lote: ${loteAntes || '(vacío)'} (vence ${vencAntes || '—'})` : null].filter(Boolean).join(' · '),
      nuevo: [`Stock: ${stockNuevo}`, reemplazar ? `Lote: ${lote} (vence ${vencimiento})` : null].filter(Boolean).join(' · '),
    });
    return volver('success', tipo === 'ENTRADA'
      ? `Entrada registrada: +${cant} unid. de ${med.nombre} (lote ${lote}). Existencias: ${stockAnterior} → ${stockNuevo}.`
      : `Ajuste registrado (${motivoTexto}): ${signo}${cant} unid. de ${med.nombre}. Existencias: ${stockAnterior} → ${stockNuevo}.`);
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    next(error);
  } finally {
    client.release();
  }
};

// Cola de dispensación de recetas con búsqueda por paciente (nombre o cédula) y filtros
exports.colaDispensacion = async (req, res, next) => {
  try {
    const { q, estado } = req.query;
    const filtroEstado = estado || 'pendientes'; // 'pendientes', 'completadas', 'todas'

    let queryText = `
      SELECT r.id AS receta_id,
             r.codigo_receta,
             r.fecha_emision,
             c.id AS consulta_id,
             c.diagnostico_clinico,
             p.id AS paciente_id,
             p.nombre AS paciente_nombre,
             p.apellido AS paciente_apellido,
             p.identificacion AS paciente_identificacion,
             p.telefono AS paciente_telefono,
             a.nombre AS ars_nombre,
             COUNT(rd.id) AS total_items,
             COUNT(CASE WHEN rd.estado_dispensacion = 'Pendiente' THEN 1 END) AS pendientes,
             COUNT(CASE WHEN rd.estado_dispensacion = 'Entregado' THEN 1 END) AS entregados,
             COUNT(CASE WHEN rd.estado_dispensacion IN ('No entregado', 'No entregado - Sin existencias') THEN 1 END) AS no_entregados
      FROM recetas r
      INNER JOIN consultas c ON r.consulta_id = c.id
      INNER JOIN pacientes p ON r.paciente_id = p.id
      LEFT JOIN ars a ON (COALESCE(c.ars_id, p.ars_id) = a.id)
      LEFT JOIN receta_detalles rd ON rd.receta_id = r.id
      WHERE 1=1
    `;
    const params = [];
    let paramIdx = 1;

    // Búsqueda por nombre o cédula del paciente o código de receta
    if (q && q.trim() !== '') {
      params.push(`%${q.trim()}%`);
      queryText += ` AND (p.nombre ILIKE $${paramIdx} OR p.apellido ILIKE $${paramIdx} OR p.identificacion ILIKE $${paramIdx} OR r.codigo_receta ILIKE $${paramIdx})`;
      paramIdx++;
    }

    queryText += `
      GROUP BY r.id, r.codigo_receta, r.fecha_emision, c.id, c.diagnostico_clinico, p.id, p.nombre, p.apellido, p.identificacion, p.telefono, a.nombre
    `;

    if (filtroEstado === 'pendientes') {
      queryText += ` HAVING COUNT(CASE WHEN rd.estado_dispensacion = 'Pendiente' THEN 1 END) > 0`;
    } else if (filtroEstado === 'completadas') {
      queryText += ` HAVING COUNT(CASE WHEN rd.estado_dispensacion = 'Pendiente' THEN 1 END) = 0`;
    }

    queryText += ` ORDER BY (COUNT(CASE WHEN rd.estado_dispensacion = 'Pendiente' THEN 1 END) > 0) DESC, r.fecha_emision DESC LIMIT 100`;

    const { rows: recetas } = await db.query(queryText, params);

    // Contadores de resumen
    const { rows: statsRows } = await db.query(`
      SELECT 
        COUNT(DISTINCT CASE WHEN rd.estado_dispensacion = 'Pendiente' THEN r.id END) AS recetas_pendientes_count,
        COUNT(CASE WHEN rd.estado_dispensacion = 'Entregado' AND rd.fecha_dispensacion::date = CURRENT_DATE THEN 1 END) AS items_entregados_hoy,
        COUNT(CASE WHEN rd.estado_dispensacion IN ('No entregado', 'No entregado - Sin existencias') AND rd.fecha_dispensacion::date = CURRENT_DATE THEN 1 END) AS items_no_entregados_hoy
      FROM recetas r
      LEFT JOIN receta_detalles rd ON rd.receta_id = r.id
    `);
    const stats = statsRows[0] || {};

    res.render('farmacia/dispensar', {
      recetas,
      stats,
      q: q || '',
      filtroEstado,
      title: 'Dispensación de Recetas en Farmacia Interna',
    });
  } catch (error) {
    next(error);
  }
};

// Detalle de una receta para dispensación
exports.verRecetaDispensar = async (req, res, next) => {
  try {
    const { id } = req.params;

    const { rows: rRows } = await db.query(
      `SELECT r.*,
              c.id as consulta_id,
              c.diagnostico_clinico,
              p.id as paciente_id,
              p.nombre as paciente_nombre,
              p.apellido as paciente_apellido,
              p.identificacion as paciente_identificacion,
              p.telefono as paciente_telefono,
              p.correo as paciente_correo,
              a.id as ars_id,
              a.nombre as ars_nombre,
              a.codigo as ars_codigo,
              a.activo as ars_activo,
              p.numero_afiliado
       FROM recetas r
       INNER JOIN consultas c ON r.consulta_id = c.id
       INNER JOIN pacientes p ON r.paciente_id = p.id
       LEFT JOIN ars a ON p.ars_id = a.id
       WHERE r.id = $1`,
      [id]
    );

    if (rRows.length === 0) {
      req.flash('error', 'Receta no encontrada.');
      return res.redirect('/farmacia/dispensar');
    }

    const receta = rRows[0];
    const arsPaciente = receta.ars_id
      ? { id: receta.ars_id, nombre: receta.ars_nombre, codigo: receta.ars_codigo, activo: receta.ars_activo }
      : null;
    receta.tieneArsValida = cobertura.tieneArsValida(arsPaciente);

    // Detalles con stock, precio y cobertura de la ARS del paciente para cada medicamento
    const { rows: items } = await db.query(
      `SELECT rd.*,
              m.id as med_id,
              m.codigo as med_codigo,
              m.nombre as med_nombre_catalogo,
              m.stock_actual as stock_actual,
              m.precio_unitario as med_precio,
              m.presentacion as med_presentacion,
              m.concentracion as med_concentracion,
              m.ubicacion as med_ubicacion,
              m.lote as med_lote,
              m.fecha_vencimiento as med_vencimiento,
              cov.porcentaje_cobertura as cov_porcentaje
       FROM receta_detalles rd
       LEFT JOIN LATERAL (
         SELECT mm.* FROM medicamentos mm
         WHERE mm.id = rd.medicamento_id
            OR (rd.medicamento_id IS NULL AND LOWER(TRIM(mm.nombre)) = LOWER(TRIM(rd.nombre_medicamento)))
         ORDER BY (mm.id = rd.medicamento_id) DESC, mm.id ASC
         LIMIT 1
       ) m ON true
       LEFT JOIN medicamento_coberturas_ars cov
              ON cov.medicamento_id = m.id AND cov.ars_id = $2 AND cov.activo = true
       WHERE rd.receta_id = $1
       ORDER BY rd.id ASC`,
      [id, receta.ars_id || null]
    );

    // Desglose: los ítems entregados usan el monto congelado al entregar; los pendientes, el cálculo actual
    for (const it of items) {
      it.desglose =
        it.estado_dispensacion === 'Entregado' && it.cobertura_estado
          ? cobertura.desgloseDesdeDetalle(it)
          : cobertura.calcularCobertura({
              precioUnitario: it.med_precio,
              cantidad: it.cantidad_recetada,
              ars: arsPaciente,
              porcentajeCobertura: it.cov_porcentaje,
            });
    }
    const itemsCobrables = items.filter((it) => it.estado_dispensacion === 'Entregado' || it.estado_dispensacion === 'Pendiente');
    const totales = cobertura.totalizar(itemsCobrables.map((it) => it.desglose));

    // Calcular estado resumen de la receta
    const totalItems = items.length;
    const entregados = items.filter(it => it.estado_dispensacion === 'Entregado').length;
    const noEntregados = items.filter(it => it.estado_dispensacion === 'No entregado' || it.estado_dispensacion === 'No entregado - Sin existencias').length;
    const pendientes = items.filter(it => it.estado_dispensacion === 'Pendiente').length;

    res.render('farmacia/receta_dispensar', {
      receta,
      items,
      totales,
      resumen: {
        totalItems,
        entregados,
        noEntregados,
        pendientes,
        completada: pendientes === 0 && totalItems > 0
      },
      title: `Despacho de Receta: ${receta.codigo_receta}`,
    });
  } catch (error) {
    next(error);
  }
};

// Acción: Entregar medicamento (solo si hay unidades suficientes; descuenta existencias de forma atómica)
exports.entregarItem = async (req, res, next) => {
  const { detalleId } = req.params;
  const detalleIdNum = parseInt(detalleId, 10);

  if (Number.isNaN(detalleIdNum) || detalleIdNum <= 0) {
    req.flash('error', 'Identificador de ítem de receta inválido.');
    return res.redirect('/farmacia/dispensar');
  }

  const client = await db.pool.connect();
  let recetaIdRedirect = null;

  try {
    await client.query('BEGIN');

    // 1. Obtener y bloquear exclusivamente la fila de receta_detalles
    const { rows: detRows } = await client.query(
      `SELECT rd.*, 
              r.id AS receta_id, 
              r.codigo_receta,
              p.nombre AS paciente_nombre,
              p.apellido AS paciente_apellido,
              a.id AS ars_id,
              a.nombre AS ars_nombre,
              a.codigo AS ars_codigo,
              a.activo AS ars_activo
       FROM receta_detalles rd
       INNER JOIN recetas r ON rd.receta_id = r.id
       INNER JOIN pacientes p ON r.paciente_id = p.id
       LEFT JOIN ars a ON p.ars_id = a.id
       WHERE rd.id = $1
       FOR UPDATE OF rd`,
      [detalleIdNum]
    );

    if (detRows.length === 0) {
      await client.query('ROLLBACK');
      req.flash('error', 'Ítem de receta no encontrado.');
      return res.redirect('/farmacia/dispensar');
    }

    const item = detRows[0];
    recetaIdRedirect = item.receta_id;

    // 2. Si ya fue entregado, no permitir volver a entregar ni duplicar descuento
    if (item.estado_dispensacion === 'Entregado') {
      await client.query('ROLLBACK');
      req.flash(
        'info',
        `El medicamento "${item.nombre_medicamento}" ya fue entregado previamente. No se realizó ningún descuento duplicado.`
      );
      return res.redirect(`/farmacia/dispensar/${item.receta_id}`);
    }

    // 3. Localizar y bloquear el medicamento en inventario
    let med = null;
    if (item.medicamento_id) {
      const { rows: medRows } = await client.query(
        `SELECT * FROM medicamentos WHERE id = $1 FOR UPDATE`,
        [item.medicamento_id]
      );
      med = medRows[0] || null;
    }

    if (!med && item.nombre_medicamento) {
      const { rows: medByName } = await client.query(
        `SELECT * FROM medicamentos
         WHERE LOWER(TRIM(nombre)) = LOWER(TRIM($1))
         ORDER BY id ASC LIMIT 1
         FOR UPDATE`,
        [item.nombre_medicamento]
      );
      med = medByName[0] || null;
    }

    if (!med) {
      await client.query('ROLLBACK');
      req.flash(
        'error',
        `El medicamento "${item.nombre_medicamento}" no existe en el inventario interno. Si no hay existencias, debe registrarlo como "No entregado" con el motivo correspondiente.`
      );
      return res.redirect(`/farmacia/dispensar/${item.receta_id}`);
    }

    const cantidadSolicitada = parseInt(item.cantidad_recetada, 10) || 0;
    const stockAnterior = parseInt(med.stock_actual, 10) || 0;

    if (cantidadSolicitada <= 0) {
      await client.query('ROLLBACK');
      req.flash('error', 'La cantidad recetada a entregar debe ser mayor a cero.');
      return res.redirect(`/farmacia/dispensar/${item.receta_id}`);
    }

    // 4. REGLA ESTRICTA: El inventario solo se descuenta por unidades efectivamente entregadas.
    // Si no hay unidades suficientes, NO se debe descontar ni marcar como entregado lo que no se dio.
    if (stockAnterior < cantidadSolicitada) {
      await client.query('ROLLBACK');
      req.flash(
        'error',
        `Existencias insuficientes: Solo hay ${stockAnterior} unidad(es) de "${item.nombre_medicamento}" y se requieren ${cantidadSolicitada}. No se puede entregar lo que no se tiene. Márquelo como "No entregado" indicando el motivo.`
      );
      return res.redirect(`/farmacia/dispensar/${item.receta_id}`);
    }

    // 5. Descontar del inventario validando que no quede negativo
    const { rows: updateMedRows } = await client.query(
      `UPDATE medicamentos
       SET stock_actual = stock_actual - $1
       WHERE id = $2 AND stock_actual >= $1
       RETURNING stock_actual`,
      [cantidadSolicitada, med.id]
    );

    if (updateMedRows.length === 0) {
      await client.query('ROLLBACK');
      req.flash('error', 'No se pudo descontar el stock por falta de disponibilidad concurrente.');
      return res.redirect(`/farmacia/dispensar/${item.receta_id}`);
    }

    const nuevoStock = updateMedRows[0].stock_actual;

    // 6. Calcular la cobertura de la ARS del paciente para ESTE medicamento
    const arsPaciente = item.ars_id
      ? { id: item.ars_id, nombre: item.ars_nombre, codigo: item.ars_codigo, activo: item.ars_activo }
      : null;
    let porcentajeCobertura = null;
    if (cobertura.tieneArsValida(arsPaciente)) {
      const { rows: covRows } = await client.query(
        `SELECT porcentaje_cobertura FROM medicamento_coberturas_ars
         WHERE medicamento_id = $1 AND ars_id = $2 AND activo = true`,
        [med.id, arsPaciente.id]
      );
      porcentajeCobertura = covRows[0] ? covRows[0].porcentaje_cobertura : null;
    }
    const desglose = cobertura.calcularCobertura({
      precioUnitario: med.precio_unitario,
      cantidad: cantidadSolicitada,
      ars: arsPaciente,
      porcentajeCobertura,
    });
    const cubiertoArs = desglose.estado === 'CUBIERTO';
    const rd$ = (n) => 'RD$ ' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    const obsFarmacia = cubiertoArs
      ? `Entregado (${cantidadSolicitada} unid.). Total ${rd$(desglose.montoTotal)}: ${desglose.arsNombre} cubre ${desglose.porcentaje}% (${rd$(desglose.montoCubierto)}); paciente paga ${rd$(desglose.montoPaciente)}.`
      : `Entregado (${cantidadSolicitada} unid.). No cubierto${desglose.arsNombre ? ' por ' + desglose.arsNombre : ' (paciente sin ARS)'}: paciente paga el 100% (${rd$(desglose.montoPaciente)}).`;

    // 7. Actualizar el ítem y CONGELAR el desglose (no cambia si luego cambian precios o coberturas)
    await client.query(
      `UPDATE receta_detalles
       SET estado_dispensacion = 'Entregado',
           medicamento_id = $1,
           fecha_dispensacion = CURRENT_TIMESTAMP,
           observacion_farmacia = $2,
           cubierto_ars = $3,
           cobertura_utilizada = $3,
           precio_unitario = $4,
           monto_total = $5,
           porcentaje_cobertura = $6,
           monto_cubierto_ars = $7,
           monto_paciente = $8,
           ars_cobertura_id = $9,
           ars_cobertura_nombre = $10,
           cobertura_estado = $11
       WHERE id = $12`,
      [
        med.id, obsFarmacia, cubiertoArs,
        desglose.precioUnitario, desglose.montoTotal, desglose.porcentaje,
        desglose.montoCubierto, desglose.montoPaciente,
        desglose.arsId, desglose.arsNombre, desglose.estado,
        detalleIdNum,
      ]
    );

    // 8. Registrar movimiento de salida en kardex de farmacia
    await client.query(
      `INSERT INTO farmacia_movimientos (
        receta_detalle_id, medicamento_id, tipo_movimiento,
        cantidad, stock_anterior, stock_nuevo, motivo, usuario_id
      ) VALUES ($1, $2, 'SALIDA_RECETA', $3, $4, $5, $6, $7)`,
      [
        detalleIdNum,
        med.id,
        cantidadSolicitada,
        stockAnterior,
        nuevoStock,
        `Despacho receta ${item.codigo_receta || '#' + item.receta_id} (${cubiertoArs ? `Cobertura ${desglose.arsNombre} ${desglose.porcentaje}%` : 'Sin cobertura ARS'})`,
        req.session.usuario.id,
      ]
    );

    await client.query('COMMIT');
    req.flash(
      'success',
      `✔ "${item.nombre_medicamento}" entregado (${cantidadSolicitada} unid.). Stock restante: ${nuevoStock}. ` +
        (cubiertoArs
          ? `${desglose.arsNombre} cubre ${rd$(desglose.montoCubierto)}; el paciente paga ${rd$(desglose.montoPaciente)}.`
          : `No cubierto: el paciente paga ${rd$(desglose.montoPaciente)} (100%).`)
    );
    return res.redirect(`/farmacia/dispensar/${item.receta_id}`);
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('[ERROR FARMACIA - ENTREGAR ITEM]:', error.message || error);
    req.flash('error', 'No se pudo completar la entrega del medicamento por un error en el inventario.');
    return res.redirect(recetaIdRedirect ? `/farmacia/dispensar/${recetaIdRedirect}` : '/farmacia/dispensar');
  } finally {
    client.release();
  }
};

// Acción: Registrar que el medicamento NO se entregó (con motivo obligatorio y SIN descontar stock)
exports.noEntregarItem = async (req, res, next) => {
  const { detalleId } = req.params;
  const detalleIdNum = parseInt(detalleId, 10);

  if (Number.isNaN(detalleIdNum) || detalleIdNum <= 0) {
    req.flash('error', 'Identificador de ítem inválido.');
    return res.redirect('/farmacia/dispensar');
  }

  const client = await db.pool.connect();
  let recetaIdRedirect = null;

  try {
    await client.query('BEGIN');

    const motivo = (req.body.motivo || req.body.observacion || '').trim();
    if (!motivo) {
      await client.query('ROLLBACK');
      req.flash('error', 'Debe indicar el motivo por el cual no se entrega el medicamento (ej: "Sin existencia" o "Paciente lo comprará fuera").');
      return res.redirect(req.body.return_to || '/farmacia/dispensar');
    }

    // Bloquear únicamente la fila de receta_detalles
    const { rows: detRows } = await client.query(
      `SELECT rd.*, r.id AS receta_id, m.stock_actual
       FROM receta_detalles rd
       INNER JOIN recetas r ON rd.receta_id = r.id
       LEFT JOIN medicamentos m ON rd.medicamento_id = m.id
       WHERE rd.id = $1
       FOR UPDATE OF rd`,
      [detalleIdNum]
    );

    if (detRows.length === 0) {
      await client.query('ROLLBACK');
      req.flash('error', 'Ítem no encontrado.');
      return res.redirect('/farmacia/dispensar');
    }

    const item = detRows[0];
    recetaIdRedirect = item.receta_id;

    if (item.estado_dispensacion === 'Entregado') {
      await client.query('ROLLBACK');
      req.flash('warning', `El medicamento "${item.nombre_medicamento}" ya fue entregado y no puede marcarse como no entregado.`);
      return res.redirect(`/farmacia/dispensar/${item.receta_id}`);
    }

    // Actualizar detalle de receta a 'No entregado' con el motivo especificado
    await client.query(
      `UPDATE receta_detalles
       SET estado_dispensacion = 'No entregado',
           fecha_dispensacion = CURRENT_TIMESTAMP,
           observacion_farmacia = $1,
           motivo_no_entrega = $1,
           cobertura_utilizada = false
       WHERE id = $2`,
      [motivo, detalleIdNum]
    );

    const stockActualConservado = parseInt(item.stock_actual, 10) || 0;

    // Registrar incidencia en movimientos SIN descontar inventario
    await client.query(
      `INSERT INTO farmacia_movimientos (
        receta_detalle_id, medicamento_id, tipo_movimiento,
        cantidad, stock_anterior, stock_nuevo, motivo, usuario_id
      ) VALUES ($1, $2, 'NO_ENTREGADO', $3, $4, $4, $5, $6)`,
      [
        detalleIdNum,
        item.medicamento_id || null,
        item.cantidad_recetada,
        stockActualConservado,
        `No entregado: ${motivo}`,
        req.session.usuario.id,
      ]
    );

    await client.query('COMMIT');
    req.flash(
      'warning',
      `⚠️ Registrado como NO ENTREGADO: "${item.nombre_medicamento}". Motivo: "${motivo}". El inventario no fue descontado.`
    );
    return res.redirect(`/farmacia/dispensar/${item.receta_id}`);
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('[ERROR FARMACIA - NO ENTREGAR]:', error.message || error);
    req.flash('error', 'No se pudo registrar la no entrega del medicamento.');
    return res.redirect(recetaIdRedirect ? `/farmacia/dispensar/${recetaIdRedirect}` : '/farmacia/dispensar');
  } finally {
    client.release();
  }
};

// Historial y auditoría de movimientos de farmacia
exports.movimientos = async (req, res, next) => {
  try {
    // Fecha y hora en hora de RD (la base de la nube guarda en UTC); los filtros se aplican en el navegador
    const queryText = `
      SELECT fm.*,
             m.nombre as med_nombre,
             m.codigo as med_codigo,
             rd.nombre_medicamento as receta_med_nombre,
             r.codigo_receta,
             REGEXP_REPLACE(u.nombre, '\\s*\\([^)]*\\)\\s*$', '') AS usuario_nombre,
             u.rol AS usuario_rol,
             TO_CHAR(fm.fecha::timestamptz AT TIME ZONE 'America/Santo_Domingo', 'YYYY-MM-DD') AS fecha_iso,
             TO_CHAR(fm.fecha::timestamptz AT TIME ZONE 'America/Santo_Domingo', 'HH12:MI AM') AS hora_rd
      FROM farmacia_movimientos fm
      LEFT JOIN medicamentos m ON fm.medicamento_id = m.id
      LEFT JOIN receta_detalles rd ON fm.receta_detalle_id = rd.id
      LEFT JOIN recetas r ON rd.receta_id = r.id
      LEFT JOIN usuarios u ON u.id = fm.usuario_id
      ORDER BY fm.fecha DESC, fm.id DESC LIMIT 5000
    `;

    const { rows: movimientos } = await db.query(queryText);
    const medicamentosFiltro = [...new Set(movimientos.map((mv) => mv.med_nombre || mv.receta_med_nombre).filter(Boolean))].sort();

    res.render('farmacia/movimientos', {
      movimientos,
      medicamentosFiltro,
      title: 'Historial de Movimientos y Despachos de Farmacia',
    });
  } catch (error) {
    next(error);
  }
};

// Vista del Chat Box del Asistente de IA para Farmacia Interna
exports.vistaChat = async (req, res, next) => {
  try {
    // Métricas rápidas de contexto para el panel lateral del chat
    const { rows: stats } = await db.query(`
      SELECT
        (SELECT COUNT(*) FROM medicamentos WHERE activo = true) AS total_medicamentos,
        (SELECT COUNT(*) FROM medicamentos WHERE activo = true AND stock_actual <= 0) AS agotados,
        (SELECT COUNT(*) FROM medicamentos WHERE activo = true AND stock_actual > 0 AND stock_actual <= stock_minimo) AS stock_bajo,
        (SELECT COUNT(DISTINCT r.id)
         FROM recetas r
         INNER JOIN receta_detalles rd ON rd.receta_id = r.id
         WHERE rd.estado_dispensacion = 'Pendiente') AS recetas_pendientes
    `);

    res.render('farmacia/chat', {
      stats: stats[0] || {},
      title: 'Asistente IA de Farmacia Interna',
    });
  } catch (error) {
    next(error);
  }
};

// Endpoint API para procesar mensajes del chat y confirmaciones
exports.procesarMensajeChat = async (req, res) => {
  try {
    const { mensaje, accionConfirmadaId, cancelarAccionId } = req.body;
    const usuario = req.session ? req.session.usuario : {};

    const resultado = await farmaciaChatService.procesarMensaje({
      mensaje,
      usuario,
      accionConfirmadaId,
      cancelarAccionId,
    });

    if (resultado && resultado.auditoria) {
      auditoria.detallar(res, resultado.auditoria);
      delete resultado.auditoria;
    }
    return res.json(resultado);
  } catch (error) {
    console.error('[ERROR API CHAT FARMACIA]:', error);
    return res.status(500).json({
      success: false,
      respuesta: 'Ocurrió un error inesperado al procesar tu mensaje: ' + error.message,
      tipo: 'ERROR',
    });
  }
};



// ============================================================================
// COBERTURA DE ARS POR MEDICAMENTO (ver: Farmacia y Admin; editar: solo Admin)
// ============================================================================

async function cargarMedicamento(id) {
  const medId = parseInt(id, 10);
  if (Number.isNaN(medId)) return null;
  const { rows } = await db.query(`SELECT * FROM medicamentos WHERE id = $1`, [medId]);
  return rows[0] || null;
}

exports.verCoberturas = async (req, res, next) => {
  try {
    const medicamento = await cargarMedicamento(req.params.id);
    if (!medicamento) {
      req.flash('error', 'Medicamento no encontrado.');
      return res.redirect('/farmacia/inventario');
    }
    const { rows: coberturas } = await db.query(
      `SELECT c.*, a.nombre AS ars_nombre, a.codigo AS ars_codigo, a.activo AS ars_activo
       FROM medicamento_coberturas_ars c
       INNER JOIN ars a ON a.id = c.ars_id
       WHERE c.medicamento_id = $1
       ORDER BY a.nombre ASC`,
      [medicamento.id]
    );
    const { rows: arsDisponibles } = await db.query(
      `SELECT id, nombre FROM ars
       WHERE activo = true AND UPPER(COALESCE(codigo, '')) <> ALL($1::text[])
       ORDER BY nombre ASC`,
      [cobertura.CODIGOS_SIN_SEGURO]
    );
    res.render('farmacia/coberturas', {
      title: `Cobertura ARS: ${medicamento.nombre}`,
      medicamento,
      coberturas,
      arsDisponibles,
    });
  } catch (error) {
    next(error);
  }
};

exports.actualizarPrecio = async (req, res, next) => {
  try {
    const medicamento = await cargarMedicamento(req.params.id);
    if (!medicamento) {
      req.flash('error', 'Medicamento no encontrado.');
      return res.redirect('/farmacia/inventario');
    }
    const precio = Number(req.body.precio_unitario);
    if (!Number.isFinite(precio) || precio < 0) {
      req.flash('error', 'El precio unitario debe ser un número mayor o igual a 0.');
      return res.redirect(`/farmacia/inventario/${medicamento.id}/coberturas`);
    }
    await db.query(`UPDATE medicamentos SET precio_unitario = $1 WHERE id = $2`, [cobertura.redondear2(precio), medicamento.id]);
    auditoria.detallar(res, {
      descripcion: `Cambió el precio de ${medicamento.nombre} (${medicamento.codigo})`,
      anterior: `Precio: ${dinero(medicamento.precio_unitario)}`,
      nuevo: `Precio: ${dinero(precio)}`,
    });
    req.flash('success', `Precio de "${medicamento.nombre}" actualizado a RD$ ${cobertura.redondear2(precio).toFixed(2)} por unidad.`);
    return res.redirect(`/farmacia/inventario/${medicamento.id}/coberturas`);
  } catch (error) {
    next(error);
  }
};

exports.guardarCobertura = async (req, res, next) => {
  try {
    const medicamento = await cargarMedicamento(req.params.id);
    if (!medicamento) {
      req.flash('error', 'Medicamento no encontrado.');
      return res.redirect('/farmacia/inventario');
    }
    const volver = `/farmacia/inventario/${medicamento.id}/coberturas`;
    const arsId = parseInt(req.body.ars_id, 10);
    const pct = Number(req.body.porcentaje_cobertura);
    if (Number.isNaN(arsId)) {
      req.flash('error', 'Seleccione la ARS.');
      return res.redirect(volver);
    }
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
      req.flash('error', 'El porcentaje de cobertura debe ser mayor que 0 y como máximo 100.');
      return res.redirect(volver);
    }
    const { rows: arsRows } = await db.query(`SELECT id, nombre, codigo, activo FROM ars WHERE id = $1`, [arsId]);
    const ars = arsRows[0];
    if (!cobertura.tieneArsValida(ars)) {
      req.flash('error', 'La ARS seleccionada no existe, está desactivada o no es un seguro (Particular).');
      return res.redirect(volver);
    }
    await db.query(
      `INSERT INTO medicamento_coberturas_ars (medicamento_id, ars_id, porcentaje_cobertura, activo)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (medicamento_id, ars_id)
       DO UPDATE SET porcentaje_cobertura = EXCLUDED.porcentaje_cobertura, activo = true, updated_at = CURRENT_TIMESTAMP`,
      [medicamento.id, ars.id, cobertura.redondear2(pct)]
    );
    req.flash('success', `${ars.nombre} cubre ahora el ${cobertura.redondear2(pct)}% de "${medicamento.nombre}".`);
    return res.redirect(volver);
  } catch (error) {
    next(error);
  }
};

exports.eliminarCobertura = async (req, res, next) => {
  try {
    const medId = parseInt(req.params.id, 10);
    const cobId = parseInt(req.params.coberturaId, 10);
    const { rows } = await db.query(
      `DELETE FROM medicamento_coberturas_ars c
       USING ars a
       WHERE c.id = $1 AND c.medicamento_id = $2 AND a.id = c.ars_id
       RETURNING a.nombre`,
      [cobId, medId]
    );
    req.flash(rows.length ? 'success' : 'error', rows.length ? `Cobertura de ${rows[0].nombre} eliminada: el medicamento ya no está cubierto por esa ARS.` : 'Cobertura no encontrada.');
    return res.redirect(`/farmacia/inventario/${medId}/coberturas`);
  } catch (error) {
    next(error);
  }
};

// ============================================================================
// COMPROBANTE DE DESPACHO CON DESGLOSE DE COBERTURA
// ============================================================================

exports.comprobanteDespacho = async (req, res, next) => {
  try {
    const recetaId = parseInt(req.params.id, 10);
    const { rows: rRows } = await db.query(
      `SELECT r.*, p.nombre AS paciente_nombre, p.apellido AS paciente_apellido,
              p.identificacion AS paciente_identificacion, p.numero_afiliado,
              a.nombre AS ars_nombre, a.codigo AS ars_codigo, a.activo AS ars_activo, a.id AS ars_id
       FROM recetas r
       INNER JOIN pacientes p ON r.paciente_id = p.id
       LEFT JOIN ars a ON p.ars_id = a.id
       WHERE r.id = $1`,
      [recetaId]
    );
    if (rRows.length === 0) {
      req.flash('error', 'Receta no encontrada.');
      return res.redirect('/farmacia/dispensar');
    }
    const receta = rRows[0];
    receta.tieneArsValida = cobertura.tieneArsValida({ id: receta.ars_id, codigo: receta.ars_codigo, activo: receta.ars_activo });

    const { rows: items } = await db.query(
      `SELECT * FROM receta_detalles
       WHERE receta_id = $1 AND estado_dispensacion = 'Entregado'
       ORDER BY fecha_dispensacion ASC NULLS LAST, id ASC`,
      [recetaId]
    );
    for (const it of items) it.desglose = cobertura.desgloseDesdeDetalle(it);
    const totales = cobertura.totalizar(items.map((it) => it.desglose));
    const ultimaEntrega = items.reduce((max, it) => (it.fecha_dispensacion && (!max || it.fecha_dispensacion > max) ? it.fecha_dispensacion : max), null);

    res.render('farmacia/comprobante_despacho', {
      receta,
      items,
      totales,
      ultimaEntrega,
      layout: false,
    });
  } catch (error) {
    next(error);
  }
};
