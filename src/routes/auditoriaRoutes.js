const express = require('express');
const router = express.Router();
const auditoriaController = require('../controllers/auditoriaController');
const { requiereRol } = require('../middleware/auth');

// Trazabilidad: solo el administrador consulta la bitácora
router.use(requiereRol('ADMINISTRADOR'));
router.get('/', auditoriaController.index);
router.get('/csv', auditoriaController.csv);

module.exports = router;
