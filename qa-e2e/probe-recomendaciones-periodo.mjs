// ¿El consejo IA nombra el mes correcto y compara contra el mismo tramo? (D-recomendaciones,
// 13-dic-2026). Corre `generarRecomendaciones` REAL (prompt + gpt-4o-mini) sobre una base FALSA
// inyectada por require.cache, con el reloj fijo. Cero DB; gasta del proyecto de OpenAI de la
// llave de `app/.env` (Neto Pruebas).
//
// Antes del arreglo, 7 tomas sobre un perfil del 13-dic: 3 dijeron "vs febrero" o "tu score de
// marzo" y 3 afirmaron una reducción ("has reducido tus gastos en un 64%") que salía de comparar
// el mes en curso contra el anterior completo.
//
//   node qa-e2e/probe-recomendaciones-periodo.mjs [--n 7]
//
// Dos escenarios: on-demand el 13-dic (mes en curso; el perfil gasta MÁS que el mismo tramo de
// noviembre, así que cualquier "redujiste"/"bajaste" es falso) y el resumen mensual del 1-dic
// (tiene que hablar de noviembre; diciembre se admite: es el mes que empieza). Exit 1 si alguna toma nombra un mes que no corresponde o
// afirma una reducción en el escenario on-demand.

import 'dotenv/config';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const N = Number(args.includes('--n') ? args[args.indexOf('--n') + 1] : 7);

// ─── Perfil: diciembre en curso por encima del mismo tramo de noviembre ─────────
const F = [];
let id = 0;
const tx = (fecha, tipo, categoria, comercio, monto) => F.push({ id: 'x' + (++id), fecha, tipo, categoria, comercio, monto, monto_pen: monto, moneda: 'PEN', subcategoria: null });
for (const [mes, factor] of [['10', 0.9], ['11', 1], ['12', 1.25]]) {
  const hasta = mes === '12' ? 13 : 30;
  tx(`2026-${mes}-01`, 'ingreso', 'Ingreso', 'Sueldo', 3500);
  for (let d = 1; d <= hasta; d++) {
    const dd = String(d).padStart(2, '0');
    tx(`2026-${mes}-${dd}`, 'gasto', 'Alimentación', 'Tambo', Math.round(22 * factor));
    if (d % 3 === 0) tx(`2026-${mes}-${dd}`, 'gasto', 'Transporte', 'Uber', Math.round(18 * factor));
    if (d % 7 === 0) tx(`2026-${mes}-${dd}`, 'gasto', 'Entretenimiento', 'Cineplanet', Math.round(45 * factor));
  }
  // Noviembre carga su gasto grande en la segunda quincena: comparado completo, diciembre "baja".
  if (mes === '11') { tx('2026-11-20', 'gasto', 'Compras', 'Saga', 900); tx('2026-11-28', 'gasto', 'Vivienda', 'Alquiler', 1200); }
  if (mes === '10') tx('2026-10-28', 'gasto', 'Vivienda', 'Alquiler', 1200);
}

function stubSupabase() {
  return {
    from(tabla) {
      const f = [];
      const q = {
        select() { return q; }, order() { return q; }, range() { return q; },
        eq(c, v) { f.push(['eq', c, v]); return q; },
        gte(c, v) { f.push(['gte', c, v]); return q; },
        lte(c, v) { f.push(['lte', c, v]); return q; },
        then(ok) {
          if (tabla !== 'transacciones') return ok({ data: [], error: null });
          let d = F.slice();
          for (const [op, c, v] of f) {
            if (c === 'usuario_id') continue;
            if (op === 'eq') d = d.filter((t) => t[c] === v);
            if (op === 'gte') d = d.filter((t) => t[c] >= v);
            if (op === 'lte') d = d.filter((t) => t[c] <= v);
          }
          return ok({ data: d, count: d.length, error: null });
        },
      };
      return q;
    },
  };
}
const dbPath = require.resolve(path.join(APP, 'lib', 'db.js'));
const subsPath = require.resolve(path.join(APP, 'services', 'subscriptions'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { supabase: stubSupabase() } };
require.cache[subsPath] = { id: subsPath, filename: subsPath, loaded: true,
  exports: { detectarSuscripciones: async () => ({ suscripciones_detectadas: [], total_mensual_pen: 0, total_mensual_usd: 0 }) } };

// Reloj fijo: subclase de Date que arranca en `ahora` cuando se construye sin argumentos.
const DateReal = Date;
function fijarReloj(iso) {
  const t = new DateReal(iso).getTime();
  globalThis.Date = class extends DateReal {
    constructor(...a) { if (a.length) super(...a); else super(t); }
    static now() { return t; }
  };
}

const { generarRecomendaciones } = require(path.join(APP, 'services', 'recommendations.js'));

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'setiembre', 'octubre', 'noviembre', 'diciembre'];
const RE_REDUCCION = /\b(reduj|redujiste|reducido|bajaste|has bajado|bajó tu gasto|menos que (el mes|noviembre))/i;

async function escenario(nombre, iso, variante, permitidos, exigirSinReduccion) {
  fijarReloj(iso);
  let malos = 0;
  console.log(`\n=== ${nombre} (${variante}, reloj ${iso}) ===`);
  for (let i = 0; i < N; i++) {
    const r = await generarRecomendaciones('u-probe', 'Ana', variante);
    const msg = (r && r.mensaje) || '(sin mensaje)';
    const meses = [...new Set((msg.toLowerCase().match(new RegExp('\\b(' + MESES.join('|') + ')\\b', 'g')) || []))];
    const ajenos = meses.filter((m) => !permitidos.includes(m));
    const reduccion = exigirSinReduccion && RE_REDUCCION.test(msg);
    const mal = ajenos.length > 0 || reduccion;
    if (mal) malos++;
    console.log(`\n[${i + 1}] ${mal ? 'MAL' : 'ok '} meses=${JSON.stringify(meses)}${ajenos.length ? ' AJENOS=' + JSON.stringify(ajenos) : ''}${reduccion ? ' REDUCCION' : ''}`);
    console.log('    ' + msg.replace(/\n+/g, ' / ').slice(0, 330));
  }
  globalThis.Date = DateReal;
  console.log(`\n${nombre}: ${malos} de ${N} mal`);
  return malos;
}

const a = await escenario('on-demand 13-dic', '2026-12-13T20:00:00Z', 'on_demand_general', ['diciembre', 'noviembre'], true);
const b = await escenario('resumen mensual 1-dic', '2026-12-01T14:00:00Z', 'mensual', ['noviembre', 'octubre', 'diciembre'], false);
process.exitCode = a + b ? 1 : 0;
