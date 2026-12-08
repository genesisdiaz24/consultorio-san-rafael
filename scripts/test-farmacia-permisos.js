/**
 * Permisos de Farmacia, trazabilidad con detalle (motivo, valor anterior → nuevo) y menús por rol.
 *
 *   node scripts/test-farmacia-permisos.js                    (servidor local en :3000, usa la BD local)
 *   BASE=https://... SOLO_LECTURA=1 node scripts/test-farmacia-permisos.js   (producción: no crea datos)
 */
require('dotenv').config();

const BASE = process.env.BASE || 'http://localhost:3000';
const SOLO_LECTURA = process.env.SOLO_LECTURA === '1';
const CUENTAS = {
  ADMINISTRADOR: ['admin', 'admin123'],
  MEDICO: ['medico', 'medico123'],
  SECRETARIA: ['secretaria', 'secretaria123'],
  FARMACIA: ['farmacia', 'farmacia123'],
};

let ok = 0;
let fallas = 0;
const check = (c, m) => { if (c) ok++; else fallas++; console.log(`${c ? '✔' : '✘'} ${m}`); };

class Cliente {
  constructor() { this.jar = {}; }
  cookie() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  guardar(r) { for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.jar[kv.slice(0, i)] = kv.slice(i + 1); } }
  async get(p) { const r = await fetch(BASE + p, { headers: { Cookie: this.cookie() }, redirect: 'manual' }); this.guardar(r); return { status: r.status, loc: r.headers.get('location'), html: await r.text() }; }
  async post(p, datos) {
    const body = new URLSearchParams({ ...datos, _csrf: decodeURIComponent(this.jar['XSRF-TOKEN'] || '') });
    const r = await fetch(BASE + p, { method: 'POST', body, headers: { Cookie: this.cookie(), 'Content-Type': 'application/x-www-form-urlencoded' }, redirect: 'manual' });
    this.guardar(r);
    return { status: r.status, loc: r.headers.get('location'), html: await r.text() };
  }
  async login(u, c) { await this.get('/login'); return this.post('/login', { usuario: u, contrasena: c }); }
  // Mensaje flash que muestra la página siguiente
  async flash(destino = '/farmacia/inventario') { const r = await this.get(destino); return r.html; }
}

