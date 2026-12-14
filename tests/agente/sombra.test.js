import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

/**
 * Etapa 2 del agente: SOMBRA. Lo que fija este archivo es lo que la sombra promete y que nadie ve
 * en producción si se rompe:
 *
 *   · la persona recibe EXACTAMENTE lo que contesta el router, con la sombra prendida o apagada;
 *   · el turno no espera al agente (un agente colgado no demora la respuesta);
 *   · la fila guarda la respuesta del router que se envió y la del agente, y nada más escribe;
 *   · `on` no está cableado en este build: se comporta como `off`;
 *   · quien está en el muro no entra (el gate del muro emite analytics: contaría doble);
 *   · ningún fallo de la sombra (insert con error, agente que rechaza) llega a la persona.
 */

// ─── Singletons parchados ANTES de requerir el SUT (patrón de ayuda-temas.test.js) ───
require('../../lib/support-tickets').obtenerSesionAbierta = vi.fn().mockResolvedValue(null);
require('../../gmail').obtenerCuentasGmail = vi.fn().mockResolvedValue([]);
require('../../gmail').tieneGmailConectado = vi.fn().mockResolvedValue(false);
require('../../helpers/db-helpers').obtenerHistorial = vi.fn().mockResolvedValue([]);
require('../../helpers/db-helpers').guardarMensaje = vi.fn().mockResolvedValue(undefined);
require('../../lib/neto-prompt').construirNetoPrompt = vi.fn(() => 'PROMPT');
require('../../services/survey-triggers').marcarRespuestaProactiva = vi.fn().mockResolvedValue(undefined);
require('../../lib/admin-notify').notificarAdmin = vi.fn().mockResolvedValue(undefined);
require('../../lib/admin-notify').notificarErrorAdmin = vi.fn().mockResolvedValue(undefined);
require('../../lib/error-monitor').registrarError = vi.fn().mockResolvedValue(undefined);
const capture = vi.fn();
require('../../lib/analytics').capture = capture;

let escrituras = [];
let errorInsertSombra = null;
function chain(tabla) {
  const q = { tabla, op: null, patch: null };
  const c = {};
  for (const m of ['select', 'order', 'limit', 'gte', 'lte', 'in', 'is', 'not', 'neq', 'ilike', 'single', 'maybeSingle', 'eq', 'range']) c[m] = vi.fn(() => c);
  c.update = vi.fn((p) => { q.op = 'update'; q.patch = p; return c; });
  c.insert = vi.fn((p) => { q.op = 'insert'; q.patch = p; return c; });
  c.upsert = vi.fn((p) => { q.op = 'upsert'; q.patch = p; return c; });
  c.delete = vi.fn(() => { q.op = 'delete'; return c; });
  c.then = (onF, onR) => Promise.resolve().then(() => {
    if (q.op) escrituras.push(q);
    if (tabla === 'agente_sombra' && errorInsertSombra) return { data: null, error: errorInsertSombra };
    return { data: q.op ? [{ id: 'fila' }] : [], error: null, count: 0 };
  }).then(onF, onR);
  return c;
}
require('../../lib/db').supabase = { from: vi.fn((t) => chain(t)) };

