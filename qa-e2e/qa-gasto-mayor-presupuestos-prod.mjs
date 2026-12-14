#!/usr/bin/env node
/**
 * "¿EN QUÉ GASTÉ MÁS?" Y LOS PRESUPUESTOS POR SUBCATEGORÍA, contra PRODUCCIÓN y por el webhook real
 * (13-dic-2026, evaluación agente vs router, `memory/reports/neto-agente-2026-12-13.md`).
 *
 *   ranking     "¿En qué gasté más este mes?" contestaba la transacción más grande; "en qué gasté
 *               más el mes pasado" además contestaba el mes en curso.
 *   transacción "cuál fue mi gasto más grande de <mes anterior>" contestaba el mes en curso.
 *   presupuesto "como voy con mis presupuestos" caía en el balance; el render mostraba la
 *               subcategoría con el nombre y lo gastado de la raíz.
 *   borrado     "elimina mi presupuesto de delivery" decía que no existía.
 *
 * Siembra en un usuario efímero en prueba Pro: este mes Alimentación 850 en cinco gastos (300 de
 * ellos Delivery) y un Alquiler de 800 (la transacción más grande, de otra categoría); el mes
 * anterior Transporte 600 en tres gastos y una Clínica de 500 (otra vez ganadores distintos); y
 * presupuestos de Alimentación 1500, Alimentación › Delivery 250 y Transporte 400. Antes de las
 * preguntas registra un gasto por el mismo chat, para que el historial no esté vacío. Molde y
 * limpieza de `qa-consulta-categoria-prod.mjs`. **Lo que deja:** las filas sembradas en
 * `borrados_auditoria` (append-only), con el id del usuario efímero.
 *
 * Corre DESPUÉS del deploy: contra el commit anterior es el CONTROL (tiene que fallar).
 *
 *   node qa-e2e/qa-gasto-mayor-presupuestos-prod.mjs
 *
 * exit 0 = todo pasa y no quedó nada · 1 = algún caso falla o quedó basura · 2 = no pudo medir.
 * NO va al canary: pasa por OpenAI, escribe en prod y solo se rompe con un commit.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

const RAILWAY = { P: 'e2aac0f3-c2ee-4347-892c-b36d8c76929e', S: '1085b433-8f29-4487-9ce7-3a66b64ef244', E: '1600a753-bc8c-492c-aca7-27fdac946747' };
const WEBHOOK = process.env.NETO_WEBHOOK || 'https://api.neto.pe/webhook';
const ESPERA_MS = 90000;
const COLA_MS = 4000;

function envLocal(clave) {
  if (process.env[clave]) return process.env[clave];
  const txt = fs.readFileSync(new URL('../.env', import.meta.url), 'utf8');
  return txt.split('\n').find((l) => l.startsWith(clave + '='))?.split('=').slice(1).join('=').trim();
}

async function credenciales() {
  const token = envLocal('RAILWAY_API_TOKEN');
  if (!token) throw new Error('Falta RAILWAY_API_TOKEN en app/.env');
  const q = `query{variables(projectId:"${RAILWAY.P}",environmentId:"${RAILWAY.E}",serviceId:"${RAILWAY.S}")}`;
  const r = await fetch('https://backboard.railway.com/graphql/v2', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: q }),
  });
  const j = await r.json();
  if (j.errors) throw new Error('Railway API: ' + JSON.stringify(j.errors).slice(0, 200));
  const v = j.data.variables;
  for (const k of ['SUPABASE_URL', 'SUPABASE_KEY', 'META_APP_SECRET']) {
    if (!v[k]) throw new Error('Falta ' + k + ' en Railway');
  }
  return v;
}

// REST directo y no supabase-js: este harness es el ORÁCULO. Las tres operaciones LANZAN.
function db(vars) {
  const base = vars.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/';
  const h = { apikey: vars.SUPABASE_KEY, Authorization: 'Bearer ' + vars.SUPABASE_KEY, 'Content-Type': 'application/json' };
  return {
    async insert(tabla, fila) {
      const r = await fetch(base + tabla, { method: 'POST', headers: { ...h, Prefer: 'return=representation' }, body: JSON.stringify(fila) });
      const j = await r.json();
      if (!r.ok) throw new Error(`insert ${tabla}: ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
      return j[0];
    },
    async select(tabla, query) {
      const r = await fetch(base + tabla + '?' + query, { headers: h });
      if (!r.ok) throw new Error(`select ${tabla}: ${r.status}`);
      return r.json();
    },
    async del(tabla, query) {
      const r = await fetch(base + tabla + '?' + query, { method: 'DELETE', headers: h });
      if (!r.ok) throw new Error(`delete ${tabla}: ${r.status} ${(await r.text()).slice(0, 200)}`);
    },
  };
}

async function enviarTexto(secret, from, texto, id) {
  const value = {
    messaging_product: 'whatsapp',
    metadata: { display_phone_number: '51933014505', phone_number_id: 'qa' },
    contacts: [{ wa_id: from, profile: { name: 'QA Gasto Mayor' } }],
    messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: texto } }],
  };
  const body = { object: 'whatsapp_business_account', entry: [{ id: 'qa', changes: [{ field: 'messages', value }] }] };
  const raw = Buffer.from(JSON.stringify(body));
  const firma = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const r = await fetch(WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': firma }, body: raw });
  return r.status;
}

const fallos = [];
function check(ok, etiqueta, detalle = '') {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${etiqueta}${detalle ? '  (' + detalle + ')' : ''}`);
  if (!ok) fallos.push(etiqueta);
}
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

/** La respuesta a ESTE mensaje, atada por `conversaciones.id` y no por reloj. */
async function esperarRespuesta(sb, usuarioId, texto, pisoId) {
  const hasta = Date.now() + ESPERA_MS;
  let entrante = null;
  while (Date.now() < hasta && !entrante) {
    const filas = await sb.select('conversaciones',
      `usuario_id=eq.${usuarioId}&rol=eq.usuario&id=gt.${pisoId}&select=id,mensaje&order=id.asc`);
    entrante = filas.find((f) => f.mensaje === texto) || null;
    if (!entrante) await dormir(1500);
  }
  if (!entrante) return { entranteId: pisoId, texto: null };
  const leer = () => sb.select('conversaciones',
    `usuario_id=eq.${usuarioId}&rol=eq.neto&id=gt.${entrante.id}&select=id,mensaje&order=id.asc`);
  let respuesta = [];
  while (Date.now() < hasta) {
    respuesta = await leer();
    if (respuesta.length) break;
    await dormir(2000);
  }
  if (!respuesta.length) return { entranteId: entrante.id, texto: null };
  await dormir(COLA_MS);
  respuesta = await leer();
  return { entranteId: respuesta[respuesta.length - 1].id, texto: respuesta.map((f) => f.mensaje).join('\n---\n') };
}

