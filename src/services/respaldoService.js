/**
 * Respaldo (backup) de la base de datos PostgreSQL en formato .sql.
 *
 * - Generar: pg_dump en texto plano (estructura + datos), con DROP ... IF EXISTS para que se pueda
 *   restaurar con psql sobre una base existente:  psql -d consultorio_san_rafael -f backup.sql
 *   La tabla de sesiones abiertas (sesiones_usuario) no se incluye: es temporal y contiene cookies de sesión.
 * - Guardar: en Google Cloud Storage si BACKUP_BUCKET está configurado (producción); si no, en una carpeta
 *   local (desarrollo). El automático diario conserva solo los últimos 7.
 * - Restaurar: psql en UNA sola transacción (si algo falla no cambia nada). Antes se hace un respaldo de
 *   seguridad, y la bitácora de Trazabilidad y el historial de respaldos se conservan completos aunque se
 *   restaure una copia más vieja (no se puede borrar la evidencia restaurando un backup anterior).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const { Readable, Transform } = require('stream');
const db = require('../config/db');

const TZ_RD = 'America/Santo_Domingo';
const CONSERVAR_AUTOMATICOS = 7;
const BUCKET = process.env.BACKUP_BUCKET || '';
const DIR_LOCAL = process.env.BACKUP_DIR || path.join(process.cwd(), 'respaldos-locales');
const CARPETAS = { MANUAL: 'manual', AUTOMATICO: 'automatico', PRE_RESTAURACION: 'pre-restauracion' };

// ---------------------------------------------------------------------------
// Herramientas de PostgreSQL (pg_dump / psql)
// ---------------------------------------------------------------------------
function localizarBinario(nombre) {
  const candidatos = [
    process.env.PG_BIN_DIR,
    '/usr/libexec/postgresql16', '/usr/libexec/postgresql17', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin',
    '/Applications/Postgres.app/Contents/Versions/latest/bin',
  ];
  try {
    const versiones = fs.readdirSync('/Library/PostgreSQL').sort((a, b) => Number(b) - Number(a));
    candidatos.push(...versiones.map((v) => `/Library/PostgreSQL/${v}/bin`));
  } catch (_) { /* no es macOS con el instalador oficial */ }
  for (const dir of candidatos.filter(Boolean)) {
    const ruta = path.join(dir, nombre);
    try { fs.accessSync(ruta, fs.constants.X_OK); return ruta; } catch (_) { /* siguiente */ }
  }
  return null;
}

function entornoConexion(extra = {}) {
  return {
    ...process.env,
    PGHOST: process.env.DB_HOST || 'localhost',
    PGPORT: String(process.env.DB_PORT || 5432),
    PGUSER: process.env.DB_USER || 'postgres',
    PGPASSWORD: process.env.DB_PASSWORD || 'postgres',
    PGDATABASE: process.env.DB_NAME || 'consultorio_san_rafael',
    PGCONNECT_TIMEOUT: '15',
    ...extra,
  };
}

// Ejecuta un programa y devuelve { codigo, stderr }; stdout se entrega a `alSalir` si se indica
function ejecutar(binario, args, { env, stdoutA } = {}) {
  return new Promise((resolve, reject) => {
    const hijo = spawn(binario, args, { env, stdio: ['ignore', stdoutA ? 'pipe' : 'ignore', 'pipe'] });
    let stderr = '';
    hijo.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-8000); });
    hijo.on('error', reject);
    const fin = new Promise((res) => hijo.on('close', (codigo) => res(codigo)));
    const flujo = stdoutA ? pipeline(hijo.stdout, ...stdoutA) : Promise.resolve();
    Promise.all([fin, flujo]).then(([codigo]) => resolve({ codigo, stderr })).catch(reject);
  });
}

function estado() {
  const pgDump = localizarBinario('pg_dump');
  const psql = localizarBinario('psql');
  return {
    pgDump,
    psql,
    disponible: Boolean(pgDump && psql),
    almacenamiento: BUCKET ? `Google Cloud Storage (gs://${BUCKET})` : `Carpeta local del servidor (${DIR_LOCAL})`,
    enNube: Boolean(BUCKET),
    automaticoConfigurado: Boolean(process.env.BACKUP_CRON_TOKEN),
    conservarAutomaticos: CONSERVAR_AUTOMATICOS,
  };
}

// backup_consultorio_san_rafael_2026-12-07_2130.sql (hora de República Dominicana)
function nombreArchivo(fecha = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ_RD, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(fecha).map((x) => [x.type, x.value]));
  return `backup_consultorio_san_rafael_${p.year}-${p.month}-${p.day}_${p.hour}${p.minute}.sql`;
}

