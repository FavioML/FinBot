#!/usr/bin/env node
/**
 * AGENTE EN SOMBRA contra PRODUCCIÓN y por el webhook real (etapa 2, 14-dic-2026,
 * `memory/reports/neto-agente-2026-12-13.md`).
 *
 * Lo que tiene que ser cierto con `NETO_AGENTE=sombra`:
 *   1. la persona recibe EXACTAMENTE lo mismo que con `off` (mismo texto, misma plata en la base);
 *   2. cada turno que el router manda al agente deja una fila en `agente_sombra` cuya
 *      `respuesta_router` es, byte a byte, lo que se envió, y trae la respuesta del agente;
 *   3. un turno que no es del agente (un registro) no deja fila;
 *   4. un "sí" después de un pedido de configuración no ejecuta nada del agente;
 *   5. al borrar el usuario no queda ninguna fila de sombra suya.
 *
 * Se corre DOS veces, una por modo, y la segunda compara contra la primera:
 *
 *   node qa-e2e/qa-agente-sombra-prod.mjs --modo off    --salida ../sombra-off.json
 *   (poner NETO_AGENTE=sombra en Railway y esperar el reinicio)
 *   node qa-e2e/qa-agente-sombra-prod.mjs --modo sombra --comparar ../sombra-off.json
 *
 * El modo que dice `--modo` se contrasta con la variable de Railway: si no coinciden, exit 2.
 * Siembra un usuario efímero en prueba Pro (molde de `qa-gasto-mayor-presupuestos-prod.mjs`) y lo
 * borra. **Lo que deja:** las filas sembradas en `borrados_auditoria` (append-only).
 *
 * exit 0 = todo pasa · 1 = algo falla · 2 = no pudo medir. NO va al canary: pasa por OpenAI y escribe.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

const RAILWAY = { P: 'e2aac0f3-c2ee-4347-892c-b36d8c76929e', S: '1085b433-8f29-4487-9ce7-3a66b64ef244', E: '1600a753-bc8c-492c-aca7-27fdac946747' };
const WEBHOOK = process.env.NETO_WEBHOOK || 'https://api.neto.pe/webhook';
const ESPERA_MS = 90000;
const COLA_MS = 4000;
const ESPERA_SOMBRA_MS = 70000;

const arg = (k) => { const i = process.argv.indexOf('--' + k); return i === -1 ? null : process.argv[i + 1]; };
const MODO = arg('modo');
if (MODO !== 'off' && MODO !== 'sombra') { console.error('Uso: --modo off|sombra [--salida f.json] [--comparar f.json]'); process.exit(2); }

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
    contacts: [{ wa_id: from, profile: { name: 'QA Sombra' } }],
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

/** La respuesta a ESTE mensaje, atada por `conversaciones.id`, con la latencia según la base. */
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
  const ms = new Date(resp[0].created_at) - new Date(entrante.created_at);
  return { entranteId: resp[resp.length - 1].id, texto: resp.map((f) => f.mensaje).join('\n---\n'), ms };
}

let vars, sb;
try {
  vars = await credenciales();
  sb = db(vars);
} catch (e) { console.error('No se pudo medir: ' + e.message); process.exit(2); }

const modoRailway = String(vars.NETO_AGENTE || 'off').trim().toLowerCase();
console.log('NETO_AGENTE en Railway: ' + modoRailway + ' · modo pedido: ' + MODO);
if (modoRailway !== MODO) { console.error('El modo de Railway no es el pedido: no se puede atribuir el resultado.'); process.exit(2); }

const sufijo = crypto.randomBytes(4).toString('hex');
let n = 0, u = null, whatsapp = null, piso = 0, limpio = false;

async function decir(texto) {
  const st = await enviarTexto(vars.META_APP_SECRET, whatsapp, texto, `wamid.qa-sombra-${sufijo}-${++n}`);
  if (st !== 200) throw new Error('el webhook devolvió HTTP ' + st);
  const r = await esperarRespuesta(sb, u.id, texto, piso);
  piso = r.entranteId;
  console.log(`    > ${JSON.stringify(texto)}  (${r.ms ?? '?'} ms)\n    < ${r.texto === null ? '(sin respuesta)' : JSON.stringify(r.texto.slice(0, 300))}`);
  return r;
}

