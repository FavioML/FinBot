// Etapa 2 del agente: SOMBRA en producción (`NETO_AGENTE=sombra`, 14-dic-2026).
//
// La persona recibe la respuesta del router, como siempre. El agente corre en paralelo, NO
// escribe nada y no le manda nada a nadie: su respuesta y la del router quedan juntas en la tabla
// `agente_sombra` para compararlas a las dos semanas (`memory/reports/neto-agente-sombra-*.md`).
//
// Cuatro decisiones que no conviene "simplificar":
//
//  · Sin `await` en el camino del mensaje. El agente tarda 2-5 s; esperarlo sumaría eso a cada
//    respuesta del router, que es justo lo que la sombra no puede cambiar. `iniciarSombra` arranca
//    la promesa y `cerrarSombra` (que llama el envoltorio de `procesarMensajeLibre`, también sin
//    `await`) la espera y escribe la fila. Ninguna de las dos lanza nunca.
//  · Las dos respuestas van a una TABLA y no al log. El texto lleva cifras de la persona y los
//    logs no pasan por el borrado de cuenta; la tabla sí (migración 097, `borrar_cuenta_total`).
//    Por lo mismo el log de acá lleva metadatos y nunca cifras: ni el texto ni los `sobrantes`
//    de la guarda, que SON cifras.
//  · Quien está en el muro no entra. El agente revisa el muro con `respuestaMuroSiCorresponde`,
//    que además de contestar emite `wa_muro_lectura` a PostHog; el router ya la emitió en ese
//    turno, así que correr el agente la contaría dos veces. Y no hay nada que comparar: los dos
//    contestan el muro.
//  · Tope de turnos en vuelo. La caída del 13-oct fue por Disk IO del plan Free, y cada turno del
//    agente lee todas las transacciones del rango. Con el volumen medido el tope no se toca nunca;
//    existe para que una ráfaga (un harness, un usuario pegando 30 mensajes) no se vuelva una
//    ráfaga de lecturas pesadas. Lo que se salta deja una línea de log, no una fila.

const { supabase } = require('../../lib/db');
const log = require('../../lib/logger');
const { estaEnMuro } = require('../../lib/trial');

const TIMEOUT_MS = 45000;
const TECHO_MS = 5 * 60 * 1000;
const MAX_EN_VUELO = 3;
const LARGO_MAX = 4000;   // una respuesta de WhatsApp no llega a esto; es tope, no recorte habitual
let enVuelo = 0;

function modoSombra() {
  return String(process.env.NETO_AGENTE || 'off').trim().toLowerCase() === 'sombra';
}

/**
 * Arranca el agente en paralelo si corresponde. Devuelve el "turno de sombra" o `null`.
 * Nunca lanza y nunca espera al agente.
 */
function iniciarSombra({ msg, usuario, from, ctx, historialConv, intencion }) {
  try {
    if (!modoSombra() || !usuario || !usuario.id) return null;
    const agente = require('./index');
    if (!agente.debeIntentar(intencion)) return null;
    if (estaEnMuro(usuario)) return null;
    if (enVuelo >= MAX_EN_VUELO) {
      // warn y no info: un tope lleno es el experimento perdiendo datos, y se tiene que ver.
      log.warn({ tag: 'AGENTE_SOMBRA', saltado: 'tope_en_vuelo', enVuelo }, 'Sombra saltada: demasiados turnos en vuelo');
      return null;
    }
    enVuelo++;
    const inicio = Date.now();
    let reloj;
    const ms = Number(process.env.NETO_AGENTE_SOMBRA_TIMEOUT_MS) || TIMEOUT_MS;
    const tope = new Promise((_, rechazar) => { reloj = setTimeout(() => rechazar(new Error('timeout ' + ms + 'ms')), ms); });
    // `registrar: false`: una propuesta del agente NO queda pendiente, así que un "sí" posterior
    // no puede ejecutar nada. Copia de `usuario` para que el agente no vea lo que el router le
    // escribe a la fila en memoria a mitad del turno (la continuación sincroniza el plan).
    const corrida = agente.atender({
      msg, usuario: { ...usuario }, from, ctx: { supabase: ctx && ctx.supabase }, historialConv: historialConv || [],
      registrar: false, intencionRouter: intencion,
    });
    const promesa = Promise.race([corrida, tope])
      .then((r) => ({ ok: true, r }), (e) => ({ ok: false, error: e }))
      .finally(() => clearTimeout(reloj));
    // El tope cuenta corridas VIVAS, así que se libera cuando termina la corrida y no cuando vence
    // el timeout: la perdedora sigue llamando a OpenAI (60 s y 3 reintentos por llamada en
    // lib/ai.js) y leyendo transacciones. Liberarlo al timeout dejaba 12 vivas con el contador
    // en 0 tras cuatro ráfagas (revisión adversarial del 14-dic-2026), que es justo lo que el
    // tope existe para impedir. El `catch` además evita el unhandledRejection de la perdedora,
    // que en este proceso es un crash.
    // Techo duro: si la corrida no termina NUNCA (lecturas de supabase-js sin timeout con la base
    // colgada, como el 13-oct), el lugar se devuelve a los 5 minutos igual. Sin esto, tres
    // corridas colgadas apagaban la sombra hasta el próximo deploy sin que nada lo dijera.
    let liberado = false;
    const liberar = () => { if (!liberado) { liberado = true; enVuelo--; clearTimeout(techo); } };
    const techo = setTimeout(() => {
      log.warn({ tag: 'AGENTE_SOMBRA', techoMs: TECHO_MS }, 'Sombra colgada: se libera su lugar sin que haya terminado');
      liberar();
    }, TECHO_MS);
    if (techo.unref) techo.unref();
    corrida.catch(() => {}).finally(liberar);
    return { promesa, inicio, usuarioId: usuario.id, msg, intencion };
  } catch (e) {
    log.warn({ tag: 'AGENTE_SOMBRA', err: e.message }, 'No se pudo iniciar la sombra');
    return null;
  }
}

