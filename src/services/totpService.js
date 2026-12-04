/**
 * Verificación en 2 pasos con códigos TOTP (RFC 6238), compatible con Google Authenticator,
 * Microsoft Authenticator, Authy y cualquier app que lea el estándar "otpauth://totp".
 *
 * - Códigos de 6 dígitos cada 30 segundos, HMAC-SHA1 (lo que espera Google Authenticator).
 * - Se acepta ±1 intervalo (±30 s) por desfase de reloj, y un código ya usado no se acepta de nuevo.
 * - La clave secreta se guarda cifrada (AES-256-GCM); los códigos de respaldo, solo como hash.
 */
const crypto = require('crypto');

const DIGITOS = 6;
const PERIODO = 30;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Codificar(buffer) {
  let bits = 0;
  let valor = 0;
  let salida = '';
  for (const byte of buffer) {
    valor = (valor << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      salida += BASE32[(valor >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) salida += BASE32[(valor << (5 - bits)) & 31];
  return salida;
}

function base32Decodificar(texto) {
  const limpio = String(texto).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let valor = 0;
  const bytes = [];
  for (const c of limpio) {
    const i = BASE32.indexOf(c);
    if (i === -1) throw new Error('Clave base32 inválida');
    valor = (valor << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bytes.push((valor >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

// Clave nueva de 160 bits (recomendado por RFC 4226) en base32
function generarSecreto() {
  return base32Codificar(crypto.randomBytes(20));
}

// Código HOTP para un contador (RFC 4226, truncamiento dinámico)
function hotp(secretoBase32, contador, digitos = DIGITOS) {
  const clave = base32Decodificar(secretoBase32);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(contador));
  const hmac = crypto.createHmac('sha1', clave).update(buf).digest();
  const desplazamiento = hmac[hmac.length - 1] & 0x0f;
  const binario = ((hmac[desplazamiento] & 0x7f) << 24) | (hmac[desplazamiento + 1] << 16) | (hmac[desplazamiento + 2] << 8) | hmac[desplazamiento + 3];
  return String(binario % 10 ** digitos).padStart(digitos, '0');
}

function pasoActual(ahoraMs = Date.now()) {
  return Math.floor(ahoraMs / 1000 / PERIODO);
}

function generarCodigo(secretoBase32, ahoraMs = Date.now()) {
  return hotp(secretoBase32, pasoActual(ahoraMs));
}

/**
 * Verifica un código. Devuelve el intervalo (paso) que coincidió, o null.
 * ultimoPaso: el último intervalo ya usado por el usuario; códigos de ese intervalo o anteriores se rechazan.
 */
function verificarCodigo(secretoBase32, codigo, { ultimoPaso = null, ventana = 1, ahoraMs = Date.now() } = {}) {
  const limpio = String(codigo || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(limpio)) return null;
  const actual = pasoActual(ahoraMs);
  for (let d = -ventana; d <= ventana; d++) {
    const paso = actual + d;
    if (ultimoPaso !== null && ultimoPaso !== undefined && paso <= Number(ultimoPaso)) continue;
    const esperado = hotp(secretoBase32, paso);
    if (crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(limpio))) return paso;
  }
  return null;
}

// Enlace que leen las apps (se convierte en el código QR)
function uriOtpauth(secretoBase32, cuenta, emisor) {
  const etiqueta = encodeURIComponent(`${emisor}:${cuenta}`);
  const params = new URLSearchParams({ secret: secretoBase32, issuer: emisor, algorithm: 'SHA1', digits: String(DIGITOS), period: String(PERIODO) });
  return `otpauth://totp/${etiqueta}?${params.toString()}`;
}

// Clave mostrada para escribirla a mano: grupos de 4 caracteres
function formatearSecreto(secretoBase32) {
  return secretoBase32.replace(/(.{4})/g, '$1 ').trim();
}

// ----- Cifrado de la clave en la base de datos (AES-256-GCM) -----
function claveCifrado() {
  const base = process.env.TOTP_ENCRYPTION_KEY || process.env.SESSION_SECRET || 'consultorio_san_rafael_seguro_clave_2026';
  return crypto.createHash('sha256').update(`totp:${base}`).digest();
}

function cifrar(texto) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', claveCifrado(), iv);
  const datos = Buffer.concat([cipher.update(String(texto), 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${datos.toString('base64')}`;
}

function descifrar(guardado) {
  const [version, iv, tag, datos] = String(guardado || '').split(':');
  if (version !== 'v1') throw new Error('Formato de clave 2FA desconocido');
  const decipher = crypto.createDecipheriv('aes-256-gcm', claveCifrado(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(datos, 'base64')), decipher.final()]).toString('utf8');
}

// ----- Códigos de respaldo (un solo uso; se guardan solo como hash) -----
function hashRespaldo(codigo) {
  return crypto.createHash('sha256').update(String(codigo).toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');
}

function generarCodigosRespaldo(cantidad = 8) {
  const alfabeto = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sin 0/O ni 1/I para evitar confusiones
  const codigos = [];
  for (let i = 0; i < cantidad; i++) {
    let c = '';
    for (let j = 0; j < 8; j++) c += alfabeto[crypto.randomInt(alfabeto.length)];
    codigos.push(`${c.slice(0, 4)}-${c.slice(4)}`);
  }
  return { codigos, hashes: codigos.map(hashRespaldo) };
}

module.exports = {
  generarSecreto,
  generarCodigo,
  verificarCodigo,
  uriOtpauth,
  formatearSecreto,
  cifrar,
  descifrar,
  generarCodigosRespaldo,
  hashRespaldo,
  hotp,
  base32Codificar,
  base32Decodificar,
  pasoActual,
  PERIODO,
};