let vars, sb;
try {
  vars = await credenciales();
  sb = db(vars);
} catch (e) {
  console.error('No se pudo medir: ' + e.message);
  process.exit(2);
}

const sufijo = crypto.randomBytes(4).toString('hex');
let n = 0;
let u = null;
let whatsapp = null;
let piso = 0;
let abortado = false;

const filasTx = () => sb.select('transacciones', `usuario_id=eq.${u.id}&select=id,tipo,monto,moneda,comercio,categoria&order=id.asc`);
const firma = (f) => `${f.tipo}|${Number(f.monto)}|${f.moneda}|${f.comercio}|${f.categoria}`;

async function decir(texto) {
  if (abortado) throw new Error('cortado a mano antes de mandar ' + JSON.stringify(texto));
  const antes = new Map((await filasTx()).map((f) => [f.id, f]));
  const st = await enviarTexto(vars.META_APP_SECRET, whatsapp, texto, `wamid.qa-gasto-mayor-${sufijo}-${++n}`);
  if (st !== 200) throw new Error('el webhook devolvió HTTP ' + st);
  const r = await esperarRespuesta(sb, u.id, texto, piso);
  piso = r.entranteId;
  const despues = await filasTx();
  const tocadas = despues.filter((f) => !antes.has(f.id) || firma(antes.get(f.id)) !== firma(f)).length
    + [...antes.keys()].filter((id) => !despues.some((f) => f.id === id)).length;
  console.log(`    > ${JSON.stringify(texto)}\n    < ${r.texto === null ? '(sin respuesta)' : JSON.stringify(r.texto.slice(0, 400))}`);
  return { texto: r.texto, tocadas };
}