// Último evento de trazabilidad que coincide con el texto (leído como administrador desde la pantalla)
async function ultimoEvento(admin, texto) {
  const r = await admin.get(`/auditoria?texto=${encodeURIComponent(texto)}`);
  const fila = (r.html.split('<tbody')[1] || '').split('</tr>')[0] || '';
  return fila.replace(/<[^>]+>/g, ' ').replace(/&#34;|&quot;/g, '"').replace(/&gt;/g, '>').replace(/\s+/g, ' ');
}

(async () => {
  const c = {};
  for (const [rol, [u, p]] of Object.entries(CUENTAS)) {
    c[rol] = new Cliente();
    const r = await c[rol].login(u, p);
    if (r.loc === '/login/verificacion') {
      if (rol === 'FARMACIA' || rol === 'ADMINISTRADOR') throw new Error(`La cuenta ${u} tiene la verificación en 2 pasos activa: desactívela para correr la prueba.`);
      console.log(`(La cuenta ${u} tiene verificación en 2 pasos: se omite en esta prueba)`);
      delete c[rol];
    }
  }
  const { FARMACIA: farm, ADMINISTRADOR: admin } = c;
  // Un rol sin permiso de farmacia para comprobar el 403 (médico, o secretaría si el médico tiene 2 pasos)
  const [rolSinPermiso, med] = c.MEDICO ? ['MEDICO', c.MEDICO] : ['SECRETARIA', c.SECRETARIA];
  const nombreSinPermiso = rolSinPermiso === 'MEDICO' ? /Morales/ : /Laura/;

  console.log('\n1. El farmacéutico entra al inventario');
  let r = await farm.get('/farmacia/inventario');
  check(r.status === 200 && r.html.includes('Inventario de Farmacia Interna'), 'Farmacia abre Inventario (HTTP 200, sin 403)');
  check(r.html.includes('Nuevo Medicamento') && r.html.includes('Movimiento de Stock') && r.html.includes('abrirModalEditar'), 'Ve los botones Nuevo Medicamento, Editar y Movimiento de Stock');
  check(!/name="precio_unitario"/.test(r.html) && r.html.includes('Lo asigna el administrador'), 'NO tiene campo de precio editable (solo lectura)');
  check(r.html.includes('Precio unit.'), 'Sí ve la columna de precio');
  const htmlAdmin = (await admin.get('/farmacia/inventario')).html;
  check(/name="precio_unitario"/.test(htmlAdmin), 'El administrador sí tiene el campo de precio');

  console.log('\n2. Precio: solo el administrador (validado en el servidor)');
  const primerId = (r.html.match(/\/farmacia\/inventario\/(\d+)\/coberturas/) || [])[1];
  r = await farm.post(`/farmacia/inventario/${primerId}/precio`, { precio_unitario: '1' });
  check(r.status === 403, 'POST directo de farmacia a /precio → 403');
  let ev = await ultimoEvento(admin, `/farmacia/inventario/${primerId}/precio`);
  check(/Rechazado/.test(ev) && /Carlos/.test(ev) && /Precios y coberturas de medicamentos/.test(ev), `403 queda en Trazabilidad como "Rechazado" con usuario y sección → ${ev.slice(0, 160)}`);
  r = await med.get('/farmacia/inventario');
  check(r.status === 403, `${rolSinPermiso} → Inventario: 403`);
  ev = await ultimoEvento(admin, 'Inventario de farmacia');
  check(/Rechazado/.test(ev) && nombreSinPermiso.test(ev), `Acceso de ${rolSinPermiso} queda como Rechazado → ${ev.slice(0, 140)}`);

  if (!SOLO_LECTURA) {
    const db = require('../src/config/db');
    const cod = `TPERM-${Date.now() % 1000000}`;
    const stock = async () => (await db.query('SELECT stock_actual, precio_unitario, nombre, stock_minimo FROM medicamentos WHERE codigo = $1', [cod])).rows[0];
    try {
      console.log('\n3. Farmacia registra y edita medicamentos');
      r = await farm.post('/farmacia/inventario', { codigo: cod, nombre: 'Prueba Permisos', presentacion: 'Tabletas', stock_actual: '10', stock_minimo: '2', precio_unitario: '99' });
      check(!(await stock()), 'Farmacia NO puede fijar precio al registrar (se rechaza)');
      r = await farm.post('/farmacia/inventario', { codigo: cod, nombre: 'Prueba Permisos', presentacion: 'Tabletas', stock_actual: '10', stock_minimo: '2' });
      check(!(await stock()), 'Con stock inicial y sin lote/vencimiento NO se registra');
      r = await farm.post('/farmacia/inventario', { codigo: cod, nombre: 'Prueba Permisos', presentacion: 'Tabletas', stock_actual: '10', stock_minimo: '2', lote: 'L-PERM-1', fecha_vencimiento: '2031-06-30' });
      let m = await stock();
      check(m && m.stock_actual === 10 && Number(m.precio_unitario) === 0, 'Farmacia registra medicamento con lote y vencimiento (precio 0, lo asigna el admin)');
      const medId = (await db.query('SELECT id FROM medicamentos WHERE codigo = $1', [cod])).rows[0].id;
      ev = await ultimoEvento(admin, cod);
      check(/Registró el medicamento/.test(ev) && /Stock: 10/.test(ev) && /Farmac/.test(ev), `Trazabilidad: creación con detalle → ${ev.slice(0, 170)}`);

      r = await farm.post(`/farmacia/inventario/${medId}/editar`, { nombre: 'Prueba Permisos Forte', presentacion: 'Cápsulas', stock_minimo: '4', ubicacion: 'B-1', precio_unitario: '0.00' });
      m = await stock();
      check(m.nombre === 'Prueba Permisos Forte' && m.stock_minimo === 4, 'Farmacia edita el medicamento (enviar el mismo precio no es un cambio)');
      ev = await ultimoEvento(admin, 'Editó el medicamento Prueba Permisos Forte');
      check(/Nombre: Prueba Permisos/.test(ev) && /Stock mínimo: 2/.test(ev) && /Stock mínimo: 4/.test(ev), `Trazabilidad: edición con anterior → nuevo → ${ev.slice(0, 200)}`);
      r = await farm.post(`/farmacia/inventario/${medId}/editar`, { nombre: 'Prueba Permisos Forte', presentacion: 'Cápsulas', stock_minimo: '4', precio_unitario: '500' });
      m = await stock();
      check(Number(m.precio_unitario) === 0, 'Farmacia enviando precio a mano en Editar → rechazado, precio sin cambio');

      console.log('\n4. Entradas y ajustes de stock');
      r = await farm.post(`/farmacia/inventario/${medId}/ajustar`, { tipo: 'ENTRADA', cantidad: '5', lote: 'L-PERM-2', fecha_vencimiento: '30/12/2031', comentario: 'Compra a proveedor' });
      check((await stock()).stock_actual === 15, 'Entrada con lote, vencimiento y cantidad: 10 → 15');
      ev = await ultimoEvento(admin, 'Entrada de stock de Prueba Permisos Forte');
      check(/Stock: 10/.test(ev) && /Stock: 15/.test(ev) && /L-PERM-2/.test(ev), `Trazabilidad: entrada 10 → 15 → ${ev.slice(0, 200)}`);
      await farm.post(`/farmacia/inventario/${medId}/ajustar`, { tipo: 'ENTRADA', cantidad: '5' });
      check((await stock()).stock_actual === 15, 'Entrada sin lote/vencimiento → rechazada');

      await farm.post(`/farmacia/inventario/${medId}/ajustar`, { tipo: 'AJUSTE', cantidad: '2', sentido: 'DISMINUIR' });
      check((await stock()).stock_actual === 15, 'Ajuste SIN motivo → no se guarda');
      await farm.post(`/farmacia/inventario/${medId}/ajustar`, { tipo: 'AJUSTE', cantidad: '2', motivo_ajuste: 'OTRO', sentido: 'DISMINUIR' });
      check((await stock()).stock_actual === 15, 'Ajuste "Otro" sin comentario → no se guarda');
      await farm.post(`/farmacia/inventario/${medId}/ajustar`, { tipo: 'AJUSTE', cantidad: '2', motivo_ajuste: 'VENCIDO', sentido: 'AUMENTAR' });
      check((await stock()).stock_actual === 13, 'Ajuste "Vencido" siempre resta: 15 → 13');
      ev = await ultimoEvento(admin, 'Ajuste de stock de Prueba Permisos Forte');
      check(/Motivo: Vencido/.test(ev) && /Stock: 15/.test(ev) && /Stock: 13/.test(ev), `Trazabilidad: ajuste con motivo y 15 → 13 → ${ev.slice(0, 200)}`);
      await farm.post(`/farmacia/inventario/${medId}/ajustar`, { tipo: 'AJUSTE', cantidad: '1', motivo_ajuste: 'CONTEO_FISICO', sentido: 'AUMENTAR', comentario: 'Sobrante en conteo' });
      check((await stock()).stock_actual === 14, 'Ajuste "Conteo físico" puede sumar: 13 → 14');
      await farm.post(`/farmacia/inventario/${medId}/ajustar`, { tipo: 'AJUSTE', cantidad: '99', motivo_ajuste: 'DANADO' });
      check((await stock()).stock_actual === 14, 'Un ajuste nunca deja el stock en negativo');
      const { rows: kardex } = await db.query(`SELECT motivo FROM farmacia_movimientos WHERE medicamento_id = $1 ORDER BY id`, [medId]);
      check(kardex.length === 4 && /Vencido/.test(kardex[2].motivo), 'Kardex: carga inicial, entrada y 2 ajustes con su motivo');

      console.log('\n5. El administrador cambia precios');
      await admin.post(`/farmacia/inventario/${medId}/precio`, { precio_unitario: '100' });
      await admin.post(`/farmacia/inventario/${medId}/precio`, { precio_unitario: '120' });
      check(Number((await stock()).precio_unitario) === 120, 'Administrador cambia el precio 100 → 120');
      ev = await ultimoEvento(admin, 'Cambió el precio de Prueba Permisos Forte');
      check(/Cambio de precio/.test(ev) && /RD\$ 100\.00/.test(ev) && /RD\$ 120\.00/.test(ev), `Trazabilidad: precio 100 → 120 → ${ev.slice(0, 200)}`);
      await admin.post(`/farmacia/inventario/${medId}/editar`, { nombre: 'Prueba Permisos Forte', presentacion: 'Cápsulas', stock_minimo: '4', precio_unitario: '130' });
      check(Number((await stock()).precio_unitario) === 130, 'Administrador también cambia el precio desde Editar');

      console.log('\n6. Asistente IA: ajuste con motivo obligatorio');
      const chat = async (body) => {
        const resp = await fetch(`${BASE}/farmacia/chat/mensaje`, {
          method: 'POST',
          headers: { Cookie: farm.cookie(), 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': decodeURIComponent(farm.jar['XSRF-TOKEN'] || '') },
          body: JSON.stringify(body),
        });
        return resp.json();
      };
      let j = await chat({ mensaje: `Ajusta el stock de ${cod} a 10` });
      check(!j.accionPendiente && /motivo/i.test(j.respuesta), 'Chat: ajuste sin motivo → pide el motivo y no prepara nada');
      j = await chat({ mensaje: `Ajusta el stock de ${cod} a 10 por conteo físico` });
      if (j.accionPendiente) j = await chat({ accionConfirmadaId: j.accionPendiente.id });
      check((await stock()).stock_actual === 10, 'Chat: con motivo y confirmación ajusta 14 → 10');
      ev = await ultimoEvento(admin, 'Asistente IA: -4');
      check(/conteo físico/.test(ev) && /Stock: 14/.test(ev) && /Stock: 10/.test(ev), `Trazabilidad: ajuste por chat → ${ev.slice(0, 200)}`);
    } finally {
      const { rows } = await db.query('SELECT id FROM medicamentos WHERE codigo = $1', [cod]);
      for (const { id } of rows) {
        await db.query('DELETE FROM farmacia_movimientos WHERE medicamento_id = $1', [id]);
        await db.query('DELETE FROM medicamentos WHERE id = $1', [id]);
      }
    }
  }

  console.log('\n7. Menús: ningún rol ve enlaces a secciones sin permiso');
  for (const [rol, cli] of Object.entries(c)) {
    const inicio = await cli.get('/');
    const nav = (inicio.html.match(/<nav[\s\S]*?<\/nav>/) || [''])[0];
    const enlaces = [...new Set([...nav.matchAll(/href="(\/[^"#]*)"/g)].map((x) => x[1]))].filter((h) => !/^\/(css|js|img|favicon)/.test(h));
    const prohibidos = [];
    for (const h of enlaces) {
      const resp = await cli.get(h);
      if (resp.status === 403 || resp.status >= 500) prohibidos.push(`${h} (${resp.status})`);
    }
    check(prohibidos.length === 0, `${rol}: ${enlaces.length} enlaces del menú, todos permitidos${prohibidos.length ? ` — PROHIBIDOS: ${prohibidos.join(', ')}` : ''}`);
  }

  console.log(`\n${ok} OK, ${fallas} fallidas`);
  process.exit(fallas ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
