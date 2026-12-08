/**
 * Sala de espera: tiempo legible y con color, solo llegadas de HOY (hora RD), cierre automático de
 * esperas de días anteriores, botón "Se retiró", reporte 2.5 / Excel y trazabilidad.
 * Uso (servidor local en :3000 con BACKUP_CRON_TOKEN):  node scripts/test-sala-espera.js
 */
require('dotenv').config();
const db = require('../src/config/db');
const { formatearEspera } = require('../src/utils/espera');

const BASE = process.env.BASE || 'http://localhost:3000';
let ok = 0;
let fallas = 0;
const check = (c, m) => { if (c) ok++; else fallas++; console.log(`${c ? '✔' : '✘'} ${m}`); };

class Cliente {
  constructor() { this.jar = {}; }
  cookie() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  guardar(r) { for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.jar[kv.slice(0, i)] = kv.slice(i + 1); } }
  async get(p) { const r = await fetch(BASE + p, { headers: { Cookie: this.cookie() }, redirect: 'manual' }); this.guardar(r); return { status: r.status, html: await r.text() }; }
  async post(p, d = {}) {
    const r = await fetch(BASE + p, { method: 'POST', redirect: 'manual', headers: { Cookie: this.cookie(), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...d, _csrf: decodeURIComponent(this.jar['XSRF-TOKEN'] || '') }) });
    this.guardar(r); return { status: r.status, loc: r.headers.get('location') };
  }
  async login(u, c) { await this.get('/login'); return this.post('/login', { usuario: u, contrasena: c }); }
}
const texto = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