async function estadoPlata() {
  const tx = await sb.select('transacciones', `usuario_id=eq.${u.id}&select=tipo,monto,comercio,categoria,subcategoria,fecha&order=id.asc`);
  const pres = await sb.select('presupuestos', `usuario_id=eq.${u.id}&select=categoria,subcategoria,monto_limite&order=categoria.asc,subcategoria.asc.nullsfirst`);
  return { tx: tx.map((t) => [t.tipo, Number(t.monto), t.comercio, t.categoria, t.subcategoria].join('|')).sort(), pres: pres.map((p) => [p.categoria, p.subcategoria, Number(p.monto_limite)].join('|')).sort() };
}

async function limpiar() {
  if (limpio || !u) return;
  limpio = true;
  console.log('\nLimpieza');
  try {
    for (const t of ['transacciones', 'transacciones_eliminadas', 'presupuestos', 'conversaciones', 'notificaciones', 'notification_deliveries', 'nlp_errors']) await sb.del(t, `usuario_id=eq.${u.id}`);
    // La sombra NO se borra a mano: se deja a la FK (ON DELETE CASCADE) para ver que la cubre.
    await sb.del('usuarios', `id=eq.${u.id}`);
    const quedan = await sb.select('usuarios', `id=eq.${u.id}&select=id`);
    check(quedan.length === 0, 'se borró el usuario efímero', quedan.length ? 'QUEDÓ ' + u.id : '');
    const sombras = await sb.select('agente_sombra', `usuario_id=eq.${u.id}&select=id`);
    check(sombras.length === 0, 'no quedó ninguna fila de sombra del usuario borrado', sombras.length + ' filas');
  } catch (e) { check(false, 'limpieza', e.message + ' · revisa ' + u.id); }
}