// ---------------------------------------------------------------------------
// Almacenamiento: Google Cloud Storage (API REST con la cuenta de servicio de Cloud Run) o carpeta local
// ---------------------------------------------------------------------------
let tokenCache = { valor: null, expira: 0 };
async function tokenGcs() {
  if (tokenCache.valor && Date.now() < tokenCache.expira) return tokenCache.valor;
  const r = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
    headers: { 'Metadata-Flavor': 'Google' },
  });
  if (!r.ok) throw new Error(`No se pudo obtener credencial de Cloud Storage (HTTP ${r.status})`);
  const j = await r.json();
  tokenCache = { valor: j.access_token, expira: Date.now() + (j.expires_in - 60) * 1000 };
  return tokenCache.valor;
}

const almacen = {
  async guardar(rutaTmp, objeto) {
    if (BUCKET) {
      const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(BUCKET)}/o?uploadType=media&name=${encodeURIComponent(objeto)}`;
      const r = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await tokenGcs()}`, 'Content-Type': 'application/sql' },
        body: await fs.promises.readFile(rutaTmp),
      });
      if (!r.ok) throw new Error(`Cloud Storage rechazó el archivo (HTTP ${r.status}): ${(await r.text()).slice(0, 200)}`);
      return `gs://${BUCKET}/${objeto}`;
    }
    const destino = path.join(DIR_LOCAL, objeto);
    await fs.promises.mkdir(path.dirname(destino), { recursive: true });
    await fs.promises.copyFile(rutaTmp, destino);
    return `local:${destino}`;
  },

  async abrir(ubicacion) {
    if (ubicacion.startsWith('gs://')) {
      const [, bucket, ...resto] = ubicacion.replace('gs://', '/').split('/');
      const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(resto.join('/'))}?alt=media`;
      const r = await fetch(url, { headers: { Authorization: `Bearer ${await tokenGcs()}` } });
      if (!r.ok) throw new Error(`El archivo ya no está en Cloud Storage (HTTP ${r.status})`);
      return Readable.fromWeb(r.body);
    }
    const ruta = ubicacion.replace(/^local:/, '');
    await fs.promises.access(ruta);
    return fs.createReadStream(ruta);
  },

  async borrar(ubicacion) {
    if (ubicacion.startsWith('gs://')) {
      const [, bucket, ...resto] = ubicacion.replace('gs://', '/').split('/');
      const r = await fetch(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(resto.join('/'))}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${await tokenGcs()}` },
      });
      if (!r.ok && r.status !== 404) throw new Error(`No se pudo borrar ${ubicacion} (HTTP ${r.status})`);
      return;
    }
    await fs.promises.rm(ubicacion.replace(/^local:/, ''), { force: true });
  },
};

// ---------------------------------------------------------------------------
// Generar respaldo
// ---------------------------------------------------------------------------
let ocupado = false; // una sola operación de respaldo/restauración a la vez por instancia

async function generarArchivo(rutaDestino, { tipo, usuarioNombre }) {
  const pgDump = localizarBinario('pg_dump');
  if (!pgDump) throw new Error('pg_dump no está instalado en el servidor (paquete postgresql-client).');

  const hash = crypto.createHash('sha256');
  let tamano = 0;
  let cola = '';
  const medir = new Transform({
    transform(trozo, _enc, cb) {
      hash.update(trozo);
      tamano += trozo.length;
      cola = (cola + trozo.toString('utf8')).slice(-300);
      cb(null, trozo);
    },
  });

  const encabezado = [
    '--',
    '-- Respaldo de la base de datos del Consultorio Médico San Rafael',
    `-- Generado: ${new Date().toLocaleString('es-DO', { timeZone: TZ_RD, dateStyle: 'long', timeStyle: 'medium' })} (hora de República Dominicana)`,
    `-- Tipo: ${tipo}${usuarioNombre ? ` · Usuario: ${usuarioNombre}` : ''}`,
    '-- Restaurar con:  psql -d consultorio_san_rafael -v ON_ERROR_STOP=1 --single-transaction -f este_archivo.sql',
    '-- (incluye DROP ... IF EXISTS: reemplaza las tablas existentes por las del respaldo)',
    '--',
    '',
  ].join('\n');

  const salida = fs.createWriteStream(rutaDestino);
  await new Promise((res, rej) => salida.write(encabezado, (e) => (e ? rej(e) : res())));
  hash.update(encabezado);
  tamano += Buffer.byteLength(encabezado);

  const { codigo, stderr } = await ejecutar(pgDump, [
    '--format=plain', '--clean', '--if-exists', '--no-owner', '--no-privileges', '--encoding=UTF8',
    '--exclude-table=sesiones_usuario',
  ], { env: entornoConexion(), stdoutA: [medir, salida] });

  if (codigo !== 0) throw new Error(`pg_dump terminó con error (${codigo}): ${stderr.trim().split('\n').slice(-3).join(' | ')}`);
  if (!cola.includes('PostgreSQL database dump complete')) throw new Error('El respaldo quedó incompleto (no termina con "PostgreSQL database dump complete").');
  return { tamano, sha256: hash.digest('hex') };
}