(async () => {
  check(formatearEspera(45) === '45 min' && formatearEspera(85) === '1 h 25 min' && formatearEspera(14364) === '9 d 23 h', 'formatearEspera: 45 min · 1 h 25 min · 9 d 23 h');

  // Datos de prueba: una espera "abandonada" de hace 10 días y tres de hoy (10 min, 45 min y 1 h 25 min)
  const { rows: pacs } = await db.query(`SELECT id, nombre, apellido FROM pacientes ORDER BY id LIMIT 4`);
  const crear = async (pac, diasAtras, minutos, hora) => (await db.query(
    `INSERT INTO citas (paciente_id, fecha, hora, canal_solicitud, telefono_contacto, estado, fecha_llegada)
     VALUES ($1, (NOW() AT TIME ZONE 'America/Santo_Domingo')::date - $2::int, $3, 'Presencial', '809-000-0000', 'En sala de espera',
             (CURRENT_TIMESTAMP - make_interval(mins => $4::int))::timestamp)
     RETURNING id`, [pac.id, diasAtras, hora, minutos])).rows[0].id;
  // La llegada de hace 10 días: hoy menos 10 días a las 09:00 RD (14 364 min ≈ 9 d 23 h, como el caso real)
  const ids = {
    viejo: await crear(pacs[0], 10, 14364, '05:01'),
    m10: await crear(pacs[1], 0, 10, '05:02'),
    m45: await crear(pacs[2], 0, 45, '05:03'),
    m85: await crear(pacs[3], 0, 85, '05:04'),
  };
  // Si alguna llegada "de hoy" cae en el día anterior (prueba cerca de medianoche), se omite esa comprobación
  const { rows: diaLleg } = await db.query(`SELECT id, (fecha_llegada::timestamptz AT TIME ZONE 'America/Santo_Domingo')::date = (NOW() AT TIME ZONE 'America/Santo_Domingo')::date AS hoy FROM citas WHERE id = ANY($1)`, [Object.values(ids)]);
  const esHoy = Object.fromEntries(diaLleg.map((r) => [r.id, r.hoy]));

  try {
    const sec = new Cliente(); await sec.login('secretaria', 'secretaria123');
    const med = new Cliente(); await med.login('medico', 'medico123');
    const farm = new Cliente(); await farm.login('farmacia', 'farmacia123');
    const adm = new Cliente(); await adm.login('admin', 'admin123');

    console.log('\n1. Sala de espera (solo hoy, formato y color)');
    let r = await sec.get('/citas/sala-espera');
    let t = texto(r.html);
    const nombre = (p) => `${p.nombre} ${p.apellido}`;
    check(!t.includes(nombre(pacs[0])) || !r.html.includes(`/citas/${ids.viejo}/no-atendido`), 'La espera de hace 10 días NO aparece');
    check(!/\d{3,} min/.test(t), 'Ya no aparecen tiempos como "14364 min"');
    if (esHoy[ids.m10]) check(/bg-success[^>]*>\s*<i[^>]*><\/i>10 min/.test(r.html), '10 min → verde');
    if (esHoy[ids.m45]) check(/bg-warning text-dark[^>]*>\s*<i[^>]*><\/i>45 min/.test(r.html), '45 min → amarillo');
    if (esHoy[ids.m85]) check(/bg-danger[^>]*>\s*<i[^>]*><\/i>1 h 25 min/.test(r.html), '1 h 25 min → rojo');
    check(r.html.includes(`/citas/${ids.m10}/no-atendido`) && t.includes('Se retiró'), 'Botón "Se retiró" visible para recepción');

    console.log('\n2. Cierre automático de la espera de hace 10 días');
    const { rows: [viejo] } = await db.query(`SELECT estado, retiro_automatico, retiro_motivo FROM citas WHERE id = $1`, [ids.viejo]);
    check(viejo.estado === 'No atendido' && viejo.retiro_automatico, `Quedó "No atendido" automáticamente (${viejo.retiro_motivo})`);
    let ev = await db.query(`SELECT usuario_nombre, descripcion, valor_anterior, valor_nuevo FROM auditoria WHERE entidad = 'cita' AND entidad_id = $1 ORDER BY id DESC LIMIT 1`, [String(ids.viejo)]);
    check(ev.rows[0] && /Sistema/.test(ev.rows[0].usuario_nombre) && /9 d 23 h/.test(ev.rows[0].valor_anterior) && /Se retiró/.test(ev.rows[0].valor_nuevo),
      `Trazabilidad del cierre: ${ev.rows[0] && ev.rows[0].valor_anterior} → ${ev.rows[0] && ev.rows[0].valor_nuevo}`);

    console.log('\n3. Panel médico');
    r = await med.get('/');
    t = texto(r.html);
    check(!/\d{3,} min/.test(t) && /Espera:/.test(t), 'Aviso amarillo con tiempo legible (sin "14364 min")');
    check(r.html.includes(`/citas/${ids.m85}/no-atendido`), 'El médico también tiene el botón "Se retiró"');

    console.log('\n4. Marcar manualmente "Se retiró sin ser atendido"');
    r = await farm.post(`/citas/${ids.m10}/no-atendido`, {});
    check(r.status === 403, 'Farmacia no puede (403)');
    r = await med.post(`/citas/${ids.m10}/no-atendido`, { volver: '/' });
    const { rows: [m10] } = await db.query(`SELECT estado, retiro_automatico FROM citas WHERE id = $1`, [ids.m10]);
    check(r.status === 302 && m10.estado === 'No atendido' && !m10.retiro_automatico, 'El médico la marca: estado "No atendido" (manual)');
    await new Promise((res) => setTimeout(res, 400)); // la bitácora se escribe al terminar la respuesta
    ev = await db.query(`SELECT usuario_nombre, descripcion, valor_anterior FROM auditoria WHERE entidad = 'cita' AND entidad_id = $1 AND resultado = 'EXITO' ORDER BY id DESC LIMIT 1`, [String(ids.m10)]);
    check(ev.rows[0] && /Morales/.test(ev.rows[0].usuario_nombre) && /Espera: 1\d min|Espera: 10 min/.test(ev.rows[0].valor_anterior), `Trazabilidad: ${ev.rows[0] && ev.rows[0].descripcion} (${ev.rows[0] && ev.rows[0].valor_anterior})`);
    r = await sec.post(`/citas/${ids.m10}/no-atendido`, {});
    check(r.status === 302, 'Marcarla de nuevo no rompe nada (avisa que ya no está en sala)');

    console.log('\n5. Reporte 2.5 y Excel');
    const desde = new Date(Date.now() - 12 * 86400000).toISOString().slice(0, 10);
    r = await sec.get(`/reportes/citas-tiempo-espera?desde=${desde}`);
    t = texto(r.html);
    check(r.status === 200 && t.includes('No atendido (cierre automático)') && t.includes('No atendido / Se retiró') && !/\b\d{3,} min/.test(t), 'Reporte: resultados legibles y sin minutos crudos');
    r = await sec.get(`/reportes/citas-tiempo-espera/csv?desde=${desde}`);
    const lineas = r.html.split('\r\n');
    check(lineas[0].includes('Tiempo en sala (minutos totales)') && lineas[0].includes('(minutos totales)'), 'Excel: columna con los minutos totales');
    check(lineas.some((l) => /1 h 2\d min,8\d/.test(l)), 'Excel: "1 h 25 min" junto a sus minutos (85)');

    console.log('\n6. Cierre programado de las 11:59 p. m.');
    r = await fetch(`${BASE}/api/citas/cerrar-esperas`, { method: 'POST', headers: { 'X-Respaldo-Token': 'x' } });
    check(r.status === 404, 'Sin token → 404');
    if (process.env.BACKUP_CRON_TOKEN) {
      r = await fetch(`${BASE}/api/citas/cerrar-esperas`, { method: 'POST', headers: { 'X-Respaldo-Token': process.env.BACKUP_CRON_TOKEN } });
      const j = await r.json();
      const { rows: quedan } = await db.query(`SELECT COUNT(*)::int n FROM citas WHERE estado = 'En sala de espera'`);
      check(j.ok && quedan[0].n === 0, `Con token cierra las esperas del día (${j.cerradas}); quedan ${quedan[0].n} en sala`);
    }
    r = await adm.get('/auditoria?modulo=Citas');
    check(texto(r.html).includes('Cierre automático de la sala de espera'), 'Los cierres aparecen en la pantalla de Trazabilidad');
  } finally {
    await db.query(`DELETE FROM citas WHERE id = ANY($1)`, [Object.values(ids)]);
  }
  console.log(`\n${ok} OK, ${fallas} fallidas`);
  process.exit(fallas ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
