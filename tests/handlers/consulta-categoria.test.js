import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const gastos = require('../../handlers/intents/gastos');
const { formatearResumen, getEmojiCategoria } = require('../../lib/formatters');
// Se carga ACA y no adentro de un `it`: levanta todos los handlers (~28s la primera vez) y dentro
// de un caso lo mata por timeout. Lo usan los dos reenvíos de mes y semana.
require('../../handlers/intent-registry');

/**
 * CONSULTAS POR CATEGORÍA (D-categoria, 13-dic-2026).
 *
 * El system prompt del clasificador lista las categorías SIN tilde ("CATEGORIAS VALIDAS:
 * Alimentacion, ... Educacion"), así que el modelo manda `categoria: "Alimentacion"` para
 * "comida" (medido con `qa-e2e/probe-consulta-categoria.mjs`: 3 de 3, temperature 0). La base
 * guarda lo que resuelve `resolverCategoriaPersistida`, o sea `Alimentación`. Dos lecturas
 * comparaban el crudo contra la columna y contestaban cero:
 *
 *  - `listar_gastos_categoria` con `ilike '%Alimentacion%'`: Postgres ignora mayúsculas pero
 *    NO tildes → "No encontre gastos en *Alimentacion*".
 *  - `ver_total_gastado` con `includes` → "Llevas *S/ 0.00* en Alimentacion este mes".
 *
 * Y otras dos ni la miraban: "cuanto gaste en comida este mes?" sale `listar_gastos_mes` y
 * "¿y en comida esta semana?" sale `listar_gastos_semana`, las dos CON `categoria`. Contestaban
 * el resumen entero. Caso real en `conversaciones` (20-ago-2026): la persona preguntó por comida
 * y recibió el mes con Compras, Transporte y el resto.
 *
 * El mock aplica `ilike` como Postgres (sin mayúsculas, CON tildes): un mock que devolviera
 * todas las filas sin mirar el filtro deja verde el bug que este archivo existe para atrapar.
 */

function makeSupabase(filas) {
  const llamadas = [];
  const sb = {
    _llamadas: llamadas,
    from(tabla) {
      const filtros = [];
      const b = {};
      for (const op of ['eq', 'ilike', 'gte', 'lte', 'neq', 'is', 'not', 'or', 'in']) {
        b[op] = (...args) => { filtros.push({ op, col: args[0], val: args[1] }); return b; };
      }
      for (const op of ['order', 'limit', 'range']) b[op] = () => b;
      b.select = () => b;
      const resolver = () => {
        llamadas.push({ tabla, filtros });
        let data = filas.slice();
        for (const f of filtros) {
          if (f.op === 'ilike') {
            const aguja = String(f.val).replace(/%/g, '').toLowerCase();
            data = data.filter((t) => String(t[f.col] || '').toLowerCase().includes(aguja));
          } else if (f.op === 'eq' && f.col !== 'usuario_id') {
            data = data.filter((t) => t[f.col] === f.val);
          } else if (f.op === 'gte') {
            data = data.filter((t) => String(t[f.col]) >= String(f.val));
          } else if (f.op === 'lte') {
            data = data.filter((t) => String(t[f.col]) <= String(f.val));
          }
        }
        return { data, count: data.length, error: null };
      };
      b.then = (ok, ko) => Promise.resolve().then(resolver).then(ok, ko);
      return b;
    },
  };
  return sb;
}

