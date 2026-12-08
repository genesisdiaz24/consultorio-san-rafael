/**
 * Módulo de Respaldo: generar, descargar, restaurar (con contraseña + 2 pasos), automático con retención,
 * trazabilidad y permisos.  Uso (servidor local en :3000):  node scripts/test-respaldos.js
 * Necesita BACKUP_CRON_TOKEN en el entorno del servidor y de la prueba para el respaldo automático.
 */
require('dotenv').config();
const db = require('../src/config/db');
const totp = require('../src/services/totpService');

const BASE = process.env.BASE || 'http://localhost:3000';
let ok = 0;
let fallas = 0;
const check = (c, m) => { if (c) ok++; else fallas++; console.log(`${c ? '✔' : '✘'} ${m}`); };

class Cliente {
  constructor() { this.jar = {}; }
  cookie() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  guardar(r) { for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.jar[kv.slice(0, i)] = kv.slice(i + 1); } }
  token() { return decodeURIComponent(this.jar['XSRF-TOKEN'] || ''); }
  async get(p) { const r = await fetch(BASE + p, { headers: { Cookie: this.cookie() }, redirect: 'manual' }); this.guardar(r); return { status: r.status, loc: r.headers.get('location'), headers: r.headers, body: Buffer.from(await r.arrayBuffer()) }; }
  async post(p, datos) {
    const r = await fetch(BASE + p, { method: 'POST', body: new URLSearchParams({ ...datos, _csrf: this.token() }), headers: { Cookie: this.cookie(), 'Content-Type': 'application/x-www-form-urlencoded' }, redirect: 'manual' });
    this.guardar(r); return { status: r.status, loc: r.headers.get('location') };
  }
  async restaurar(contenido, nombre, campos) {
    const fd = new FormData();
    fd.append('_csrf', this.token());
    for (const [k, v] of Object.entries(campos)) fd.append(k, v);
    if (contenido) fd.append('archivo', new Blob([contenido], { type: 'application/sql' }), nombre);
    const r = await fetch(`${BASE}/respaldos/restaurar`, { method: 'POST', body: fd, headers: { Cookie: this.cookie(), 'X-CSRF-Token': this.token(), Accept: 'application/json' } });
    this.guardar(r);
    return { status: r.status, json: await r.json() };
  }
  async login(u, c) { await this.get('/login'); return this.post('/login', { usuario: u, contrasena: c }); }
}
const esperarPaso = async () => { const p = totp.pasoActual(); while (totp.pasoActual() === p) await new Promise((r) => setTimeout(r, 400)); };

