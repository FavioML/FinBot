#!/usr/bin/env node
/**
 * LAS CONSULTAS POR CATEGORÍA Y EL MES DE LAS RECOMENDACIONES, contra PRODUCCIÓN y por el webhook
 * real (D-categoria y D-recomendaciones, 13-dic-2026, `c1c8f76`).
 *
 *   categoría  "cuanto gaste en comida este mes?" llegaba al handler del mes CON categoría
 *              ("Alimentacion", sin tilde) y contestaba el mes entero; las consultas directas
 *              contestaban "No encontre gastos" o S/ 0.00 porque la base guarda `Alimentación`.
 *   meses      "dame recomendaciones" en diciembre hablaba de febrero y marzo.
 *   control    "cuanto gaste este mes?" sigue dando el total.
 *
 * Siembra tres gastos de hoy (Alimentación 45.50, Transporte 10, Educación 60) y uno de S/ 400 el día 20 del mes anterior en un usuario
 * efímero en prueba Pro y afirma el TEXTO de cada respuesta y que ninguna pregunta toque la
 * plata. Molde y limpieza de `qa-respuestas-malas-preguntas.mjs`: número `510000…` no asignable,
 * `is_test_user`, limpieza comprobada. **Lo que deja:** las cuatro filas sembradas en
 * `borrados_auditoria` (append-only), con el id del usuario efímero.
 *
 * Corre DESPUÉS del deploy: contra el commit anterior es el CONTROL (tiene que fallar).
 *
 *   node qa-e2e/qa-consulta-categoria-prod.mjs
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
    contacts: [{ wa_id: from, profile: { name: 'QA Categoria' } }],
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
  const st = await enviarTexto(vars.META_APP_SECRET, whatsapp, texto, `wamid.qa-categoria-${sufijo}-${++n}`);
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
    for (const t of ['transacciones', 'transacciones_eliminadas', 'conversaciones', 'notificaciones', 'notification_deliveries', 'nlp_errors']) {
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
    whatsapp, nombre: 'QA Categoria', is_test_user: true,
    onboarding_completado: true, onboarding_paso: 0,
    plan: 'premium', trial_estado: 'activo', trial_inicio: new Date(Date.now() - 2 * 86400000).toISOString(), trial_vence: enDias(5),
    recordatorios_activos: false,
  });
  console.log('usuario efímero ' + u.id + ' (en prueba Pro)');
  const hoy = hoyLima();
  const tx = (comercio, monto, categoria) => sb.insert('transacciones', {
    usuario_id: u.id, tipo: 'gasto', monto, monto_pen: monto, moneda: 'PEN', comercio, categoria, fecha: hoy, confirmado: true,
  });
  await tx('Tambo', 45.5, 'Alimentación');
  await tx('Taxi', 10, 'Transporte');
  await tx('Curso', 60, 'Educación');
  // Un mes anterior COMPLETO más grande que lo que va de este: el código viejo comparaba el mes
  // parcial contra el mes entero y lo leía como una bajada.
  const mesPasado = (() => { const [y, m] = hoy.split('-').map(Number); return m === 1 ? `${y - 1}-12-20` : `${y}-${String(m - 1).padStart(2, '0')}-20`; })();
  await sb.insert('transacciones', { usuario_id: u.id, tipo: 'gasto', monto: 400, monto_pen: 400, moneda: 'PEN', comercio: 'Wong', categoria: 'Alimentación', fecha: mesPasado, confirmado: true });

  const S = (m) => new RegExp('S/\\s?' + m.replace('.', '[.,]'));
  await consulta('categoría · comida este mes (antes: el mes entero)', 'cuanto gaste en comida este mes?',
    [S('45.50')], { noDebe: [S('115.50'), /No encontr/i] });
  await consulta('categoría · comida esta semana (antes: la semana entera)', '¿y en comida esta semana?',
    [S('45.50')], { noDebe: [S('115.50'), /No encontr/i] });
  await consulta('categoría · educación este mes', 'cuánto gasté en educación este mes',
    [S('60.00')], { noDebe: [S('115.50'), S('0.00'), /No encontr/i] });
  await consulta('control · total del mes', 'cuanto gaste este mes?', [S('115.50')]);

  const mesActual = MESES[Number(hoy.slice(5, 7)) - 1];
  const mesAnterior = MESES[(Number(hoy.slice(5, 7)) + 10) % 12];
  const ajenos = MESES.filter((m) => m !== mesActual && m !== mesAnterior);
  await consulta('recomendaciones · solo nombra el mes en curso y el anterior', 'dame recomendaciones',
    [/./], { noDebe: [new RegExp('\\b(' + ajenos.join('|') + ')\\b', 'i'), /\b(bajaste|redujiste|reduciste|disminu\w*|reducci[oó]n)/i] });
} catch (e) {
  errorFatal = e;
  console.error('\nNo se pudo medir: ' + e.message);
} finally {
  await limpiar();
}

console.log(`\nResultado: ${fallos.length ? fallos.length + ' fallo(s): ' + fallos.join(' · ') : 'todo PASS'}`);
process.exit(fallos.length ? 1 : errorFatal ? 2 : 0);
