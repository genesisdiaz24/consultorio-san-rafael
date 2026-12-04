const express = require('express');
const router = express.Router();
const cuentaController = require('../controllers/cuentaController');

// Seguridad de la cuenta del usuario conectado (todos los roles)
router.get('/seguridad', cuentaController.seguridad);
router.post('/seguridad/2fa/iniciar', cuentaController.iniciarActivacion);
router.get('/seguridad/2fa/configurar', cuentaController.configurar);
router.post('/seguridad/2fa/confirmar', cuentaController.confirmarActivacion);
router.post('/seguridad/2fa/codigos', cuentaController.regenerarCodigos);
router.post('/seguridad/2fa/desactivar', cuentaController.desactivar);

module.exports = router;