async function consulta(caso, texto, debe, { noDebe = [] } = {}) {
  console.log('\n' + caso);
  const r = await decir(texto);
  check(r.texto !== null, caso + ': hubo respuesta');
  check(r.tocadas === 0, caso + ': no toca la plata', r.tocadas + ' filas cambiaron');
  if (r.texto === null) return r;
  for (const re of debe) check(re.test(r.texto), caso + ': dice ' + re, '');
  for (const re of noDebe) check(!re.test(r.texto), caso + ': no dice ' + re, '');
  return r;
}

let limpio = false;
async function limpiar() {
  if (limpio || !u) return;
  limpio = true;
  console.log('\nLimpieza');
  try {
    for (const t of ['transacciones', 'transacciones_eliminadas', 'presupuestos', 'conversaciones', 'notificaciones', 'notification_deliveries', 'nlp_errors']) {
      await sb.del(t, `usuario_id=eq.${u.id}`);
    }
    await sb.del('usuarios', `id=eq.${u.id}`);
    const quedan = await sb.select('usuarios', `id=eq.${u.id}&select=id`);
    check(quedan.length === 0, 'se borró el usuario efímero', quedan.length ? 'QUEDÓ la fila ' + u.id + ', bórrala a mano' : '');
  } catch (e) {
    check(false, 'se borró el usuario efímero', 'el borrado falló: ' + e.message + ', revisa ' + u.id);
  }
}
// Ctrl+C no limpia en paralelo: borrar el usuario con un turno en vuelo lo recrea sin `is_test_user`.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (abortado) { console.error('\nSalida forzada SIN limpiar: revisa usuarios con whatsapp=' + whatsapp); process.exit(1); }
    abortado = true;
    console.error('\nCortando: termino el turno en vuelo y limpio (otro Ctrl+C sale sin limpiar).');
  });
}

