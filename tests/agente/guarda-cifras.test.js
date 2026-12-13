// La guarda de cifras del agente: lo único que impide que el modelo escriba una cifra que no
// salió de una herramienta. Por ser un guard, cada caso malicioso tiene que salir ROJO.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { revisarCifras, cifrasDe } = require('../../handlers/agente/guarda-cifras');
const { resolverPeriodo } = require('../../handlers/agente/periodo');

const fuente = { datos: { total: 2397.8, cantidad: 19, grupos: [{ nombre: 'Vivienda', total: 1499, porcentaje: 63 }, { nombre: 'Alimentación', total: 412.35, porcentaje: 17 }] }, texto: 'Gastos de diciembre: S/ 2,397.80 en 19 movimientos' };
const ctx = { fuentes: [fuente], msg: '¿en qué gasté más este mes?', hoy: '2026-12-13' };

describe('revisarCifras', () => {
  it('acepta las cifras de la herramienta en cualquier formato', () => {
    expect(revisarCifras('Gastaste *S/ 2,397.80*: lo que más fue Vivienda con S/ 1,499.00 (63%) y Alimentación con S/412.35.', ctx).ok).toBe(true);
    expect(revisarCifras('Total 2397.8 soles', ctx).ok).toBe(true);
    expect(revisarCifras('Total 2.397,80', ctx).ok).toBe(true);
  });
  it('acepta cifras del mensaje y de la fecha de hoy', () => {
    expect(revisarCifras('Al 13 de diciembre de 2026 llevas S/ 2,397.80', ctx).ok).toBe(true);
    expect(revisarCifras('Creo un presupuesto de 300', { fuentes: [], msg: 'presupuesto de 300 para taxi' }).ok).toBe(true);
  });
  it('rechaza una suma que hizo el modelo', () => {
    const r = revisarCifras('Entre Vivienda y Alimentación son S/ 1,911.35', ctx);
    expect(r.ok).toBe(false);
    expect(r.sobrantes).toEqual([1911.35]);
  });
  it('rechaza un céntimo de diferencia', () => {
    expect(revisarCifras('Gastaste S/ 2,397.81', ctx).ok).toBe(false);
  });
  it('rechaza un redondeo que la herramienta no dio', () => {
    expect(revisarCifras('Gastaste unos S/ 2,400', ctx).ok).toBe(false);
  });
  it('rechaza un promedio inventado', () => {
    expect(revisarCifras('En promedio gastas S/ 184.45 al día', ctx).ok).toBe(false);
  });
  it('rechaza un porcentaje calculado por el modelo', () => {
    expect(revisarCifras('Vivienda es el 62.5% de tu gasto', ctx).ok).toBe(false);
  });
  it('una cifra con miles no se parte en dos cifras válidas', () => {
    // "1,911" no puede pasar como "1" y "911" sueltos.
    expect(cifrasDe('S/ 1,911.35')).toEqual([1911.35]);
    expect(revisarCifras('S/ 19,1', { fuentes: [{ datos: { a: 19, b: 1 } }] }).ok).toBe(false);
  });
});

describe('resolverPeriodo', () => {
  const hoy = '2026-12-13';
  it('esta semana arranca el lunes', () => expect(resolverPeriodo(hoy, { periodo: 'esta_semana' })).toMatchObject({ desde: '2026-12-07', hasta: hoy }));
  it('mes pasado', () => expect(resolverPeriodo(hoy, { periodo: 'mes_pasado' })).toMatchObject({ desde: '2026-11-01', hasta: '2026-11-30' }));
  it('este año', () => expect(resolverPeriodo(hoy, { periodo: 'este_anio' })).toMatchObject({ desde: '2026-01-01', hasta: hoy }));
  it('mes explícito', () => expect(resolverPeriodo(hoy, { periodo: 'mes:2026-10' })).toMatchObject({ desde: '2026-10-01', hasta: '2026-10-31' }));
  it('mes futuro es error', () => expect(resolverPeriodo(hoy, { periodo: 'mes:2027-01' }).error).toBeTruthy());
  it('enero del año que viene desde enero', () => expect(resolverPeriodo('2027-01-05', { periodo: 'mes_pasado' })).toMatchObject({ desde: '2026-12-01', hasta: '2026-12-31' }));
});

describe('resolverPeriodo: el año no dicho lo pone el código', () => {
  const hoy = '2026-12-13';
  it('mes:2023-11 sin decir 2023 es noviembre 2026', () => expect(resolverPeriodo(hoy, { periodo: 'mes:2023-11' }, 'cuanto gaste en noviembre')).toMatchObject({ desde: '2026-11-01', hasta: '2026-11-30' }));
  it('con el año dicho, se respeta', () => expect(resolverPeriodo(hoy, { periodo: 'mes:2025-11' }, 'en noviembre de 2025')).toMatchObject({ desde: '2025-11-01' }));
  it('nombre de mes suelto', () => expect(resolverPeriodo(hoy, { periodo: 'octubre' }, 'octubre')).toMatchObject({ desde: '2026-10-01', hasta: '2026-10-31' }));
  it('diciembre desde enero es del año anterior', () => expect(resolverPeriodo('2027-01-10', { periodo: 'diciembre' }, 'diciembre')).toMatchObject({ desde: '2026-12-01' }));
  it('rango con año inventado', () => expect(resolverPeriodo(hoy, { desde: '2023-11-01', hasta: '2023-11-15' }, 'del 1 al 15 de noviembre')).toMatchObject({ desde: '2026-11-01', hasta: '2026-11-15' }));
  it('anio inventado', () => expect(resolverPeriodo(hoy, { periodo: 'anio:2023' }, 'como voy en el año')).toMatchObject({ desde: '2026-01-01' }));
});
