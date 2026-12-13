import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const APP = path.join(import.meta.dirname, '..', '..');

/**
 * QUÉ MES MIRA EL CONSEJO IA, Y CONTRA QUÉ LO COMPARA (D-recomendaciones, 13-dic-2026).
 *
 * Dos defectos medidos, los dos en `construirDatosUsuario` + `generarRecomendaciones`:
 *
 *  1. **Los datos no traían ningún nombre de mes**, y el ejemplo del prompt dice "tu score de
 *     marzo" y "S/260 más que febrero". El modelo los copiaba: 3 de 7 tomas reales sobre un perfil
 *     del 13-dic dijeron "vs febrero" o "tu score de marzo". En producción, el resumen mensual del
 *     1-oct-2026 le dijo a un usuario "Bajaste 84% en gastos vs febrero".
 *  2. **La comparativa enfrentaba el mes EN CURSO contra el anterior COMPLETO**: el día 13 casi
 *     cualquiera "redujo" sus gastos (3 de 7 tomas: "has reducido tus gastos en un 64%"). Y el
 *     resumen mensual del día 1 analizaba el mes que recién empieza (un día, casi vacío) contra el
 *     que cerró: de 51 recomendaciones mensuales del 1-oct, 1-nov y 1-dic, 28 le dijeron a la
 *     persona que no había registrado nada, justo debajo del resumen del mes que sí registró.
 *
 * El stub aplica los filtros de fecha y tipo: uno que devolviera las mismas filas para cualquier
 * mes no puede ver la diferencia entre comparar contra el mes completo o contra el mismo tramo.
 */

const FILAS = [
  // diciembre (en curso el 13)
  { id: 'd1', tipo: 'gasto', categoria: 'Alimentación', comercio: 'Tambo', monto: 100, monto_pen: 100, fecha: '2026-12-05' },
  { id: 'd2', tipo: 'ingreso', categoria: 'Ingreso', monto: 2000, monto_pen: 2000, fecha: '2026-12-01' },
  // noviembre: 80 en los primeros 13 días, 400 después
  { id: 'n1', tipo: 'gasto', categoria: 'Alimentación', comercio: 'Tambo', monto: 80, monto_pen: 80, fecha: '2026-11-05' },
  { id: 'n2', tipo: 'gasto', categoria: 'Alimentación', comercio: 'Wong', monto: 400, monto_pen: 400, fecha: '2026-11-25' },
  { id: 'n3', tipo: 'ingreso', categoria: 'Ingreso', monto: 2000, monto_pen: 2000, fecha: '2026-11-01' },
  // octubre
  { id: 'o1', tipo: 'gasto', categoria: 'Alimentación', comercio: 'Wong', monto: 300, monto_pen: 300, fecha: '2026-10-10' },
  { id: 'o2', tipo: 'ingreso', categoria: 'Ingreso', monto: 2000, monto_pen: 2000, fecha: '2026-10-01' },
];

function stubSupabase(registro) {
  return {
    from(tabla) {
      const f = [];
      const q = {
        select() { return q; },
        eq(col, val) { f.push(['eq', col, val]); return q; },
        gte(col, val) { f.push(['gte', col, val]); return q; },
        lte(col, val) { f.push(['lte', col, val]); return q; },
        order() { return q; },
        range() { return q; },
        then(resolve) {
          registro.push({ tabla, f });
          if (tabla === 'presupuestos') return resolve({ data: [], error: null });
          let data = FILAS.slice();
          for (const [op, col, val] of f) {
            if (col === 'usuario_id') continue;
            if (op === 'eq') data = data.filter((t) => t[col] === val);
            if (op === 'gte') data = data.filter((t) => t[col] >= val);
            if (op === 'lte') data = data.filter((t) => t[col] <= val);
          }
          return resolve({ data, count: data.length, error: null });
        },
      };
      return q;
    },
  };
}

