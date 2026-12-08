const express = require('express');
const os = require('os');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const respaldoController = require('../controllers/respaldoController');
const { requiereRol } = require('../middleware/auth');

// Respaldo de la base de datos: exclusivo del Administrador
router.use(requiereRol('ADMINISTRADOR'));

const subida = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 300 * 1024 * 1024, files: 1, fields: 10 },
  fileFilter: (req, file, cb) => cb(null, /\.sql$/i.test(file.originalname)),
}).single('archivo');

// Restaurar reemplaza los datos: pocos intentos por cuarto de hora
const limiteRestaurar = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  skipSuccessfulRequests: true, // solo cuentan los intentos fallidos
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.status(429).json({ ok: false, mensaje: 'Demasiados intentos de restauración. Espere 15 minutos.' }),
});

router.get('/', respaldoController.index);
router.post('/generar', respaldoController.generar);
router.get('/:id/descargar', respaldoController.descargar);
router.post('/restaurar', limiteRestaurar, (req, res, next) => subida(req, res, (err) => {
  if (err) return res.status(400).json({ ok: false, mensaje: err.code === 'LIMIT_FILE_SIZE' ? 'El archivo supera 300 MB.' : `Archivo no válido: ${err.message}` });
  next();
}), respaldoController.restaurar);

module.exports = router;