const TX = (over = {}) => ({
  id: 'tx-1', usuario_id: 'u-1', monto: 45.5, monto_pen: 45.5, moneda: 'PEN',
  comercio: 'Starbucks', categoria: 'Alimentación', subcategoria: 'cafeteria',
  tipo: 'gasto', fecha: '2026-04-10', created_at: '2026-04-10T12:00:00Z', ...over,
});
const COMIDA = TX();
const TAXI = TX({ id: 'tx-2', comercio: 'Taxi', categoria: 'Transporte', subcategoria: 'taxi', monto: 10, monto_pen: 10 });
const CURSO = TX({ id: 'tx-3', comercio: 'Platzi', categoria: 'Educación', subcategoria: null, monto: 60, monto_pen: 60 });
const CASERA = TX({ id: 'tx-4', comercio: 'Doña Rosa', categoria: 'Comida casera', subcategoria: null, monto: 12, monto_pen: 12 });
// Creada desde la webapp, que no normaliza: `resolverCategoriaPersistida('Viajes')` da 'Otros'.
const VIAJE = TX({ id: 'tx-5', comercio: 'LATAM', categoria: 'Viajes', subcategoria: null, monto: 300, monto_pen: 300 });
const OTRO = TX({ id: 'tx-6', comercio: 'Varios', categoria: 'Otros', subcategoria: null, monto: 7, monto_pen: 7 });
const TODAS = [COMIDA, TAXI, CURSO, CASERA, VIAJE, OTRO];
// Para los casos de suma e ingresos: "Comida" de la webapp convive con "Alimentación" de WhatsApp.
const COMIDA_WEB = TX({ id: 'tx-7', comercio: 'Bembos', categoria: 'Comida', subcategoria: null, monto: 20, monto_pen: 20 });
const INGRESO_OTROS = TX({ id: 'tx-8', comercio: 'Devolución', categoria: 'Otros', subcategoria: null, tipo: 'ingreso', monto: 999, monto_pen: 999 });

const USUARIO = { id: 'u-1', plan: 'premium', nombre: 'Ana' };
const mE = { 1: 'Enero', 2: 'Febrero', 3: 'Marzo', 4: 'Abril', 5: 'Mayo', 6: 'Junio' };

function ctx(sb, txs = TODAS) {
  return {
    supabase: sb,
    mesActual: 4, anioActual: 2026, mE,
    ultimoDiaMes: (a, m) => new Date(a, m, 0).getDate(),
    getHistoryDateLimit: () => null,
    getUserPlanConfig: () => ({}),
    getEmojiCategoria, formatearResumen,
    obtenerCuentasGmail: vi.fn().mockResolvedValue([]),
    obtenerGastosMes: vi.fn().mockResolvedValue(txs),
    obtenerGastosSemana: vi.fn().mockResolvedValue(txs),
    fechaHoyPeru: () => '2026-04-15',
    fechaAyerPeru: () => '2026-04-14',
    formatFecha: (f) => f || '',
  };
}

const correr = (intencion, datos, { msg = '', txs = TODAS } = {}) => {
  const sb = makeSupabase(txs);
  return gastos.handle({ intencion, msg, datos, usuario: USUARIO, from: '+51999', ctx: ctx(sb, txs) })
    .then((r) => ({ r, sb }));
};