/**
 * Crea un respaldo completo, lo guarda y lo registra en el historial.
 * @returns fila de `respaldos` (estado EXITO o ERROR)
 */
async function crearRespaldo({ tipo = 'MANUAL', usuario = null, ip = null, interno = false } = {}) {
  if (ocupado && !interno) throw new Error('Ya hay un respaldo o una restauración en curso. Intente de nuevo en un momento.');
  if (!interno) ocupado = true;
  const inicio = Date.now();
  const archivo = nombreArchivo();
  const { rows: [fila] } = await db.query(
    `INSERT INTO respaldos (tipo, usuario_id, usuario_nombre, archivo, estado, ip) VALUES ($1, $2, $3, $4, 'EN_CURSO', $5) RETURNING id`,
    [tipo, usuario && usuario.id ? usuario.id : null, usuario ? usuario.nombre : 'Sistema (automático)', archivo, ip]
  );
  const tmp = path.join(os.tmpdir(), `respaldo-${fila.id}-${crypto.randomBytes(4).toString('hex')}.sql`);
  try {
    const { tamano, sha256 } = await generarArchivo(tmp, { tipo, usuarioNombre: usuario && usuario.nombre });
    const ubicacion = await almacen.guardar(tmp, `${CARPETAS[tipo] || 'otros'}/${fila.id}_${archivo}`);
    const { rows: [ok] } = await db.query(
      `UPDATE respaldos SET estado = 'EXITO', tamano_bytes = $2, sha256 = $3, ubicacion = $4, disponible = true, duracion_ms = $5
       WHERE id = $1 RETURNING *`,
      [fila.id, tamano, sha256, ubicacion, Date.now() - inicio]
    );
    return ok;
  } catch (error) {
    console.error('[RESPALDO] Error:', error.message);
    const { rows: [mal] } = await db.query(
      `UPDATE respaldos SET estado = 'ERROR', error = $2, duracion_ms = $3 WHERE id = $1 RETURNING *`,
      [fila.id, String(error.message).slice(0, 1000), Date.now() - inicio]
    );
    return mal;
  } finally {
    fs.promises.rm(tmp, { force: true }).catch(() => {});
    if (!interno) ocupado = false;
  }
}

// Conserva solo los últimos 7 respaldos automáticos (borra los archivos más viejos)
async function aplicarRetencion() {
  const { rows } = await db.query(
    `SELECT id, ubicacion FROM respaldos WHERE tipo = 'AUTOMATICO' AND estado = 'EXITO' AND disponible = true
     ORDER BY fecha DESC, id DESC OFFSET $1`,
    [CONSERVAR_AUTOMATICOS]
  );
  for (const r of rows) {
    try {
      await almacen.borrar(r.ubicacion);
      await db.query(`UPDATE respaldos SET disponible = false WHERE id = $1`, [r.id]);
    } catch (error) {
      console.error(`[RESPALDO] Retención: no se pudo borrar el respaldo #${r.id}:`, error.message);
    }
  }
  return rows.length;
}

async function abrirDescarga(respaldo) {
  return almacen.abrir(respaldo.ubicacion);
}

// ---------------------------------------------------------------------------
// Restaurar
// ---------------------------------------------------------------------------
async function sha256Archivo(ruta) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(ruta), hash);
  return hash.digest('hex');
}

// Busca el respaldo del historial con ese contenido exacto (solo se restauran respaldos del sistema sin modificar)
async function buscarPorHash(sha256) {
  const { rows } = await db.query(
    `SELECT * FROM respaldos WHERE sha256 = $1 AND estado = 'EXITO' AND tipo <> 'RESTAURACION' ORDER BY id DESC LIMIT 1`,
    [sha256]
  );
  return rows[0] || null;
}