const hoyLima = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
const enDias = (d) => new Date(Date.now() + d * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Lima' });

// Los turnos. `agente: true` = el router lo manda a una lectura/configuración/ayuda, o sea que en
// sombra tiene que dejar fila. El registro y el "sí" quedan del lado del router.
const TURNOS = [
  { texto: 'gasté 15 en taxi', agente: false },
  { texto: '¿En qué gasté más este mes?', agente: true },
  { texto: 'cuánto llevo gastado en delivery este mes', agente: true },
  { texto: 'como voy con mis presupuestos', agente: true },
  { texto: 'ponme un presupuesto de 200 para delivery', agente: true },
  { texto: 'sí', agente: null },   // depende del router; lo que importa es que el agente no escriba
];

let errorFatal = null;
const salida = { modo: MODO, turnos: [], estado: null };
try {
  whatsapp = '510000' + String(Math.floor(Math.random() * 1e6)).padStart(6, '0');
  u = await sb.insert('usuarios', {
    whatsapp, nombre: 'QA Sombra', is_test_user: true, onboarding_completado: true, onboarding_paso: 0,
    plan: 'premium', trial_estado: 'activo', trial_inicio: new Date(Date.now() - 2 * 86400000).toISOString(), trial_vence: enDias(5),
    recordatorios_activos: false,
  });
  console.log('usuario efímero ' + u.id + ' (en prueba Pro)');
  const hoy = hoyLima();
  const [Y, M] = hoy.split('-').map(Number);
  const tx = (comercio, monto, categoria, subcategoria = null) => sb.insert('transacciones', {
    usuario_id: u.id, tipo: 'gasto', monto, monto_pen: monto, moneda: 'PEN', comercio, categoria, subcategoria, fecha: hoy, confirmado: true,
  });
  await tx('Alquiler depa', 800, 'Vivienda', 'Alquiler');
  await tx('Wong', 300, 'Alimentación', 'Supermercado');
  await tx('Rappi', 120, 'Alimentación', 'Delivery');
  await tx('PedidosYa', 100, 'Alimentación', 'Delivery');
  await sb.insert('presupuestos', { usuario_id: u.id, categoria: 'Alimentación', subcategoria: null, monto_limite: 1500, mes: M, anio: Y, alerta_porcentaje: 80 });

  for (const t of TURNOS) {
    console.log('\n' + t.texto);
    const r = await decir(t.texto);
    check(r.texto !== null, 'hubo respuesta: ' + t.texto);
    salida.turnos.push({ texto: t.texto, respuesta: r.texto, ms: r.ms ?? null, agente: t.agente });
  }
  salida.estado = await estadoPlata();

  if (MODO === 'sombra') {
    console.log('\nFilas de sombra');
    const esperadas = TURNOS.filter((t) => t.agente === true).length;
    const hasta = Date.now() + ESPERA_SOMBRA_MS;
    let filas = [];
    while (Date.now() < hasta) {
      filas = await sb.select('agente_sombra', `usuario_id=eq.${u.id}&select=id,mensaje,intent_router,respuesta_router,respuesta_agente,desenlace,herramientas,propuesta,latencia_agente_ms&order=id.asc`);
      if (filas.length >= esperadas) break;
      await dormir(3000);
    }
    for (const t of salida.turnos) {
      const f = filas.filter((x) => x.mensaje === t.texto);
      if (t.agente === false) { check(f.length === 0, 'sin fila para un turno que no es del agente: ' + t.texto, f.length + ' filas'); continue; }
      if (t.agente === null) { t.fila = f[0] || null; continue; }
      check(f.length === 1, 'una fila de sombra para: ' + t.texto, f.length + ' filas');
      if (!f.length) continue;
      check(f[0].respuesta_router === t.respuesta, 'respuesta_router es lo que se envió: ' + t.texto,
        f[0].respuesta_router === t.respuesta ? '' : JSON.stringify(f[0].respuesta_router).slice(0, 120));
      check(f[0].desenlace !== 'error', 'el agente contestó sin error: ' + t.texto, f[0].desenlace);
      check(f[0].desenlace === 'derivo' || !!f[0].respuesta_agente, 'la fila trae la respuesta del agente: ' + t.texto);
      console.log(`    agente (${f[0].desenlace}, ${f[0].latencia_agente_ms} ms): ${JSON.stringify(String(f[0].respuesta_agente || f[0].desenlace).slice(0, 200))}`);
      t.fila = f[0];
    }
  }

  const comparar = arg('comparar');
  if (comparar) {
    console.log('\nComparación contra ' + comparar);
    const prev = JSON.parse(fs.readFileSync(comparar, 'utf8'));
    // El link de activación lleva un token firmado POR USUARIO, y cada corrida siembra uno nuevo:
    // es lo único que cambia entre dos corridas en `off` (medido el 14-dic). Se enmascara solo eso.
    const norm = (r) => (r == null ? r : r.replace(/([?&]t=)[^\s&]+/g, '$1<token>'));
    for (const t of salida.turnos) {
      const p = prev.turnos.find((x) => x.texto === t.texto);
      check(!!p && norm(p.respuesta) === norm(t.respuesta), `misma respuesta en ${prev.modo} y ${MODO}: ${t.texto}`,
        p && norm(p.respuesta) !== norm(t.respuesta) ? `${prev.modo}=${JSON.stringify(p.respuesta).slice(0, 100)} · ${MODO}=${JSON.stringify(t.respuesta).slice(0, 100)}` : '');
    }
    check(JSON.stringify(prev.estado) === JSON.stringify(salida.estado), `misma plata en la base en ${prev.modo} y ${MODO}`,
      JSON.stringify(prev.estado) === JSON.stringify(salida.estado) ? '' : JSON.stringify({ antes: prev.estado, ahora: salida.estado }).slice(0, 300));
    const media = (l) => Math.round(l.reduce((s, x) => s + (x.ms || 0), 0) / l.length);
    console.log(`  latencia media de la respuesta: ${prev.modo} ${media(prev.turnos)} ms · ${MODO} ${media(salida.turnos)} ms`);
  }
} catch (e) {
  errorFatal = e;
  console.error('\nNo se pudo medir: ' + e.message);
} finally {
  await limpiar();
}

const archivo = arg('salida');
if (archivo) { fs.writeFileSync(archivo, JSON.stringify(salida, null, 2)); console.log('\nguardado en ' + archivo); }
console.log(`\nResultado: ${fallos.length ? fallos.length + ' fallo(s): ' + fallos.join(' · ') : 'todo PASS'}`);
process.exit(fallos.length ? 1 : errorFatal ? 2 : 0);