const recortar = (s) => (s == null ? null : String(s).slice(0, LARGO_MAX));

/** Fila de `agente_sombra` a partir del resultado del agente. Pura, para poder probarla. */
function filaSombra(turno, resultado, respuestaRouter, latenciaMs) {
  const base = {
    usuario_id: turno.usuarioId,
    mensaje: recortar(turno.msg),
    intent_router: turno.intencion || null,
    respuesta_router: recortar(typeof respuestaRouter === 'string' ? respuestaRouter : null),
    latencia_agente_ms: latenciaMs,
    modelo: require('./index').MODELO,
  };
  if (!resultado.ok) {
    return { ...base, desenlace: 'error', error: recortar(resultado.error && resultado.error.message ? resultado.error.message : String(resultado.error)) };
  }
  const r = resultado.r || {};
  const tools = (r.traza || []).filter((t) => t && t.tool).map((t) => ({ tool: t.tool, args: t.args || {} }));
  let desenlace = 'respuesta';
  if (r.derivar) desenlace = 'derivo';
  else if (r.propuesta) desenlace = 'propuesta';
  else if (r.noSoportado) desenlace = 'no_soportado';
  else if (r.muro) desenlace = 'muro';
  else if (r.errorTool) desenlace = 'error_tool';
  else if (r.guardaRechazo) desenlace = 'guarda';
  else if (r.agotado) desenlace = 'agotado';
  return {
    ...base,
    desenlace,
    respuesta_agente: recortar(r.derivar ? null : r.respuesta),
    motivo_derivar: r.derivar ? recortar(r.motivo) : null,
    herramientas: tools,
    guarda_sobrantes: r.guardaRechazo || null,
    propuesta: r.propuesta || null,
    error: r.errorTool ? recortar(r.errorTool) : null,
    llamadas: r.uso ? r.uso.llamadas : null,
    tokens_prompt: r.uso ? r.uso.prompt : null,
    tokens_cached: r.uso ? r.uso.cached : null,
    tokens_completion: r.uso ? r.uso.completion : null,
  };
}

/**
 * Espera al agente y guarda la fila. Se llama SIN `await` desde el envoltorio de
 * `procesarMensajeLibre`. Nunca lanza: cualquier fallo queda en el log, sin cifras.
 */
async function cerrarSombra(turno, respuestaRouter, { routerLanzo = false } = {}) {
  try {
    if (!turno || !turno.promesa) return;
    const resultado = await turno.promesa;
    const fila = filaSombra(turno, resultado, respuestaRouter, Date.now() - turno.inicio);
    // `respuesta_router` null dice "no hubo texto"; esto separa el caso en que el router LANZÓ.
    if (routerLanzo) fila.error = recortar('router lanzó' + (fila.error ? ' · ' + fila.error : ''));
    // supabase-js no lanza: el error viene en el objeto y hay que leerlo.
    const { error } = await supabase.from('agente_sombra').insert(fila);
    if (error) {
      log.warn({ tag: 'AGENTE_SOMBRA', err: error.message, code: error.code }, 'No se pudo guardar la fila de sombra');
      return;
    }
    log.info({ tag: 'AGENTE_SOMBRA', router: fila.intent_router, desenlace: fila.desenlace, tools: (fila.herramientas || []).map((t) => t.tool),
      latenciaMs: fila.latencia_agente_ms, llamadas: fila.llamadas, guarda: !!fila.guarda_sobrantes }, 'Sombra guardada');
  } catch (e) {
    log.warn({ tag: 'AGENTE_SOMBRA', err: e && e.message }, 'Falló el cierre de la sombra');
  }
}

module.exports = { iniciarSombra, cerrarSombra, filaSombra, modoSombra, MAX_EN_VUELO, _enVuelo: () => enVuelo };
