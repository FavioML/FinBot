#!/usr/bin/env node
/**
 * "AHORRÉ X PARA <META>" contra PRODUCCIÓN, por el webhook firmado y con el clasificador real
 * (15-dic-2026, lib/abono-meta.js).
 *
 * Antes del arreglo, "ahorré 200 para el viaje" se anotaba como un INGRESO de S/ 200; la frase la
 * enseñan el check-in de planes, la lista de metas y el aviso de presupuesto. Lo que tiene que ser
 * cierto ahora, mirando la BASE y no solo el texto:
 *   1. "ahorré 200 para el viaje" abona 200 a la meta "Viaje a Cusco" y no crea ninguna transacción;
 *   2. la frase del check-in con el nombre completo abona a esa meta;
 *   3. con un nombre que no es de ninguna meta, pregunta y no escribe nada;
 *   4. "aboné 200 a mi meta del viaje" (la frase del video 06) sigue abonando;
 *   5. ninguno de estos turnos deja fila en `agente_sombra` (no son del agente: la comparación del
 *      28-dic no cambia por este arreglo).
 * Parte B, el flujo del video 06 tal cual (15-dic, fila 560 de docs/DEFECTOS.md): un usuario SIN
 * metas crea "Viaje a Cusco" POR CHAT y después escribe "aboné 200 a mi meta del viaje" y "ahorré
 * 100 para el viaje". Con la respuesta de creación en el historial el clasificador copia el nombre
 * entero ("viaje_a_cusco") y la guarda de datos dichos preguntaba "¿Hablas de *viaje a cusco*?".
 * El turno de creación sí puede dejar fila en `agente_sombra` (`crear_meta` es del agente); los
 * abonos no. Las filas de un usuario de prueba no entran a la comparación (excluye `is_test_user`)
 * y se van con el usuario (ON DELETE CASCADE).
 * El primer turno es un gasto, para que los siguientes lleguen con historial (el router manda las
 * últimas 4 filas al clasificador) y no en frío.
 *
 * Dos usuarios efímeros en prueba Pro (A con dos metas sembradas, B sin metas); se borran al final. **Lo que deja:** las
 * filas sembradas en `borrados_auditoria` (append-only).
 *
 *   node qa-e2e/qa-ahorre-meta-prod.mjs
 *
 * exit 0 = todo pasa · 1 = algo falla · 2 = no pudo medir. NO va al canary: pasa por OpenAI y escribe.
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
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ query: q }),
  });
  const j = await r.json();
  if (j.errors) throw new Error('Railway API: ' + JSON.stringify(j.errors).slice(0, 200));
  const v = j.data.variables;
  for (const k of ['SUPABASE_URL', 'SUPABASE_KEY', 'META_APP_SECRET']) if (!v[k]) throw new Error('Falta ' + k + ' en Railway');
  return v;
}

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
      if (!r.ok) throw new Error(`select ${tabla}: ${r.status} ${(await r.text()).slice(0, 200)}`);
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
    contacts: [{ wa_id: from, profile: { name: 'QA Ahorro' } }],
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

/** La respuesta a ESTE mensaje, atada por `conversaciones.id`. */
async function esperarRespuesta(sb, usuarioId, texto, pisoId) {
  const hasta = Date.now() + ESPERA_MS;
  let entrante = null;
  while (Date.now() < hasta && !entrante) {
    const filas = await sb.select('conversaciones', `usuario_id=eq.${usuarioId}&rol=eq.usuario&id=gt.${pisoId}&select=id,mensaje,created_at&order=id.asc`);
    entrante = filas.find((f) => f.mensaje === texto) || null;
    if (!entrante) await dormir(1500);
  }
  if (!entrante) return { entranteId: pisoId, texto: null };
  const leer = () => sb.select('conversaciones', `usuario_id=eq.${usuarioId}&rol=eq.neto&id=gt.${entrante.id}&select=id,mensaje,created_at&order=id.asc`);
  let resp = [];
  while (Date.now() < hasta) { resp = await leer(); if (resp.length) break; await dormir(2000); }
  if (!resp.length) return { entranteId: entrante.id, texto: null };
  await dormir(COLA_MS);
  resp = await leer();
  return { entranteId: resp[resp.length - 1].id, texto: resp.map((f) => f.mensaje).join('\n---\n') };
}