// Dos modelos detrás del mismo cliente: el router (sin la tool `derivar`) y el agente (con ella).
// El agente contesta cuando el test lo suelta, para probar que el turno no lo espera.
let soltarAgente = null;
let rechazarAgente = null;
const llamadasAgente = [];
const crearCompletion = vi.fn(async (req) => {
  const esAgente = (req.tools || []).some((t) => t.function && t.function.name === 'derivar');
  if (!esAgente) return { choices: [{ message: { tool_calls: [{ id: 'r1', function: { name: 'social_response', arguments: JSON.stringify({ action: 'help' }) } }] } }] };
  llamadasAgente.push(req);
  return new Promise((res, rej) => {
    soltarAgente = (texto) => res({ choices: [{ message: { content: texto } }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
    rechazarAgente = rej;
  });
});
require('../../lib/ai').openai = { chat: { completions: { create: crearCompletion } } };

const { procesarMensajeLibre } = require('../../handlers/message-processor');
const sombra = require('../../handlers/agente/sombra');

const EN_TRIAL = { id: 'u-t', nombre: 'Ana', plan: 'premium', trial_estado: 'activo', trial_vence: '2099-01-01', supabase_auth_id: 'auth-t', whatsapp: '51999' };
const EN_MURO = { id: 'u-m', nombre: 'Ana', plan: 'free', trial_estado: 'vencido', trial_vence: '2026-09-01', supabase_auth_id: 'auth-m', whatsapp: '51998' };
const esperar = () => new Promise((r) => setTimeout(r, 20));
const filasSombra = () => escrituras.filter((e) => e.tabla === 'agente_sombra');

const MODO_ANTES = process.env.NETO_AGENTE;
beforeEach(() => {
  escrituras = []; errorInsertSombra = null; llamadasAgente.length = 0; soltarAgente = null; rechazarAgente = null;
  crearCompletion.mockClear(); capture.mockClear();
});
afterEach(async () => {
  // No dejar un agente colgado entre tests: el contador de vuelos es de módulo.
  if (soltarAgente) soltarAgente('fin');
  await esperar();
  if (MODO_ANTES === undefined) delete process.env.NETO_AGENTE; else process.env.NETO_AGENTE = MODO_ANTES;
});

describe('sombra: la persona recibe lo mismo y el turno no espera al agente', () => {
  it('off: el agente no corre y no hay fila', async () => {
    delete process.env.NETO_AGENTE;
    const r = await procesarMensajeLibre('ayuda', { ...EN_TRIAL }, '51999');
    expect(typeof r).toBe('string');
    expect(llamadasAgente).toHaveLength(0);
    await esperar();
    expect(filasSombra()).toHaveLength(0);
  });

  it('sombra: misma respuesta que off, sin esperar al agente, y la fila guarda las dos', async () => {
    delete process.env.NETO_AGENTE;
    const rOff = await procesarMensajeLibre('ayuda', { ...EN_TRIAL }, '51999');

    process.env.NETO_AGENTE = 'sombra';
    // El agente NO contestó todavía y el turno ya resolvió: si lo esperara, esto colgaría.
    const rSombra = await procesarMensajeLibre('ayuda', { ...EN_TRIAL }, '51999');
    expect(rSombra).toBe(rOff);
    await esperar();
    expect(llamadasAgente).toHaveLength(1);
    expect(filasSombra(), 'la fila no puede escribirse antes de que el agente conteste').toHaveLength(0);

    soltarAgente('Puedo responder preguntas sobre tus gastos.');
    soltarAgente = null;
    await esperar();
    const filas = filasSombra();
    expect(filas).toHaveLength(1);
    const f = filas[0].patch;
    expect(f.respuesta_router).toBe(rOff);
    expect(f.respuesta_agente).toBe('Puedo responder preguntas sobre tus gastos.');
    expect(f.intent_router).toBe('ayuda');
    expect(f.usuario_id).toBe('u-t');
    expect(f.desenlace).toBe('respuesta');
    expect(f.mensaje).toBe('ayuda');
    // La única escritura que agrega la sombra es su propia fila.
    expect(escrituras.filter((e) => e.tabla !== 'agente_sombra').map((e) => e.tabla)).toEqual([]);
  });

  it('on NO está cableado en este build: se comporta como off', async () => {
    process.env.NETO_AGENTE = 'on';
    await procesarMensajeLibre('ayuda', { ...EN_TRIAL }, '51999');
    await esperar();
    expect(llamadasAgente).toHaveLength(0);
    expect(filasSombra()).toHaveLength(0);
  });

  it('el muro no entra: ni agente, ni fila, ni un evento de muro de más', async () => {
    process.env.NETO_AGENTE = 'sombra';
    const antes = capture.mock.calls.length;
    await procesarMensajeLibre('ayuda', { ...EN_MURO }, '51998');
    await esperar();
    expect(llamadasAgente).toHaveLength(0);
    expect(filasSombra()).toHaveLength(0);
    const murosDeLaSombra = capture.mock.calls.slice(antes).filter((c) => c[1] === 'wa_muro_lectura').length;
    expect(murosDeLaSombra).toBe(0);
  });

  it('un insert con error no lanza ni cambia nada para la persona', async () => {
    process.env.NETO_AGENTE = 'sombra';
    errorInsertSombra = { message: 'relation "agente_sombra" does not exist', code: '42P01' };
    const r = await procesarMensajeLibre('ayuda', { ...EN_TRIAL }, '51999');
    expect(typeof r).toBe('string');
    soltarAgente('x'); soltarAgente = null;
    await esperar();
    // Llegó a intentar el insert (y lo leyó como error, sin reventar el proceso).
    expect(filasSombra()).toHaveLength(1);
  });

  it('un agente que rechaza deja fila de error, sin texto del agente', async () => {
    process.env.NETO_AGENTE = 'sombra';
    await procesarMensajeLibre('ayuda', { ...EN_TRIAL }, '51999');
    await esperar();
    rechazarAgente(new Error('openai 500')); soltarAgente = null;
    await esperar();
    const f = filasSombra()[0].patch;
    expect(f.desenlace).toBe('error');
    expect(f.error).toContain('openai 500');
    expect(f.respuesta_agente).toBeUndefined();
  });
});

describe('sombra: el tope de turnos en vuelo', () => {
  it('pasado el tope, el turno siguiente no lanza agente', async () => {
    process.env.NETO_AGENTE = 'sombra';
    const sueltas = [];
    for (let i = 0; i < sombra.MAX_EN_VUELO; i++) {
      await procesarMensajeLibre('ayuda', { ...EN_TRIAL }, '51999');
      await esperar();
      sueltas.push(soltarAgente);
    }
    expect(llamadasAgente).toHaveLength(sombra.MAX_EN_VUELO);
    await procesarMensajeLibre('ayuda', { ...EN_TRIAL }, '51999');
    await esperar();
    expect(llamadasAgente, 'el tope no frenó un turno de más').toHaveLength(sombra.MAX_EN_VUELO);
    for (const s of sueltas) s('ok');
    soltarAgente = null;
    await esperar();
    expect(sombra._enVuelo()).toBe(0);
  });

  it('una corrida que perdió contra el timeout SIGUE ocupando su lugar hasta terminar', async () => {
    // La perdedora sigue llamando a OpenAI y leyendo transacciones: si el tope la soltara al
    // timeout, una ráfaga con OpenAI lento juntaría corridas vivas sin límite.
    process.env.NETO_AGENTE = 'sombra';
    process.env.NETO_AGENTE_SOMBRA_TIMEOUT_MS = '20';
    try {
      const sueltas = [];
      for (let i = 0; i < sombra.MAX_EN_VUELO; i++) {
        await procesarMensajeLibre('ayuda', { ...EN_TRIAL }, '51999');
        await esperar();
        sueltas.push(soltarAgente);
      }
      await new Promise((r) => setTimeout(r, 60));
      await esperar();
      // Vencieron las tres: cada una dejó su fila de error de timeout…
      expect(filasSombra().map((f) => f.patch.error)).toEqual(Array(sombra.MAX_EN_VUELO).fill('timeout 20ms'));
      // …pero siguen vivas, así que siguen contando y el turno siguiente no lanza otra.
      expect(sombra._enVuelo()).toBe(sombra.MAX_EN_VUELO);
      await procesarMensajeLibre('ayuda', { ...EN_TRIAL }, '51999');
      await esperar();
      expect(llamadasAgente).toHaveLength(sombra.MAX_EN_VUELO);
      for (const s of sueltas) s('ok');
      soltarAgente = null;
      await esperar();
      expect(sombra._enVuelo()).toBe(0);
    } finally {
      delete process.env.NETO_AGENTE_SOMBRA_TIMEOUT_MS;
    }
  });
});