// Copia de tablas que deben sobrevivir a la restauración (como JSON generado por PostgreSQL: fechas exactas)
async function fotografiar(tabla) {
  const { rows: [r] } = await db.query(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.id), '[]'::jsonb) AS filas FROM ${tabla} t`);
  return r.filas;
}

async function columnas(tabla) {
  const { rows } = await db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
    [tabla]
  );
  return rows.map((r) => r.column_name);
}

// Reinserta filas fotografiadas; usuario_id queda vacío si ese usuario no existe en la copia restaurada
async function reponer(tabla, filas, { actualizar }) {
  if (!filas.length) return;
  const cols = await columnas(tabla);
  const sel = cols.map((c) => (c === 'usuario_id'
    ? `CASE WHEN EXISTS (SELECT 1 FROM usuarios u WHERE u.id = r.usuario_id) THEN r.usuario_id END`
    : `r.${c}`)).join(', ');
  const conflicto = actualizar
    ? `ON CONFLICT (id) DO UPDATE SET ${cols.filter((c) => c !== 'id').map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`
    : 'ON CONFLICT (id) DO NOTHING';
  for (let i = 0; i < filas.length; i += 1000) {
    await db.query(
      `INSERT INTO ${tabla} (${cols.join(', ')}) SELECT ${sel} FROM jsonb_populate_recordset(NULL::${tabla}, $1::jsonb) r ${conflicto}`,
      [JSON.stringify(filas.slice(i, i + 1000))]
    );
  }
  await db.query(`SELECT setval(pg_get_serial_sequence('${tabla}', 'id'), GREATEST((SELECT MAX(id) FROM ${tabla}), 1))`);
}

/**
 * Restaura un archivo .sql generado por el sistema.
 * @returns {{ seguridad: object, origen: object, duracion: number }}
 */
async function restaurar({ rutaArchivo, origen, usuario, ip }) {
  const psql = localizarBinario('psql');
  if (!psql) throw new Error('psql no está instalado en el servidor (paquete postgresql-client).');
  if (ocupado) throw new Error('Ya hay un respaldo o una restauración en curso. Intente de nuevo en un momento.');
  ocupado = true;
  const inicio = Date.now();
  try {
    // 1. Respaldo de seguridad del estado actual (si falla, no se restaura nada)
    const seguridad = await crearRespaldo({ tipo: 'PRE_RESTAURACION', usuario, ip, interno: true });
    if (seguridad.estado !== 'EXITO') throw new Error(`No se pudo crear el respaldo de seguridad previo: ${seguridad.error}`);

    // 2. La bitácora y el historial de respaldos actuales se conservan
    const auditoriaActual = await fotografiar('auditoria');
    const respaldosActuales = await fotografiar('respaldos');

    // 3. Aplicar el .sql en una sola transacción: si falla una línea, la base queda como estaba
    const { codigo, stderr } = await ejecutar(psql, ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-f', rutaArchivo], {
      env: entornoConexion({ PGOPTIONS: '-c lock_timeout=60000' }),
    });
    if (codigo !== 0) throw new Error(`psql no pudo aplicar el respaldo (no se cambió nada): ${stderr.trim().split('\n').slice(-3).join(' | ')}`);

    // 4. Estructura al día (si el respaldo es anterior a una migración) y reposición de la evidencia
    await require('../database/migraciones').ejecutarMigraciones();
    await reponer('auditoria', auditoriaActual, { actualizar: false });
    await reponer('respaldos', respaldosActuales, { actualizar: true });

    const { rows: [registro] } = await db.query(
      `INSERT INTO respaldos (tipo, usuario_id, usuario_nombre, archivo, tamano_bytes, sha256, estado, duracion_ms, ip, restaurado_desde)
       VALUES ('RESTAURACION', $1, $2, $3, $4, $5, 'EXITO', $6, $7, $8) RETURNING *`,
      [usuario.id, usuario.nombre, origen.archivo, origen.tamano_bytes, origen.sha256, Date.now() - inicio, ip, origen.id]
    );
    return { seguridad, registro, duracion: Date.now() - inicio };
  } catch (error) {
    await db.query(
      `INSERT INTO respaldos (tipo, usuario_id, usuario_nombre, archivo, sha256, estado, error, duracion_ms, ip, restaurado_desde)
       VALUES ('RESTAURACION', $1, $2, $3, $4, 'ERROR', $5, $6, $7, $8)`,
      [usuario.id, usuario.nombre, origen && origen.archivo, origen && origen.sha256, String(error.message).slice(0, 1000), Date.now() - inicio, ip, origen && origen.id]
    ).catch(() => {});
    throw error;
  } finally {
    ocupado = false;
  }
}

module.exports = {
  estado, nombreArchivo, crearRespaldo, aplicarRetencion, abrirDescarga, sha256Archivo, buscarPorHash, restaurar,
  CONSERVAR_AUTOMATICOS,
};
