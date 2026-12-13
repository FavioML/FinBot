import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

/**
 * Dos lecturas del chat que respondían otra pregunta (13-dic-2026, evaluación agente vs router,
 * `memory/reports/neto-agente-2026-12-13.md`):
 *
 *  - "¿En qué gasté más?" devolvía la TRANSACCIÓN más grande ("Alquiler S/ 1400") en vez de la
 *    categoría con más gasto, y siempre del mes en curso aunque se pidiera "el mes pasado".
 *  - "cómo voy con mis presupuestos" caía en el balance del mes (ingresos menos gastos).
 *
 * El render de presupuestos con subcategoría y el borrado por subcategoría están en
 * `tests/services/budget.test.js` y `tests/handlers/resolucion-de-filas.test.js`.
 */

require('../../lib/error-monitor').registrarError = vi.fn().mockResolvedValue(undefined);
require('../../lib/analytics').capture = vi.fn();

const analytics = require('../../handlers/intents/analytics');
const { ultimoDiaMes } = require('../../lib/dates');

// Cliente falso que SÍ filtra por usuario, tipo y rango de fechas: el bug del mes vivía justo en
// el rango, y un doble que devolviera la tabla entera no lo vería.
function clienteFalso(filas) {
  return {
    from: () => {
      const filtros = [];
      let desde = 0, hasta = Infinity;
      const q = {
        select: () => q,
        eq: (c, v) => { filtros.push((f) => f[c] === v); return q; },
        gte: (c, v) => { filtros.push((f) => f[c] >= v); return q; },
        lte: (c, v) => { filtros.push((f) => f[c] <= v); return q; },
        order: () => q,
        range: (a, b) => { desde = a; hasta = b; return q; },
        then: (res, rej) => {
          const todas = filas.filter((f) => filtros.every((p) => p(f)));
          return Promise.resolve({ data: todas.slice(desde, hasta + 1), error: null, count: todas.length }).then(res, rej);
        },
      };
      return q;
    },
  };
}

let n = 0;
const tx = (fecha, monto, categoria, comercio, extra = {}) => ({ id: 't' + (++n), usuario_id: 'u-1', tipo: 'gasto', fecha, monto, monto_pen: monto, moneda: 'PEN', categoria, comercio, ...extra });
// Diciembre: la transacción más grande es Alquiler (Vivienda 1400), pero la categoría con más
// gasto es Alimentación (1500 en muchos gastos chicos). Así las dos preguntas tienen respuestas
// distintas y una no puede pasar por la otra.
const FILAS = [
  tx('2026-12-01', 1400, 'Vivienda', 'Alquiler'),
  ...Array.from({ length: 10 }, (_, i) => tx('2026-12-0' + ((i % 9) + 1), 150, 'Alimentación', 'Mercado')),
  tx('2026-12-05', 80, 'Transporte', 'Uber'),
  // Noviembre: otra cifra y otro ganador, para que "el mes pasado" no pueda responder diciembre.
  tx('2026-11-03', 900, 'Salud', 'Clínica'),
  tx('2026-11-10', 300, 'Transporte', 'Grifo'),
  tx('2026-11-12', 400, 'Transporte', 'Grifo'),
  tx('2026-11-20', 200, 'Alimentación', 'Mercado'),
  // Ruido: un ingreso y un gasto de otra persona, los dos fuera.
  tx('2026-12-02', 5000, 'Sueldo', 'Empresa', { tipo: 'ingreso' }),
  tx('2026-12-02', 9000, 'Compras', 'Otro', { usuario_id: 'u-2' }),
];

// `obtenerGastosMes` es lo que el handler viejo leía (los gastos del mes EN CURSO). Va en el ctx
// para que contra el código de antes el test falle por la respuesta equivocada y no por un
// colaborador faltante.
const ctx = () => ({
  supabase: clienteFalso(FILAS), mesActual: 12, anioActual: 2026, mE: {}, ultimoDiaMes, getEmojiCategoria: () => null,
  obtenerGastosMes: async (uid) => FILAS.filter((f) => f.usuario_id === uid && f.tipo === 'gasto' && f.fecha >= '2026-12-01'),
});
const preguntar = (msg, datos = {}) => analytics.handle({ intencion: 'ver_gasto_mayor', msg, datos, usuario: { id: 'u-1' }, from: '51999', ctx: ctx() });