let vars, sb;
try {
  vars = await credenciales();
  sb = db(vars);
} catch (e) { console.error('No se pudo medir: ' + e.message); process.exit(2); }
console.log('NETO_AGENTE en Railway: ' + String(vars.NETO_AGENTE || 'off'));

const sufijo = crypto.randomBytes(4).toString('hex');
let n = 0, u = null, whatsapp = null, piso = 0;
const metas = {};
const usuarios = [];

async function decir(texto) {
  const st = await enviarTexto(vars.META_APP_SECRET, whatsapp, texto, `wamid.qa-ahorre-${sufijo}-${++n}`);
  if (st !== 200) throw new Error('el webhook devolvió HTTP ' + st);
  const r = await esperarRespuesta(sb, u.id, texto, piso);
  piso = r.entranteId;
  console.log(`    > ${JSON.stringify(texto)}\n    < ${r.texto === null ? '(sin respuesta)' : JSON.stringify(r.texto.slice(0, 300))}`);
  return r;
}

async function montos() {
  const filas = await sb.select('metas_ahorro', `usuario_id=eq.${u.id}&select=id,monto_actual`);
  return Object.fromEntries(filas.map((f) => [f.id, Number(f.monto_actual)]));
}
const transacciones = () => sb.select('transacciones', `usuario_id=eq.${u.id}&select=tipo,monto,comercio&order=id.asc`);

async function limpiar() {
  const lista = usuarios.splice(0);
  for (const usr of lista) {
    console.log('\nLimpieza ' + usr.id);
    try {
      const ids = (await sb.select('metas_ahorro', `usuario_id=eq.${usr.id}&select=id`)).map((m) => m.id);
      if (ids.length) await sb.del('meta_aportes', `meta_id=in.(${ids.join(',')})`);
      for (const t of ['logros', 'metas_ahorro', 'transacciones', 'transacciones_eliminadas', 'conversaciones', 'notificaciones', 'notification_deliveries', 'nlp_errors']) await sb.del(t, `usuario_id=eq.${usr.id}`);
      await sb.del('usuarios', `id=eq.${usr.id}`);
      const quedan = await sb.select('usuarios', `id=eq.${usr.id}&select=id`);
      check(quedan.length === 0, 'se borró el usuario efímero', quedan.length ? 'QUEDÓ ' + usr.id : '');
    } catch (e) { check(false, 'limpieza', e.message + ' · revisa ' + usr.id); }
  }
}