const hoyLima = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
const enDias = (d) => new Date(Date.now() + d * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

let errorFatal = null;
try {
  whatsapp = '510000' + String(Math.floor(Math.random() * 1e6)).padStart(6, '0');
  u = await sb.insert('usuarios', {
    whatsapp, nombre: 'QA Gasto Mayor', is_test_user: true,
    onboarding_completado: true, onboarding_paso: 0,
    plan: 'premium', trial_estado: 'activo', trial_inicio: new Date(Date.now() - 2 * 86400000).toISOString(), trial_vence: enDias(5),
    recordatorios_activos: false,
  });
  console.log('usuario efímero ' + u.id + ' (en prueba Pro)');
  const hoy = hoyLima();
  const [Y, M] = hoy.split('-').map(Number);
  const mesAntNum = M === 1 ? 12 : M - 1;
  const anioAnt = M === 1 ? Y - 1 : Y;
  const diaAnt = (d) => `${anioAnt}-${String(mesAntNum).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const tx = (fecha, comercio, monto, categoria, subcategoria = null) => sb.insert('transacciones', {
    usuario_id: u.id, tipo: 'gasto', monto, monto_pen: monto, moneda: 'PEN', comercio, categoria, subcategoria, fecha, confirmado: true,
  });
  // Este mes: la transacción más grande es el Alquiler (800, Vivienda); la categoría con más gasto
  // es Alimentación (850), de la que 300 son Delivery.
  await tx(hoy, 'Alquiler depa', 800, 'Vivienda', 'Alquiler');
  await tx(hoy, 'Wong', 300, 'Alimentación', 'Supermercado');
  await tx(hoy, 'Plaza Vea', 250, 'Alimentación', 'Supermercado');
  await tx(hoy, 'Rappi', 120, 'Alimentación', 'Delivery');
  await tx(hoy, 'PedidosYa', 100, 'Alimentación', 'Delivery');
  await tx(hoy, 'Rappi', 80, 'Alimentación', 'Delivery');
  // Mes anterior: la transacción más grande es la Clínica (500); la categoría, Transporte (600).
  await tx(diaAnt(5), 'Clínica', 500, 'Salud');
  await tx(diaAnt(10), 'Grifo', 200, 'Transporte', 'Gasolina');
  await tx(diaAnt(15), 'Grifo', 200, 'Transporte', 'Gasolina');
  await tx(diaAnt(20), 'Grifo', 200, 'Transporte', 'Gasolina');
  const pres = (categoria, subcategoria, monto_limite) => sb.insert('presupuestos', {
    usuario_id: u.id, categoria, subcategoria, monto_limite, mes: M, anio: Y, alerta_porcentaje: 80,
  });
  await pres('Alimentación', null, 1500);
  const presDelivery = await pres('Alimentación', 'Delivery', 250);
  await pres('Transporte', null, 400);

  // Historial: un gasto por el mismo chat antes de preguntar (Transporte de este mes, 15).
  console.log('\nhistorial · registrar un gasto antes de las preguntas');
  const reg = await decir('gasté 15 en taxi');
  check(reg.texto !== null && reg.tocadas === 1, 'historial: el gasto se registró', reg.tocadas + ' filas');

  const S = (m) => new RegExp('S/\\s?' + m.replace('.', '[.,]'));
  const mesAnterior = MESES[mesAntNum - 1];

  await consulta('ranking · en qué gasté más este mes (antes: el Alquiler)', '¿En qué gasté más este mes?',
    [/Alimentaci[oó]n,? S\/\s?850[.,]00/], { noDebe: [/gasto más grande/i] });
  await consulta('ranking · el mes pasado (antes: este mes)', 'en que gaste mas el mes pasado',
    [/Transporte,? S\/\s?600[.,]00/, new RegExp(mesAnterior, 'i')], { noDebe: [S('850.00'), /Alquiler/] });
  await consulta('transacción · la más grande del mes anterior (antes: este mes)', 'cual fue mi gasto mas grande de ' + mesAnterior,
    [/Cl[ií]nica/, S('500.00')], { noDebe: [/Alquiler/] });
  await consulta('control · la más grande de este mes', 'cuál fue mi gasto más grande este mes',
    [/Alquiler/, S('800.00')]);
  await consulta('presupuestos · cómo voy (antes: el balance)', 'como voy con mis presupuestos',
    [/Alimentaci[oó]n › Delivery/, /S\/ 300[.,]00 \/ S\/ 250[.,]00/, /S\/ 850[.,]00 \/ S\/ 1500[.,]00/, /S\/ 15[.,]00 \/ S\/ 400[.,]00/],
    { noDebe: [/Balance/i, /S\/ 850[.,]00 \/ S\/ 250/] });

  console.log('\nborrado · elimina mi presupuesto de delivery (antes: "no tienes")');
  const r = await decir('elimina mi presupuesto de delivery');
  check(r.texto !== null && /Delivery/.test(r.texto) && !/No tienes/i.test(r.texto), 'borrado: confirma el de Delivery');
  check(r.tocadas === 0, 'borrado: no toca la plata', r.tocadas + ' filas');
  const quedan = await sb.select('presupuestos', `usuario_id=eq.${u.id}&select=id,categoria,subcategoria`);
  check(!quedan.some((p) => p.id === presDelivery.id), 'borrado: la fila de Delivery ya no está');
  check(quedan.length === 2 && quedan.every((p) => !p.subcategoria), 'borrado: la raíz y Transporte siguen', JSON.stringify(quedan));
} catch (e) {
  errorFatal = e;
  console.error('\nNo se pudo medir: ' + e.message);
} finally {
  await limpiar();
}

console.log(`\nResultado: ${fallos.length ? fallos.length + ' fallo(s): ' + fallos.join(' · ') : 'todo PASS'}`);
process.exit(fallos.length ? 1 : errorFatal ? 2 : 0);