describe('la categoría que manda el clasificador se resuelve al nombre que la base guarda', () => {
  describe('listar_gastos_categoria', () => {
    it('"Alimentacion" (sin tilde) encuentra los gastos de Alimentación', async () => {
      const { r, sb } = await correr('listar_gastos_categoria', { categoria: 'Alimentacion' });
      expect(r).not.toMatch(/No encontre gastos/);
      expect(r).toMatch(/Gastos en Alimentación\*/);
      expect(r).toMatch(/Total: \*S\/ 45\.50\*/);
      // Sin `ilike`: Postgres no ignora tildes. El filtro es en memoria y la query trae el mes.
      expect(sb._llamadas.flatMap((l) => l.filtros).some((f) => f.op === 'ilike')).toBe(false);
    });

    it('"comida" (el sinónimo) también', async () => {
      const { r } = await correr('listar_gastos_categoria', { categoria: 'comida' });
      expect(r).toMatch(/Total: \*S\/ 45\.50\*/);
    });

    it('"Educacion" encuentra Educación', async () => {
      const { r } = await correr('listar_gastos_categoria', { categoria: 'Educacion' });
      expect(r).toMatch(/Total: \*S\/ 60\.00\*/);
    });

    it('"comida" prefiere Alimentación (exacta por el mapa) sobre la propia "Comida casera" (parcial)', async () => {
      const { r } = await correr('listar_gastos_categoria', { categoria: 'comida' });
      expect(r).toMatch(/Gastos en Alimentación\*/);
      expect(r).not.toMatch(/Doña Rosa/);
    });

    it('"comida" con una categoría propia "Comida" contesta esa y no le suma Alimentación', async () => {
      // No se suman las dos formas: el mapa colapsa con pérdida (Viajes → Otros). Ver filtrarPorCategoria.
      const { r } = await correr('listar_gastos_categoria', { categoria: 'comida' }, { txs: [...TODAS, COMIDA_WEB] });
      expect(r).toMatch(/Total: \*S\/ 20\.00\*/);
      const { r: rt } = await correr('ver_total_gastado', { categoria: 'comida' }, { txs: [...TODAS, COMIDA_WEB] });
      expect(rt).toMatch(/^Llevas \*S\/ 20\.00\*/);
    });

    it('"Gastos en Otros" no suma ingresos guardados en Otros', async () => {
      const { r } = await correr('listar_gastos_categoria', { categoria: 'Otros' }, { txs: [...TODAS, INGRESO_OTROS] });
      expect(r).toMatch(/Total: \*S\/ 7\.00\*/);
    });

    it('una categoría propia del usuario pasa tal cual', async () => {
      const { r } = await correr('listar_gastos_categoria', { categoria: 'Comida casera' });
      expect(r).toMatch(/Total: \*S\/ 12\.00\*/);
    });

    it('una categoría de la webapp que el mapa colapsa ("Viajes" → Otros) se sigue encontrando por su nombre', async () => {
      const { r } = await correr('listar_gastos_categoria', { categoria: 'Viajes' });
      expect(r).toMatch(/Gastos en Viajes\*/);
      expect(r).toMatch(/Total: \*S\/ 300\.00\*/);
    });

    it('una categoría sin gastos sigue diciendo que no hay, con el nombre resuelto', async () => {
      const { r } = await correr('listar_gastos_categoria', { categoria: 'Salud' });
      expect(r).toMatch(/No encontre gastos en \*Salud\*/);
    });
  });

  describe('ver_total_gastado', () => {
    it('"Alimentacion" suma lo de Alimentación', async () => {
      const { r } = await correr('ver_total_gastado', { categoria: 'Alimentacion' });
      expect(r).toBe('Llevas *S/ 45.50* en Alimentación este mes (1 movimientos).');
    });

    it('"comida" suma lo de Alimentación', async () => {
      const { r } = await correr('ver_total_gastado', { categoria: 'comida' });
      expect(r).toBe('Llevas *S/ 45.50* en Alimentación este mes (1 movimientos).');
    });

    it('la semana también', async () => {
      const { r } = await correr('ver_total_gastado', { categoria: 'Educacion', periodo: 'semana' });
      expect(r).toBe('Llevas *S/ 60.00* en Educación esta semana (1 movimientos).');
    });

    it('"Viajes" de la webapp suma Viajes, no Otros', async () => {
      const { r } = await correr('ver_total_gastado', { categoria: 'Viajes' });
      expect(r).toBe('Llevas *S/ 300.00* en Viajes este mes (1 movimientos).');
    });

    it('sin categoría, el total de todo (control)', async () => {
      const { r } = await correr('ver_total_gastado', {});
      expect(r).toBe('Llevas *S/ 434.50* este mes (6 movimientos).');
    });
  });

  describe('mes y semana CON categoría contestan la categoría, no el resumen entero', () => {
    it('listar_gastos_mes + "Alimentacion" lista solo Alimentación', async () => {
      const { r } = await correr('listar_gastos_mes', { categoria: 'Alimentacion' }, { msg: 'cuanto gaste en comida este mes?' });
      expect(r).toMatch(/Gastos en Alimentación\*/);
      expect(r).toMatch(/Total: \*S\/ 45\.50\*/);
      expect(r).not.toMatch(/Transporte/);
    });

    it('listar_gastos_semana + "Alimentacion" da el total de Alimentación de la semana', async () => {
      const { r } = await correr('listar_gastos_semana', { categoria: 'Alimentacion' }, { msg: '¿y en comida esta semana?' });
      expect(r).toBe('Llevas *S/ 45.50* en Alimentación esta semana (1 movimientos).');
    });

    it('listar_gastos_mes SIN categoría sigue siendo el resumen del mes (control)', async () => {
      const { r } = await correr('listar_gastos_mes', {}, { msg: 'mis gastos del mes' });
      expect(r).toMatch(/Transporte/);
      expect(r).toMatch(/Alimentación/);
    });

    it('listar_gastos_semana SIN categoría sigue siendo el resumen de la semana (control)', async () => {
      const { r } = await correr('listar_gastos_semana', {}, { msg: 'resumen de la semana' });
      expect(r).toMatch(/Transporte/);
      expect(r).toMatch(/Mayor gasto/);
    });

    it('una subcategoría o un comodín en month/week NO reenruta: sigue el resumen', async () => {
      // "delivery" vive en `subcategoria`, "Todos" no es nada: filtrar la columna `categoria` por
      // ellos contestaría "No encontre gastos". Solo reenruta una categoría canónica.
      for (const categoria of ['delivery', 'Todos']) {
        const { r } = await correr('listar_gastos_mes', { categoria }, { msg: 'mis gastos del mes' });
        expect(r).toMatch(/Transporte/);
        const { r: rs } = await correr('listar_gastos_semana', { categoria }, { msg: 'resumen de la semana' });
        expect(rs).toMatch(/Mayor gasto/);
      }
    });

    it('una categoría vacía o de puros espacios no reenruta', async () => {
      const { r } = await correr('listar_gastos_semana', { categoria: '  ' }, { msg: 'resumen de la semana' });
      expect(r).toMatch(/Mayor gasto/);
    });
  });
});