const enDias = (d) => new Date(Date.now() + d * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Lima' });

async function nuevoUsuario() {
  whatsapp = '510000' + String(Math.floor(Math.random() * 1e6)).padStart(6, '0');
  u = await sb.insert('usuarios', {
    whatsapp, nombre: 'QA Ahorro', is_test_user: true, onboarding_completado: true, onboarding_paso: 0,
    plan: 'premium', trial_estado: 'activo', trial_inicio: new Date(Date.now() - 2 * 86400000).toISOString(), trial_vence: enDias(5),
    recordatorios_activos: false,
  });
  usuarios.push(u);
  piso = 0;
  console.log('usuario efímero ' + u.id + ' (en prueba Pro)');
}

let errorFatal = null;
try {
  await nuevoUsuario();
  const meta = (nombre, objetivo) => sb.insert('metas_ahorro', {
    usuario_id: u.id, nombre, monto_objetivo: objetivo, monto_actual: 0, completada: false, status: 'active', fecha_limite: enDias(120),
  });
  metas.laptop = await meta('Laptop', 4000);
  metas.viaje = await meta('Viaje a Cusco', 1500);
  const V = metas.viaje.id, L = metas.laptop.id;

  console.log('\n1. un gasto primero, para que lo que sigue llegue con historial');
  let r = await decir('gasté 15 en taxi');
  check(r.texto !== null, 'hubo respuesta al gasto');

  console.log('\n2. "ahorré 200 para el viaje"');
  r = await decir('ahorré 200 para el viaje');
  let m = await montos();
  check(m[V] === 200, 'Viaje a Cusco quedó en 200', String(m[V]));
  check(m[L] === 0, 'Laptop no se tocó', String(m[L]));
  check(/Abono registrado/.test(r.texto || '') && /Viaje a Cusco/.test(r.texto || ''), 'la respuesta confirma el abono a Viaje a Cusco');
  let tx = await transacciones();
  check(!tx.some((t) => t.tipo === 'ingreso'), 'no se anotó ningún ingreso', JSON.stringify(tx));

  console.log('\n3. la frase del check-in con el nombre completo');
  r = await decir('ahorré 50 para Viaje a Cusco');
  m = await montos();
  check(m[V] === 250, 'Viaje a Cusco quedó en 250', String(m[V]));

  console.log('\n4. un nombre que no es de ninguna meta');
  r = await decir('ahorré 100 para la moto');
  m = await montos();
  check(m[V] === 250 && m[L] === 0, 'ninguna meta cambió', JSON.stringify(m));
  check(/No encontré ninguna meta/.test(r.texto || ''), 'pregunta en vez de escribir');

  console.log('\n5. la frase del video 06');
  r = await decir('aboné 200 a mi meta del viaje');
  m = await montos();
  check(m[V] === 450, 'Viaje a Cusco quedó en 450', String(m[V]));

  tx = await transacciones();
  check(tx.length === 1 && tx[0].tipo === 'gasto', 'la única transacción es el taxi', JSON.stringify(tx));
  const aportes = await sb.select('meta_aportes', `meta_id=in.(${V},${L})&select=meta_id,monto,tipo`);
  check(aportes.length === 3 && aportes.every((a) => a.meta_id === V && a.tipo === 'aporte'), 'tres aportes, todos a Viaje a Cusco', JSON.stringify(aportes));
  const sombras = await sb.select('agente_sombra', `usuario_id=eq.${u.id}&select=mensaje,intent_router`);
  check(sombras.length === 0, 'ningún turno entró al agente en sombra', JSON.stringify(sombras));

  console.log('\nB. el video 06: crear la meta por chat y abonarle con la parte del nombre');
  await nuevoUsuario();
  r = await decir('quiero ahorrar 1500 soles para un viaje a Cusco en abril');
  let creadas = await sb.select('metas_ahorro', `usuario_id=eq.${u.id}&select=id,nombre,monto_objetivo,monto_actual`);
  check(creadas.length === 1 && /cusco/i.test(creadas[0].nombre) && Number(creadas[0].monto_objetivo) === 1500,
    'se creó la meta del viaje a Cusco por 1500', JSON.stringify(creadas));
  const C = creadas[0] && creadas[0].id;
  const actual = async () => Number((await sb.select('metas_ahorro', `id=eq.${C}&select=monto_actual`))[0]?.monto_actual);
  const ABONO = 'aboné 200 a mi meta del viaje', AHORRO = 'ahorré 100 para el viaje';
  r = await decir(ABONO);
  check(await actual() === 200, '"aboné 200 a mi meta del viaje" dejó la meta en 200', String(await actual()));
  check(!/Hablas de/.test(r.texto || '') && /Abono registrado/.test(r.texto || ''), 'confirma el abono en vez de preguntar');
  r = await decir(AHORRO);
  check(await actual() === 300, '"ahorré 100 para el viaje" dejó la meta en 300', String(await actual()));
  tx = await transacciones();
  check(tx.length === 0, 'ninguna transacción en B', JSON.stringify(tx));
  const sombrasB = await sb.select('agente_sombra', `usuario_id=eq.${u.id}&select=mensaje,intent_router`);
  check(!sombrasB.some((s) => s.mensaje === ABONO || s.mensaje === AHORRO), 'los abonos no entraron al agente en sombra', JSON.stringify(sombrasB));
} catch (e) {
  errorFatal = e;
  console.error('\nNo se pudo medir: ' + e.message);
} finally {
  await limpiar();
}

console.log(`\nResultado: ${fallos.length ? fallos.length + ' fallo(s): ' + fallos.join(' · ') : 'todo PASS'}`);
process.exit(fallos.length ? 1 : errorFatal ? 2 : 0);