function cargar(registro) {
  const dbPath = require.resolve(path.join(APP, 'lib', 'db.js'));
  const recomPath = require.resolve(path.join(APP, 'services', 'recommendations.js'));
  const subsPath = require.resolve(path.join(APP, 'services', 'subscriptions'));
  delete require.cache[recomPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { supabase: stubSupabase(registro) } };
  require.cache[subsPath] = { id: subsPath, filename: subsPath, loaded: true,
    exports: { detectarSuscripciones: async () => ({ suscripciones_detectadas: [], total_mensual_pen: 0, total_mensual_usd: 0 }) } };
  return require(recomPath);
}

// 15:00 Lima = 20:00 UTC.
const EL_13_DIC = new Date('2026-12-13T20:00:00Z');
const EL_1_DIC = new Date('2026-12-01T14:00:00Z'); // 9:00 Lima, la hora del resumen mensual

describe('construirDatosUsuario: el periodo y la comparativa', () => {
  let registro;
  beforeEach(() => { registro = []; vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('el 13-dic nombra los meses y compara diciembre contra el MISMO tramo de noviembre', async () => {
    vi.setSystemTime(EL_13_DIC);
    const d = await cargar(registro).construirDatosUsuario('u1');
    expect(d.periodo).toMatchObject({
      mes: 'diciembre 2026', estado: 'en curso', dia: 13, dias_del_mes: 31,
      mes_comparado: 'noviembre 2026', tramo_comparado: 'del 1 al 13 de noviembre',
    });
    // 100 contra los 80 del 1 al 13 de noviembre = +25%. Contra los 480 del mes entero daba -79%.
    expect(d.comparativa_mensual.mes_actual_vs_anterior).toBe(25);
    expect(d.comparativa_mensual.gastos_mes_anterior).toBe(80);
    expect(d.comparativa_mensual.gastos_mes_anterior_completo).toBe(480);
    const ali = d.categorias.find((c) => c.nombre === 'Alimentación');
    expect(ali.monto_mes_anterior_mismo_tramo).toBe(80);
    expect(ali.variacion_mismo_tramo).toBe(25);
  });

  it('los campos por categoría que leen las alertas de gasto NO cambian de significado', async () => {
    // `spending-alerts` y la mini-recomendación leen `variacion_porcentual` y `monto_mes_anterior`
    // contra el mes COMPLETO. Cambiarlos movería alertas que salen solas; eso se decide aparte.
    vi.setSystemTime(EL_13_DIC);
    const d = await cargar(registro).construirDatosUsuario('u1');
    const ali = d.categorias.find((c) => c.nombre === 'Alimentación');
    expect(ali.monto_mes_anterior).toBe(480);
    expect(ali.variacion_porcentual).toBe(-79);
    expect(d.mes_actual.gastos).toBe(100);
  });

  it('con mesCerrado el 1-dic analiza NOVIEMBRE completo contra octubre completo', async () => {
    vi.setSystemTime(EL_1_DIC);
    const d = await cargar(registro).construirDatosUsuario('u1', { mesCerrado: true });
    expect(d.periodo).toMatchObject({
      mes: 'noviembre 2026', estado: 'cerrado', mes_comparado: 'octubre 2026', tramo_comparado: 'octubre completo',
    });
    expect(d.mes_actual.gastos).toBe(480);
    expect(d.mes_actual.dias_restantes).toBe(0);
    expect(d.comparativa_mensual.mes_actual_vs_anterior).toBe(60); // 480 vs 300
    // Los presupuestos que se miran son los del mes analizado, no los del que empieza.
    const pres = registro.find((r) => r.tabla === 'presupuestos');
    expect(pres.f).toEqual(expect.arrayContaining([['eq', 'mes', 11], ['eq', 'anio', 2026]]));
  });

  it('con mesCerrado, el mes anterior entra ENTERO aunque sea más largo que el cerrado', async () => {
    // Noviembre (30) contra octubre (31): el 31-oct cuenta. Revisión adversarial: con el tramo
    // acotado al día 30, el 1-dic decía "octubre completo" sin el 31 (5 de 12 meses lo sufren).
    FILAS.push({ id: 'o3', tipo: 'gasto', categoria: 'Alimentación', comercio: 'Wong', monto: 500, monto_pen: 500, fecha: '2026-10-31' });
    try {
      vi.setSystemTime(EL_1_DIC);
      const d = await cargar(registro).construirDatosUsuario('u1', { mesCerrado: true });
      expect(d.comparativa_mensual.gastos_mes_anterior).toBe(800);
      expect(d.comparativa_mensual.mes_actual_vs_anterior).toBe(-40); // 480 vs 800
    } finally { FILAS.pop(); }
  });

  it('en enero, el mes cerrado es diciembre del año anterior', async () => {
    vi.setSystemTime(new Date('2027-01-01T14:00:00Z'));
    const d = await cargar(registro).construirDatosUsuario('u1', { mesCerrado: true });
    expect(d.periodo.mes).toBe('diciembre 2026');
    expect(d.periodo.mes_comparado).toBe('noviembre 2026');
  });

  it('sin mesCerrado sigue siendo el mes en curso (lo que leen score, metas y alertas)', async () => {
    vi.setSystemTime(EL_1_DIC);
    const d = await cargar(registro).construirDatosUsuario('u1');
    expect(d.periodo).toMatchObject({ mes: 'diciembre 2026', estado: 'en curso', dia: 1, tramo_comparado: 'del 1 al 1 de noviembre' });
    expect(d.mes_actual.dias_transcurridos).toBe(1);
  });
});

describe('generarRecomendaciones: lo que ve el modelo', () => {
  let registro;
  let create;
  beforeEach(() => {
    registro = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    create = globalThis.__mockOpenAICreate;
    create.mockReset();
    create.mockResolvedValue({ choices: [{ message: { content: '{"mensaje_neto":"ok"}' } }] });
  });
  afterEach(() => { vi.useRealTimers(); });

  const enviado = () => {
    const [body] = create.mock.calls[0];
    return { system: body.messages[0].content, datos: JSON.parse(body.messages[1].content.split('DATOS DEL USUARIO:\n')[1]) };
  };

  it('on-demand el 13-dic: los meses del prompt son diciembre y noviembre, nunca marzo ni febrero', async () => {
    vi.setSystemTime(EL_13_DIC);
    await cargar(registro).generarRecomendaciones('u1', 'Ana', 'on_demand_general');
    const { system } = enviado();
    expect(system).not.toMatch(/\b(marzo|febrero)\b/i);
    expect(system).toMatch(/diciembre/);
    expect(system).toMatch(/noviembre/);
    expect(system).not.toMatch(/\{MES_(ACTUAL|ANTERIOR)\}/);
  });

  it('on-demand: la única comparativa por categoría que ve el modelo es la del mismo tramo', async () => {
    vi.setSystemTime(EL_13_DIC);
    await cargar(registro).generarRecomendaciones('u1', 'Ana', 'on_demand_general');
    const { datos } = enviado();
    expect(datos.periodo.mes).toBe('diciembre 2026');
    const ali = datos.categorias.find((c) => c.nombre === 'Alimentación');
    expect(ali.monto_mes_anterior).toBe(80);
    expect(ali.variacion_porcentual).toBe(25);
    // Si el modelo viera también el mes completo, volvería a elegir el número que asusta.
    expect(JSON.stringify(datos)).not.toMatch(/mismo_tramo|_completo|-79/);
    expect(datos.comparativa_mensual).toEqual({ mes_actual_vs_anterior: 25, gastos_mes_anterior: 80 });
  });

  it('el resumen mensual del 1-dic analiza noviembre, no el día 1 de diciembre', async () => {
    vi.setSystemTime(EL_1_DIC);
    await cargar(registro).generarRecomendaciones('u1', 'Ana', 'mensual');
    const { system, datos } = enviado();
    expect(datos.periodo.mes).toBe('noviembre 2026');
    expect(datos.mes_actual.gastos).toBe(480);
    expect(system).toMatch(/noviembre/);
    expect(system).not.toMatch(/\b(marzo|febrero)\b/i);
  });
});
