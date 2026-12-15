#!/usr/bin/env node
/**
 * ABONAR A UNA META: el monto escrito y el retiro con tilde, contra PRODUCCIÓN, por el webhook firmado y
 * con el clasificador real (15-dic-2026, las dos filas de docs/DEFECTOS.md debajo de la del "aboné 200 a
 * mi meta del viaje").
 *
 * Lo que tiene que ser cierto, mirando la BASE y no solo el texto:
 *   1. "aboné 2 mil a la meta viaje a cusco" abona 2000 (antes: el monto del clasificador, que pasa la
 *      guarda de datos dichos con cualquier lectura cuyos dígitos estén en el texto; "2" abonaba S/ 2);
 *   2. "aboné 1.500 a la meta viaje a cusco" abona 1500 (antes podía abonar 1.5);
 *   3. "saqué 300 de la meta viaje a cusco" RESTA 300 y deja un aporte tipo `retiro` (antes el
 *      clasificador lo mandaba como -300, la guarda lo borraba y Neto pedía "cuánto quieres abonar": control
 *      del 15-dic contra d5c1136; con un monto positivo, `\b` no veía la "é" y SUMABA);
 *   4. "usé mi gratificación para abonar 500 a mi meta viaje a cusco" pregunta si sacó o abonó y no
 *      escribe (una palabra de retiro suelta ya no decide la dirección);
 *   5. Laptop no se toca, no se anota ninguna transacción salvo el gasto inicial, y ningún abono entra
 *      al agente en sombra (`abonar_meta` está fuera de INTENTS_AGENTE).
 * El primer turno es un gasto, para que los siguientes lleguen con historial.
 *
 * Un usuario efímero en prueba Pro con dos metas sembradas; se borra al final. **Lo que deja:** las filas
 * sembradas en `borrados_auditoria` (append-only).
 *
 *   node qa-e2e/qa-abonar-meta-monto-retiro-prod.mjs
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

async function decir(texto) {
  const st = await enviarTexto(vars.META_APP_SECRET, whatsapp, texto, `wamid.qa-abono-monto-${sufijo}-${++n}`);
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
  if (!u) return;
  console.log('\nLimpieza ' + u.id);
  try {
    const ids = (await sb.select('metas_ahorro', `usuario_id=eq.${u.id}&select=id`)).map((m) => m.id);
    if (ids.length) await sb.del('meta_aportes', `meta_id=in.(${ids.join(',')})`);
    for (const t of ['logros', 'metas_ahorro', 'transacciones', 'transacciones_eliminadas', 'conversaciones', 'notificaciones', 'notification_deliveries', 'nlp_errors']) await sb.del(t, `usuario_id=eq.${u.id}`);
    await sb.del('usuarios', `id=eq.${u.id}`);
    const quedan = await sb.select('usuarios', `id=eq.${u.id}&select=id`);
    check(quedan.length === 0, 'se borró el usuario efímero', quedan.length ? 'QUEDÓ ' + u.id : '');
  } catch (e) { check(false, 'limpieza', e.message + ' · revisa ' + u.id); }
}

const enDias = (d) => new Date(Date.now() + d * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Lima' });

let errorFatal = null;
try {
  whatsapp = '510000' + String(Math.floor(Math.random() * 1e6)).padStart(6, '0');
  u = await sb.insert('usuarios', {
    whatsapp, nombre: 'QA Abono', is_test_user: true, onboarding_completado: true, onboarding_paso: 0,
    plan: 'premium', trial_estado: 'activo', trial_inicio: new Date(Date.now() - 2 * 86400000).toISOString(), trial_vence: enDias(5),
    recordatorios_activos: false,
  });
  console.log('usuario efímero ' + u.id + ' (en prueba Pro)');
  const meta = (nombre, objetivo) => sb.insert('metas_ahorro', {
    usuario_id: u.id, nombre, monto_objetivo: objetivo, monto_actual: 0, completada: false, status: 'active', fecha_limite: enDias(120),
  });
  const L = (await meta('Laptop', 4000)).id;
  const V = (await meta('Viaje a Cusco', 10000)).id;

  console.log('\n1. un gasto primero, para que lo que sigue llegue con historial');
  let r = await decir('gasté 15 en taxi');
  check(r.texto !== null, 'hubo respuesta al gasto');

  console.log('\n2. "aboné 2 mil a la meta viaje a cusco"');
  r = await decir('aboné 2 mil a la meta viaje a cusco');
  let m = await montos();
  check(m[V] === 2000, 'Viaje a Cusco quedó en 2000', String(m[V]));

  console.log('\n3. "aboné 1.500 a la meta viaje a cusco"');
  r = await decir('aboné 1.500 a la meta viaje a cusco');
  m = await montos();
  check(m[V] === 3500, 'Viaje a Cusco quedó en 3500', String(m[V]));

  console.log('\n4. "saqué 300 de la meta viaje a cusco"');
  r = await decir('saqué 300 de la meta viaje a cusco');
  m = await montos();
  check(m[V] === 3200, 'Viaje a Cusco quedó en 3200 (restó)', String(m[V]));
  check(/Retiro registrado/.test(r.texto || ''), 'la respuesta confirma un retiro');

  // El clasificador no siempre lo manda a `abonar_meta`: el 15-dic contra 4213424 lo mandó a `editar_meta`
  // ("Dime qué quieres cambiar"), que no escribe. Lo que el código garantiza es la DIRECCIÓN, no la ruta:
  // nunca suma. Si entra por `abonar_meta`, resta 200.
  console.log('\n4b. "retira 200 de mi meta viaje a cusco" (por abonar_meta, el clasificador lo manda en positivo)');
  r = await decir('retira 200 de mi meta viaje a cusco');
  m = await montos();
  const retiro2 = /Retiro registrado/.test(r.texto || '');
  check(retiro2 ? m[V] === 3000 : m[V] === 3200, 'no sumó: restó 200 con "Retiro registrado" o no escribió', String(m[V]) + (retiro2 ? '' : ' · sin retiro: el clasificador no lo mandó a abonar_meta'));
  const tras4b = m[V];

  console.log('\n5. un verbo de retiro fuera de la forma cerrada no decide la dirección');
  r = await decir('usé mi gratificación para abonar 500 a mi meta viaje a cusco');
  m = await montos();
  check(m[V] === tras4b, 'Viaje a Cusco no cambió', String(m[V]));
  check(/Sacaste plata de la meta o le abonaste/.test(r.texto || ''), 'pregunta si sacó o abonó');

  check(m[L] === 0, 'Laptop no se tocó', String(m[L]));
  const tx = await transacciones();
  check(tx.length === 1 && tx[0].tipo === 'gasto', 'la única transacción es el taxi', JSON.stringify(tx));
  const aportes = await sb.select('meta_aportes', `meta_id=in.(${V},${L})&select=meta_id,monto,tipo&order=created_at.asc`);
  const forma = aportes.map((a) => `${a.meta_id === V ? 'V' : 'L'}:${a.tipo}:${Number(a.monto)}`).join(',');
  check(forma === 'V:aporte:2000,V:aporte:1500,V:retiro:300' + (retiro2 ? ',V:retiro:200' : ''), 'dos aportes y los retiros, todos a Viaje a Cusco', forma);
  const sombras = await sb.select('agente_sombra', `usuario_id=eq.${u.id}&select=mensaje,intent_router`);
  check(!sombras.some((s) => /meta viaje a cusco/.test(s.mensaje)), 'los abonos no entraron al agente en sombra', JSON.stringify(sombras));
} catch (e) {
  errorFatal = e;
  console.error('\nNo se pudo medir: ' + e.message);
} finally {
  await limpiar();
}

console.log(`\nResultado: ${fallos.length ? fallos.length + ' fallo(s): ' + fallos.join(' · ') : 'todo PASS'}`);
process.exit(fallos.length ? 1 : errorFatal ? 2 : 0);