describe('el atajo sin LLM (detectarQuerySinMonto) no pierde la categoría por el periodo', () => {
  const { detectarQuerySinMonto } = require('../../handlers/intents/transacciones');
  it('"cuanto gaste en comida este mes" pide el total de Alimentación del mes', () => {
    expect(detectarQuerySinMonto('cuanto gaste en comida este mes')).toEqual({ intencion: 'ver_total_gastado', datos: { categoria: 'Alimentación', periodo: 'mes' } });
  });
  it('"cuanto gaste en comida esta semana" pide el total de Alimentación de la semana', () => {
    expect(detectarQuerySinMonto('cuanto gaste en comida esta semana')).toEqual({ intencion: 'ver_total_gastado', datos: { categoria: 'Alimentación', periodo: 'semana' } });
  });
  it('hoy y ayer siguen mandando el día (listar_gastos_dia no filtra por categoría)', () => {
    expect(detectarQuerySinMonto('cuanto gaste hoy en comida')).toEqual({ intencion: 'listar_gastos_dia', datos: {} });
    expect(detectarQuerySinMonto('cuanto gaste ayer en taxi')).toEqual({ intencion: 'listar_gastos_dia', datos: {} });
  });
  it('con dos categorías o una exclusión NO contesta una sola categoría', () => {
    // Revisión adversarial: "sin contar el alquiler" devolvía Vivienda, lo que quería excluir.
    for (const m of ['cuanto gaste este mes en ropa y comida', 'cuanto gaste esta semana en cine y taxi', 'cuanto gaste este mes sin contar el alquiler', 'cuanto gaste este mes en total, comida incluida']) {
      const r = detectarQuerySinMonto(m);
      expect(r && r.datos.categoria, m).toBeUndefined();
    }
  });
  it('sin categoría, el periodo manda como antes (control)', () => {
    expect(detectarQuerySinMonto('cuanto gaste esta semana')).toEqual({ intencion: 'listar_gastos_semana', datos: {} });
    expect(detectarQuerySinMonto('cuanto gaste este mes')).toEqual({ intencion: 'ver_total_gastado', datos: { periodo: 'mes' } });
  });
});
