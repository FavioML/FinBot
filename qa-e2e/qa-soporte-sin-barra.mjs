// E2E — "soporte" escrito sin la barra abre el ticket (09-dic-2026).
//
// Por qué existe. El fallback genérico dice que se escriba /soporte en negrita, y en WhatsApp la
// barra no se lee como obligatoria. El 25-nov y el 08-dic dos personas escribieron "soporte" y
// recibieron el mismo fallback, sin ticket y sin aviso al admin; una preguntaba antes de contratar.
//
// Qué cubre que los tests unitarios no: el pipeline entero del webhook (HMAC → intercepts →
// comandos → modo soporte → NLP) con la fila real del usuario QA y un historial ADVERSO (el
// propio fallback recién contestado, que es justo la situación de los dos casos reales). Que
// ningún intercept anterior a la cascada de comandos se quede con la palabra.
//
// Control: "¿tienen soporte?" es una pregunta y la contesta el bot, sin abrir ticket. Contra el
// código anterior a 7820a62, el caso principal sale FAIL (recibe el fallback).
//
// Corre en proceso con `webhook-harness.mjs`: valida el CÓDIGO del working tree contra la base
// de producción. Usuario QA (is_test_user), WhatsApp y Telegram capturados, nada sale.
//
// Correr:  node qa-e2e/qa-soporte-sin-barra.mjs   (desde app/)  → exit 0 si todo pasa.

import { startWebhookHarness } from './webhook-harness.mjs';
import { cerrar } from './lib/veredicto.mjs';

const QA_ID = 'ded7e219-e5fd-4ff4-b5a3-3cd5cdffd172';
const QA_WA = 'qa-test-dashboard';
const TEXTO = 'qa-e2e sin-barra: quiero saber si mi pareja puede ver el dashboard';

const fallas = [];
let medidos = 0;
function check(ok, etiqueta, detalle = '') {
  medidos++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${etiqueta}${detalle ? '  (' + String(detalle).replace(/\n/g, ' ').slice(0, 140) + ')' : ''}`);
  if (!ok) fallas.push(etiqueta);
}

const h = await startWebhookHarness();
const sb = h.supabase;

async function ticketsQA() {
  const { data, error } = await sb.from('tickets_soporte')
    .select('id, estado').eq('usuario_id', QA_ID).order('created_at', { ascending: false });
  if (error) throw new Error('no pude leer los tickets del QA: ' + error.message);
  return data || [];
}
async function limpiar() {
  const { error } = await sb.from('tickets_soporte').delete().eq('usuario_id', QA_ID);
  if (error) throw new Error('no pude limpiar los tickets del QA: ' + error.message);
}
async function decir(texto) {
  const antes = h.sent.length;
  await h.postText(texto, QA_WA);
  return h.waitForReply(antes);
}

let inconcluso = null;
try {
  const { data: u0, error: eU } = await sb.from('usuarios').select('is_test_user').eq('id', QA_ID).maybeSingle();
  if (eU || !u0 || u0.is_test_user !== true) throw new Error('el usuario del harness no es de prueba: no sigo');
  await limpiar();

  // Historial adverso: la misma secuencia de los casos reales. Una pregunta que el bot no sabe
  // contestar recibe el fallback que dice "escribe /soporte".
  await decir('o solo eres para el control de gastos');

  // CONTROL: una pregunta sobre soporte la contesta el bot y no abre nada.
  const rPregunta = await decir('¿tienen soporte?');
  check(!/Modo soporte activado/.test(rPregunta), 'CONTROL: "¿tienen soporte?" no abre el modo soporte', rPregunta);
  check((await ticketsQA()).length === 0, 'CONTROL: y no deja ticket');

  const rAbre = await decir('soporte');
  check(/Modo soporte activado/.test(rAbre), '"soporte" sin barra abre el modo soporte', rAbre);
  let [t] = await ticketsQA();
  check(Boolean(t), 'y nace el ticket', t && t.estado);

  const tgAntes = h.telegrams.length;
  const rMsg = await decir(TEXTO);
  check(/Recibido|Enviado al equipo/.test(rMsg), 'lo que escribe después llega al equipo', rMsg);
  check(h.telegrams.slice(tgAntes).some((x) => x.includes(TEXTO)), 'el admin recibe el aviso (Telegram capturado)');

  const rSalir = await decir('/salir');
  check(/Saliste del modo soporte/.test(rSalir), '/salir la saca del modo soporte', rSalir);
  await limpiar();

  // La frase completa también, dentro de una sesión nueva.
  const rFrase = await decir('Quiero hablar con una persona');
  check(/Modo soporte activado/.test(rFrase), '"Quiero hablar con una persona" abre el modo soporte', rFrase);
  await decir('/salir');
} catch (e) {
  inconcluso = e.message;
} finally {
  try { await limpiar(); } catch (e) { inconcluso = inconcluso || e.message; }
  await h.close();
}

cerrar({ nombre: 'qa-soporte-sin-barra', fallas, medidos, inconcluso });
process.exit(process.exitCode || 0);
