const express = require('express');
const router = express.Router();
const farmaciaController = require('../controllers/farmaciaController');
const { requiereRol } = require('../middleware/auth');

// Consultar inventario (Exclusivo Farmacia y Administrador; Médico y Secretaría bloqueados con 403)
router.get('/', (req, res) => res.redirect('/farmacia/inventario'));
router.get('/inventario', requiereRol('FARMACIA'), farmaciaController.inventario);
router.get('/inventario/ia-estimaciones', requiereRol('FARMACIA'), farmaciaController.obtenerEstimacionesIaJson);

// Catálogo de medicamentos: Farmacia (y Administrador) registra y edita medicamentos, entradas y ajustes.
// El precio solo lo fija el Administrador: el controlador lo valida aunque el campo llegue en el formulario.
router.post('/inventario', requiereRol('FARMACIA'), farmaciaController.crearMedicamento);
router.post('/inventario/:id/editar', requiereRol('FARMACIA'), farmaciaController.editarMedicamento);
router.post('/inventario/:id/ajustar', requiereRol('FARMACIA'), farmaciaController.ajustarStock);

// Precio y cobertura de ARS por medicamento: Farmacia puede verla; solo el Administrador la modifica
router.get('/inventario/:id/coberturas', requiereRol('FARMACIA'), farmaciaController.verCoberturas);
router.post('/inventario/:id/precio', requiereRol('ADMINISTRADOR'), farmaciaController.actualizarPrecio);
router.post('/inventario/:id/coberturas', requiereRol('ADMINISTRADOR'), farmaciaController.guardarCobertura);
router.post('/inventario/:id/coberturas/:coberturaId/eliminar', requiereRol('ADMINISTRADOR'), farmaciaController.eliminarCobertura);

// Dispensación de recetas y auditoría (Exclusivo FARMACIA y Administrador)
router.get('/dispensar', requiereRol('FARMACIA'), farmaciaController.colaDispensacion);
router.get('/dispensar/:id', requiereRol('FARMACIA'), farmaciaController.verRecetaDispensar);
router.get('/dispensar/:id/comprobante', requiereRol('FARMACIA'), farmaciaController.comprobanteDespacho);
router.post('/dispensar/:detalleId/entregar', requiereRol('FARMACIA'), farmaciaController.entregarItem);
router.post('/dispensar/:detalleId/no-entregar', requiereRol('FARMACIA'), farmaciaController.noEntregarItem);
router.get('/movimientos', requiereRol('FARMACIA'), farmaciaController.movimientos);

// Asistente de IA de Farmacia Interna (Chat Box conversacional)
router.get('/chat', requiereRol('FARMACIA'), farmaciaController.vistaChat);
router.post('/chat/mensaje', requiereRol('FARMACIA'), farmaciaController.procesarMensajeChat);

module.exports = router;