(async () => {
  const admin = new Cliente();
  await admin.login('admin', 'admin123');
  const farm = new Cliente();
  await farm.login('farmacia', 'farmacia123');
  const { rows: [adm] } = await db.query(`SELECT id FROM usuarios WHERE usuario = 'admin'`);

  console.log('\n1. Permisos y menú');
  let r = await farm.get('/respaldos');
  check(r.status === 403, 'Farmacia → /respaldos: 403');
  check(!(await farm.get('/')).body.toString().includes('href="/respaldos"'), 'Farmacia no ve el enlace "Respaldo" en el menú');
  r = await admin.get('/respaldos');
  const html = r.body.toString();
  check(r.status === 200 && html.includes('Respaldo de la base de datos') && html.includes('href="/respaldos"'), 'Administrador abre Respaldo y ve el enlace en el menú');

  console.log('\n2. Generar y descargar');
  r = await admin.post('/respaldos/generar', {});
  const id = Number((String(r.loc).match(/descargar=(\d+)/) || [])[1]);
  check(r.status === 302 && id > 0, `Generar backup → redirige a la descarga (#${id})`);
  const { rows: [fila] } = await db.query(`SELECT * FROM respaldos WHERE id = $1`, [id]);
  check(fila && fila.estado === 'EXITO' && /^backup_consultorio_san_rafael_\d{4}-\d{2}-\d{2}_\d{4}\.sql$/.test(fila.archivo), `Historial: éxito, nombre ${fila && fila.archivo}`);
  const horaRd = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santo_Domingo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()).replace(':', '');
  check(fila.archivo.includes(`_${horaRd}`) || fila.archivo.slice(-8, -4) <= horaRd, 'El nombre usa la hora de República Dominicana');
  r = await admin.get(`/respaldos/${id}/descargar`);
  const sql = r.body.toString('utf8');
  check(r.status === 200 && /attachment; filename="backup_consultorio_san_rafael_/.test(r.headers.get('content-disposition')), 'Descarga como archivo .sql');
  check(sql.includes('CREATE TABLE public.pacientes') && sql.includes('COPY public.pacientes') && sql.includes('DROP TABLE IF EXISTS public.pacientes'), 'Contiene estructura (CREATE TABLE), datos (COPY) y limpieza (DROP IF EXISTS)');
  check(sql.trim().endsWith('-- PostgreSQL database dump complete') || sql.includes('PostgreSQL database dump complete'), 'El dump está completo');
  check(!sql.includes('COPY public.sesiones_usuario'), 'No incluye las sesiones abiertas (cookies)');
  check(r.body.length === Number(fila.tamano_bytes), `Tamaño registrado = tamaño descargado (${r.body.length} bytes)`);

  let ev = await db.query(`SELECT accion, descripcion, ip FROM auditoria WHERE modulo = 'Respaldo' ORDER BY id DESC LIMIT 2`);
  check(ev.rows.some((e) => e.accion === 'RESPALDO_GENERAR' && e.descripcion.includes(fila.archivo)) && ev.rows.some((e) => e.accion === 'RESPALDO_DESCARGAR'), 'Trazabilidad: "Generó" y "Descargó" con nombre de archivo e IP');

  console.log('\n3. Restaurar: validaciones');
  r = await admin.restaurar(sql, fila.archivo, { contrasena: 'admin123', codigo: '123456', confirmacion: 'RESTAURAR' });
  check(r.status === 400 && /2 pasos/.test(r.json.mensaje), 'Sin verificación en 2 pasos activa → no deja restaurar');

  // Activar 2 pasos al admin para la prueba (se desactiva al final)
  await admin.post('/cuenta/seguridad/2fa/iniciar', {});
  const conf = (await admin.get('/cuenta/seguridad/2fa/configurar')).body.toString();
  const secreto = conf.match(/id="claveManual"[^>]*>\s*([A-Z2-7 ]+)\s*</)[1].replace(/\s/g, '');
  await admin.post('/cuenta/seguridad/2fa/confirmar', { codigo: totp.generarCodigo(secreto) });
  try {
    r = await admin.restaurar(sql, fila.archivo, { contrasena: 'admin123', codigo: totp.generarCodigo(secreto), confirmacion: 'si' });
    check(r.status === 400 && /RESTAURAR/.test(r.json.mensaje), 'Sin escribir RESTAURAR → rechazado');
    r = await admin.restaurar(sql, fila.archivo, { contrasena: 'mala', codigo: totp.generarCodigo(secreto), confirmacion: 'RESTAURAR' });
    check(r.status === 400 && /contraseña/i.test(r.json.mensaje), 'Contraseña incorrecta → rechazado');
    await esperarPaso();
    r = await admin.restaurar(sql, fila.archivo, { contrasena: 'admin123', codigo: '000000' === totp.generarCodigo(secreto) ? '111111' : '000000', confirmacion: 'RESTAURAR' });
    check(r.status === 400 && /código/i.test(r.json.mensaje), 'Código de 2 pasos incorrecto → rechazado');
    await esperarPaso();
    r = await admin.restaurar(sql.replace('COPY public.pacientes', '-- alterado\nCOPY public.pacientes'), fila.archivo, { contrasena: 'admin123', codigo: totp.generarCodigo(secreto), confirmacion: 'RESTAURAR' });
    check(r.status === 400 && /no coincide/.test(r.json.mensaje), 'Archivo modificado (no coincide con el historial) → rechazado');

    console.log('\n4. Restaurar de verdad');
    const { rows: [pac] } = await db.query(`SELECT id, telefono FROM pacientes ORDER BY id LIMIT 1`);
    const telPrueba = `RESP-${Date.now() % 100000}`;
    await db.query(`UPDATE pacientes SET telefono = $2 WHERE id = $1`, [pac.id, telPrueba]);
    const { rows: [{ n: audAntes }] } = await db.query(`SELECT COUNT(*)::int n FROM auditoria`);
    await esperarPaso();
    r = await admin.restaurar(sql, fila.archivo, { contrasena: 'admin123', codigo: totp.generarCodigo(secreto), confirmacion: 'RESTAURAR' });
    check(r.status === 200 && r.json.ok, `Restauración exitosa → ${r.json.mensaje}`);
    const { rows: [pac2] } = await db.query(`SELECT telefono FROM pacientes WHERE id = $1`, [pac.id]);
    check(pac2.telefono === pac.telefono && pac2.telefono !== telPrueba, `El cambio hecho después del respaldo se revirtió (${telPrueba} → ${pac2.telefono})`);
    // Si la restauración falló, devolver el teléfono original
    await db.query(`UPDATE pacientes SET telefono = $2 WHERE id = $1 AND telefono = $3`, [pac.id, pac.telefono, telPrueba]);
    const { rows: [{ n: audDespues }] } = await db.query(`SELECT COUNT(*)::int n FROM auditoria`);
    check(audDespues >= audAntes, `La bitácora no perdió eventos (${audAntes} → ${audDespues})`);
    const { rows: hist } = await db.query(`SELECT tipo, estado, restaurado_desde FROM respaldos WHERE id > $1 ORDER BY id`, [id]);
    check(hist.some((h) => h.tipo === 'PRE_RESTAURACION' && h.estado === 'EXITO') && hist.some((h) => h.tipo === 'RESTAURACION' && h.estado === 'EXITO' && h.restaurado_desde === id),
      'Historial: respaldo de seguridad previo + restauración (desde el respaldo correcto)');
    ev = await db.query(`SELECT descripcion, motivo, usuario_nombre, ip FROM auditoria WHERE accion = 'RESPALDO_RESTAURAR' AND resultado = 'EXITO' ORDER BY id DESC LIMIT 1`);
    check(ev.rows[0] && ev.rows[0].descripcion.includes(fila.archivo) && /seguridad previo/.test(ev.rows[0].motivo) && ev.rows[0].ip, `Trazabilidad: restauración con usuario e IP → ${ev.rows[0] && ev.rows[0].descripcion}`);
    const rech = await db.query(`SELECT COUNT(*)::int n FROM auditoria WHERE accion = 'RESPALDO_RESTAURAR' AND resultado = 'RECHAZADO' AND fecha > NOW() - INTERVAL '10 minutes'`);
    check(rech.rows[0].n >= 4, `Los intentos rechazados también quedaron en Trazabilidad (${rech.rows[0].n})`);
    check((await admin.get('/respaldos')).status === 200, 'La sesión del administrador sigue activa después de restaurar');
  } finally {
    await esperarPaso();
    await admin.post('/cuenta/seguridad/2fa/desactivar', { contrasena: 'admin123', codigo: totp.generarCodigo(secreto) });
    const { rows: [a] } = await db.query(`SELECT totp_activo FROM usuarios WHERE id = $1`, [adm.id]);
    check(!a.totp_activo, '2 pasos del administrador desactivado de nuevo');
  }

  console.log('\n5. Respaldo automático diario y retención de 7');
  r = await fetch(`${BASE}/api/respaldos/automatico`, { method: 'POST', headers: { 'X-Respaldo-Token': 'incorrecto' } });
  check(r.status === 404, 'Sin token correcto → 404');
  if (process.env.BACKUP_CRON_TOKEN) {
    for (let i = 0; i < 9; i++) {
      r = await fetch(`${BASE}/api/respaldos/automatico`, { method: 'POST', headers: { 'X-Respaldo-Token': process.env.BACKUP_CRON_TOKEN } });
    }
    const j = await r.json();
    check(r.status === 200 && j.ok, `Automático con token → ${j.archivo}`);
    const { rows: [{ n }] } = await db.query(`SELECT COUNT(*)::int n FROM respaldos WHERE tipo = 'AUTOMATICO' AND estado = 'EXITO' AND disponible`);
    check(n === 7, `Se conservan solo los últimos 7 automáticos (${n})`);
    ev = await db.query(`SELECT usuario_nombre, descripcion FROM auditoria WHERE accion = 'RESPALDO_GENERAR' ORDER BY id DESC LIMIT 1`);
    check(/automático/.test(ev.rows[0].usuario_nombre) && /eliminaron/.test(ev.rows[0].descripcion), `Trazabilidad del automático → ${ev.rows[0].descripcion.slice(0, 120)}`);
  } else {
    console.log('(BACKUP_CRON_TOKEN no definido: se omite la prueba del automático)');
  }

  console.log(`\n${ok} OK, ${fallas} fallidas`);
  process.exit(fallas ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