describe('ver_gasto_mayor · "en qué gasté más" es la categoría, no la transacción', () => {
  it('"¿En qué gasté más este mes?" responde Alimentación con el total de la categoría', async () => {
    const r = await preguntar('¿En qué gasté más este mes?');
    expect(r).toMatch(/Alimentación, S\/ 1500\.00/);
    expect(r).not.toMatch(/gasto más grande/);
    // El top 3, en orden.
    expect(r.indexOf('1. ')).toBeLessThan(r.indexOf('Vivienda'));
    expect(r).toMatch(/2\. .*Vivienda: S\/ 1400\.00/);
    expect(r).toMatch(/3\. .*Transporte: S\/ 80\.00/);
  });

  it('"en qué gasté más el mes pasado" (mes=11) responde noviembre, no diciembre', async () => {
    const r = await preguntar('en que gaste mas el mes pasado', { mes: 11, anio: 2026 });
    expect(r).toMatch(/Salud, S\/ 900\.00/);
    expect(r).toMatch(/noviembre/);
    expect(r).not.toMatch(/1500/);
  });

  it('"cuál fue mi gasto más grande de noviembre" sigue siendo la transacción, del mes pedido', async () => {
    const r = await preguntar('cual fue mi gasto mas grande de noviembre', { mes: 11 });
    expect(r).toMatch(/gasto más grande de noviembre/);
    expect(r).toMatch(/Clínica — S\/ 900\.00/);
  });

  it('control: "cuál fue mi gasto más grande este mes" sigue dando Alquiler', async () => {
    const r = await preguntar('Cuál fue mi gasto más grande este mes');
    expect(r).toMatch(/Alquiler — S\/ 1400\.00/);
  });

  it('un mes sin año posterior al actual es del año pasado (noviembre dicho en enero de 2027 es el de 2026)', async () => {
    const r = await analytics.handle({ intencion: 'ver_gasto_mayor', msg: 'en qué gasté más en noviembre', datos: { mes: 11 }, usuario: { id: 'u-1' }, from: '51999',
      ctx: { ...ctx(), mesActual: 1, anioActual: 2027 } });
    expect(r).toMatch(/Salud, S\/ 900\.00/);
  });

  it('"Alimentación" y "Alimentacion" son una sola categoría en el ranking', async () => {
    const filas = [
      tx('2026-12-02', 300, 'Alimentación', 'Wong'), tx('2026-12-03', 250, 'Alimentacion', 'Tambo'),
      tx('2026-12-04', 400, 'Transporte', 'Grifo'),
    ];
    const r = await analytics.handle({ intencion: 'ver_gasto_mayor', msg: 'en qué gasté más', datos: {}, usuario: { id: 'u-1' }, from: '51999', ctx: { ...ctx(), supabase: clienteFalso(filas) } });
    expect(r).toMatch(/Alimentación, S\/ 550\.00/);
  });

  it('un mes fuera de 1-12 vale el mes en curso, sin "undefined"', async () => {
    for (const mes of [13, 0, -1, 'noviembre', 1.5]) {
      const r = await preguntar('en qué gasté más', { mes });
      expect(r).not.toMatch(/undefined/);
      expect(r).toMatch(/Alimentación, S\/ 1500\.00/);
    }
  });

  it('monto_pen 0 cae al monto, como antes', async () => {
    const filas = [tx('2026-12-02', 900, 'Salud', 'Clínica', { monto_pen: 0 }), tx('2026-12-03', 100, 'Transporte', 'Uber')];
    const r = await analytics.handle({ intencion: 'ver_gasto_mayor', msg: 'en qué gasté más', datos: {}, usuario: { id: 'u-1' }, from: '51999', ctx: { ...ctx(), supabase: clienteFalso(filas) } });
    expect(r).toMatch(/Salud, S\/ 900\.00/);
  });

  it('una lectura caída no se presenta como "no tienes gastos"', async () => {
    const caido = { from: () => { const q = { select: () => q, eq: () => q, gte: () => q, lte: () => q, order: () => q, range: () => q, then: (res) => Promise.resolve({ data: null, error: { message: 'timeout' } }).then(res) }; return q; } };
    const r = await analytics.handle({ intencion: 'ver_gasto_mayor', msg: 'en qué gasté más', datos: {}, usuario: { id: 'u-1' }, from: '51999', ctx: { ...ctx(), supabase: caido } });
    expect(r).not.toMatch(/No tienes gastos/);
    expect(r).toMatch(/No pude/);
  });
});

describe('preguntaPorCategoria', () => {
  const { preguntaPorCategoria } = analytics;
  it.each([
    ['¿En qué gasté más este mes?', true],
    ['dónde se me fue más la plata', true],
    ['en qué categoría gasto más', true],
    ['cual fue mi gasto mas grande de noviembre', false],
    ['El gasto más alto de la semana', false],
    ['Pagué 45 en farmacia, cuál fue mi gasto mayor', false],
    ['mi mayor gasto del mes', false],
    ['qué categoría tiene mayor gasto', true],
    ['cuál es la categoría con mayor gasto', true],
    ['en qué comercio gasté más', false],
    ['en qué día gasté más', false],
    ['en qué gasté más de 100 soles', false],
  ])('%s → %s', (m, esperado) => expect(preguntaPorCategoria(m)).toBe(esperado));
});

describe('ver_balance · "cómo voy con mis presupuestos" son los presupuestos', () => {
  const presupuestos = require('../../handlers/intents/presupuestos');
  const usuario = { id: 'u-1', plan: 'premium', trial_estado: 'convertido' };
  const ctxBal = () => ({ ...ctx(), formatearEstadoPresupuesto: vi.fn(async () => 'ESTADO_PRESUPUESTOS') });

  it('redirige a ver_presupuesto', async () => {
    const c = ctxBal();
    const r = await presupuestos.handle({ intencion: 'ver_balance', msg: 'como voy con mis presupuestos', datos: {}, usuario, from: '51999', ctx: c });
    expect(r).toBe('ESTADO_PRESUPUESTOS');
  });

  it('si no se pueden leer los presupuestos, lo dice en vez de contestar el balance', async () => {
    const c = { ...ctxBal(), formatearEstadoPresupuesto: vi.fn(async () => { throw new Error('timeout'); }), mE: { 12: 'Dic' } };
    const r = await presupuestos.handle({ intencion: 'ver_balance', msg: 'como voy con mis presupuestos', datos: {}, usuario, from: '51999', ctx: c });
    expect(r).not.toMatch(/Balance/);
    expect(r).toMatch(/No pude leer tus presupuestos/);
  });

  it('control: "cuál es mi balance" sigue siendo el balance', async () => {
    const c = ctxBal();
    const r = await presupuestos.handle({ intencion: 'ver_balance', msg: 'cuál es mi balance y mis presupuestos', datos: {}, usuario, from: '51999', ctx: { ...c, mE: { 12: 'Dic' } } });
    expect(c.formatearEstadoPresupuesto).not.toHaveBeenCalled();
    expect(r).toMatch(/Balance Dic/);
  });
});

describe('comparar_meses · "en qué gasté más el mes pasado" es el ranking de un mes', () => {
  // Medido en producción el 13-dic-2026 por el webhook real: justo después de "¿En qué gasté más
  // este mes?", el clasificador mandó "en que gaste mas el mes pasado" a compare_months y la
  // respuesta fue "Dic vs Nov".
  const utilidades = require('../../handlers/intents/utilidades');
  const usuario = { id: 'u-1', plan: 'premium', trial_estado: 'convertido' };
  const comparar = (msg, datos = {}) => utilidades.handle({ intencion: 'comparar_meses', msg, datos, usuario, from: '51999', ctx: { ...ctx(), mE: { 11: 'Nov', 12: 'Dic' } } });

  it('responde el ranking de noviembre', async () => {
    const r = await comparar('en que gaste mas el mes pasado', { mes1: 12, mes2: 11 });
    expect(r).toMatch(/Salud, S\/ 900\.00/);
    expect(r).not.toMatch(/vs/);
  });

  it('control: "compara este mes con el pasado" sigue siendo la comparación', async () => {
    const r = await comparar('compara en qué gasté más este mes vs el pasado', { mes1: 12, mes2: 11 });
    expect(r).toMatch(/Dic vs Nov/);
  });

  it('control: con dos meses nombrados sigue siendo la comparación', async () => {
    const r = await comparar('en qué gasté más en noviembre y diciembre', { mes1: 12, mes2: 11 });
    expect(r).toMatch(/Dic vs Nov/);
  });
});
