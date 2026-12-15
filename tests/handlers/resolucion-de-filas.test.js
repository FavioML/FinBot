import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import path from 'path';

const require = createRequire(import.meta.url);
const projectRoot = path.resolve(
  path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]):/, '$1:'),
  '../..'
);

/**
 * UN NOMBRE DICHO ESCRIBE SOLO SOBRE LA FILA QUE NOMBRA (02-oct-2026, `lib/resolver-nombre.js`).
 *
 * La guarda de `lib/datos-dichos.js` cerró los datos que el mensaje no dice y declaró fuera la
 * RESOLUCIÓN de filas: con un nombre que sí está en el mensaje, el handler escribía igual sobre otra
 * fila. Medido ejecutando en la revisión de ese día: "elimina la meta moto" (con Laptop y Viaje Cusco)
 * borraba Laptop, "recupera el gasto de la pizza" restauraba otro, "salda todo con Luis" saldaba a
 * Luisa y la regla "lina" se retroaplicaba a "gasolina".
 *
 * La regla (Favio, 02-oct): exacto primero; si no, por palabra entera; un nombre → ese; varios →
 * pregunta; ninguno → no escribe; sin nombre con varias filas → pregunta.
 *
 * ── Por qué este archivo no usa los dobles de los demás ───────────────────────────────────────────
 * Los dobles de la suite IGNORAN `ilike` y devuelven la tabla entera: contra ellos "Luis" no alcanza
 * a "Luisa" porque el doble no filtra nada, y el bug de subcadena no existe. Acá el cliente es
 * supabase-js REAL contra un PostgREST falso que evalúa `ilike` (con `*` y `%` como comodín, como el
 * servidor), `imatch`, `in`, `is`, el orden y la paginación. Es el falso de
 * `tests/services/gasto-pedido-filtra-en-la-consulta.test.js` con esos operadores agregados; lo que
 * no modela lo anota en `sinModelar` y cada caso exige que quede vacío.
 */

// ─── El PostgREST falso ──────────────────────────────────────────────────────────────────────────

function postgrestFalso(filasIniciales) {
  const tablas = {};
  for (const [t, filas] of Object.entries(filasIniciales)) tablas[t] = filas.map((f) => JSON.parse(JSON.stringify(f)));
  const pedidos = [];
  const sinModelar = [];
  let secuencia = 0;

  // `snapshot->>comercio`: la columna JSON, como texto.
  const leer = (f, col) => {
    const m = /^(\w+)->>(\w+)$/.exec(col);
    if (m) { const v = f[m[1]] && f[m[1]][m[2]]; return v === undefined || v === null ? null : String(v); }
    return f[col];
  };
  /** `in.(a,"b, c")`: postgrest-js pone entre comillas los valores con caracteres reservados. */
  const leerLista = (s) => {
    const out = [];
    let cur = '', comillas = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '"') { comillas = !comillas; continue; }
      if (ch === '\\' && comillas) { cur += s[++i]; continue; }
      if (ch === ',' && !comillas) { out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    if (s.length) out.push(cur);
    return out;
  };

  const filtro = (col, op, valor) => {
    // `not.in.(…)`: lo usa `corregirTransaccionEspecifica` para no corregir dos veces la misma fila.
    if (op === 'not') { const i = valor.indexOf('.'); const p = filtro(col, valor.slice(0, i), valor.slice(i + 1)); return (f) => !p(f); }
    if (op === 'ilike' || op === 'like') {
      const re = new RegExp('^' + valor.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/[%*]/g, '.*').replace(/_/g, '.') + '$', op === 'ilike' ? 'i' : '');
      return (f) => leer(f, col) != null && re.test(String(leer(f, col)));
    }
    if (op === 'imatch' || op === 'match') {
      const re = new RegExp(valor, op === 'imatch' ? 'i' : '');
      return (f) => leer(f, col) != null && re.test(String(leer(f, col)));
    }
    if (op === 'in') {
      const m = /^\((.*)\)$/.exec(valor);
      const lista = leerLista(m ? m[1] : '');
      return (f) => leer(f, col) != null && lista.includes(String(leer(f, col)));
    }
    if (op === 'is') {
      if (valor !== 'null') { sinModelar.push(col + '=is.' + valor); return () => true; }
      return (f) => leer(f, col) == null;
    }
    const cmp = { eq: (a, b) => a === b, neq: (a, b) => a !== b, gt: (a, b) => a > b, gte: (a, b) => a >= b, lt: (a, b) => a < b, lte: (a, b) => a <= b }[op];
    if (!cmp) { sinModelar.push(col + '=' + op); return () => true; }
    const num = (v) => (typeof v === 'number' ? v : v);
    return (f) => {
      const a = leer(f, col);
      if (a === null || a === undefined) return false;
      if (typeof a === 'number') return cmp(a, Number(valor));
      if (typeof a === 'boolean') return cmp(String(a), valor);
      return cmp(num(String(a)), valor);
    };
  };

  const ordenar = (filas, orden) => [...filas].sort((x, y) => {
    for (const { col, desc } of orden) {
      const a = leer(x, col), b = leer(y, col);
      if (a === b) continue;
      if (a == null) return desc ? -1 : 1;
      if (b == null) return desc ? 1 : -1;
      return (a < b ? -1 : 1) * (desc ? -1 : 1);
    }
    return 0;
  });

  const proyectar = (fila, columnas) => {
    if (columnas === '*') return { ...fila };
    const out = {};
    for (const c of columnas.split(',')) {
      if (c === '*') Object.assign(out, fila);
      else { const k = c.includes('(') ? c.slice(0, c.indexOf('(')) : c; out[k] = fila[k]; }
    }
    return out;
  };

  async function fetchFalso(url, init = {}) {
    const u = new URL(String(url));
    const tabla = u.pathname.replace(/^\/rest\/v1\//, '');
    const metodo = (init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers || {});
    const cuerpo = init.body ? JSON.parse(init.body) : null;
    const params = [...u.searchParams.entries()];
    pedidos.push({ metodo, tabla, params, cuerpo });
    const prefer = headers.get('prefer') || '';
    const responder = (status, body, extra = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...extra } });
    if (tabla.startsWith('rpc/')) return responder(200, null);
    let columnas = '*', orden = [], limite = null, desde = 0;
    const filtros = [];
    for (const [k, v] of params) {
      if (k === 'select') columnas = v;
      else if (k === 'order') orden = v.split(',').map((s) => { const [col, dir] = s.split('.'); return { col, desc: dir === 'desc' }; });
      else if (k === 'limit') limite = Number(v);
      else if (k === 'offset') desde = Number(v);
      else if (k === 'columns' || k === 'on_conflict') continue;
      else { const i = v.indexOf('.'); filtros.push(filtro(k, v.slice(0, i), v.slice(i + 1))); }
    }
    const filas = tablas[tabla] || (tablas[tabla] = []);
    const pasa = (f) => filtros.every((p) => p(f));
    const representacion = /return=representation/.test(prefer);
    const objeto = /vnd\.pgrst\.object/.test(headers.get('accept') || '');
    const conteo = (n, total) => (/count=exact/.test(prefer) ? { 'content-range': (n ? desde + '-' + (desde + n - 1) : '*') + '/' + total } : {});
    const entregar = (resultado, extra) => {
      if (!objeto) return responder(200, resultado, extra);
      if (resultado.length !== 1) return responder(406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' });
      return responder(200, resultado[0], extra);
    };
    if (metodo === 'GET' || metodo === 'HEAD') {
      const todas = ordenar(filas.filter(pasa), orden);
      let res = todas.slice(desde);
      if (limite !== null) res = res.slice(0, limite);
      return entregar(res.map((f) => proyectar(f, columnas)), conteo(res.length, todas.length));
    }
    if (metodo === 'PATCH') {
      const tocadas = filas.filter(pasa);
      for (const f of tocadas) Object.assign(f, cuerpo);
      if (representacion) return entregar(tocadas.map((f) => proyectar(f, columnas)), conteo(tocadas.length, tocadas.length));
      return responder(204, undefined, conteo(tocadas.length, tocadas.length));
    }
    if (metodo === 'POST') {
      const escritas = (Array.isArray(cuerpo) ? cuerpo : [cuerpo]).map((f) => {
        const nueva = { id: tabla + '-' + (++secuencia), created_at: '2026-10-02T23:00:00', ...f };
        filas.push(nueva);
        return nueva;
      });
      return representacion ? entregar(escritas.map((f) => proyectar(f, columnas))) : responder(201);
    }
    if (metodo === 'DELETE') {
      const borradas = filas.filter(pasa);
      tablas[tabla] = filas.filter((f) => !pasa(f));
      return representacion ? entregar(borradas.map((f) => proyectar(f, columnas))) : responder(204);
    }
    sinModelar.push('metodo ' + metodo);
    return responder(405, { message: 'no modelado' });
  }

  return {
    fetch: fetchFalso, tablas, sinModelar,
    escrituras: (tabla) => pedidos.filter((p) => p.metodo !== 'GET' && p.metodo !== 'HEAD' && (!tabla || p.tabla === tabla)),
    fila: (tabla, id) => (tablas[tabla] || []).find((f) => f.id === id),
  };
}

// ─── Carga: servicios y handlers reales, con el cliente apuntado al falso ────────────────────────

require('../../lib/error-monitor').registrarError = vi.fn().mockResolvedValue(undefined);
require('../../lib/admin-notify').notificarAdmin = vi.fn().mockResolvedValue(undefined);
require('../../lib/admin-notify').notificarErrorAdmin = vi.fn().mockResolvedValue(undefined);
require('../../lib/analytics').capture = vi.fn();

const { createClient } = require('@supabase/supabase-js');
const r = (p) => require.resolve(path.join(projectRoot, p));
const dbPath = r('lib/db.js');
// Todo lo que captura `supabase` al cargar se recarga con el cliente nuevo.
const RECARGAR = [
  'services/debts.js', 'services/metas.js', 'services/transactions.js', 'services/budget.js',
  'handlers/intents/deudas.js', 'handlers/intents/metas.js', 'handlers/intents/espacios.js',
  'handlers/intents/presupuestos.js', 'handlers/intents/transacciones.js', 'handlers/intent-registry.js',
].map(r);

// Espacios: la resolución vive en el handler; los servicios de espacios se espían.
const spaces = require('../../services/shared-spaces');
const ESPACIO_DEPA = { id: 's-depa', name: 'Depa', invite_code: 'DEPA1234' };
const ESPACIO_VIAJE = { id: 's-viaje', name: 'Viaje Cusco', invite_code: 'VIAJE123' };
let espacios = [];
spaces.obtenerEspaciosUsuario = vi.fn(async () => espacios);
spaces.registrarGastoCompartido = vi.fn(async (_u, spaceId) => ({ snapshot: { source: 'default', shares: [{ user_id: 'u-1', cents: 10000 }] }, spaceId }));
spaces.liquidarCuentas = vi.fn(async () => ({ ok: true }));
spaces.obtenerResumenEspacio = vi.fn(async () => ({ balance: { debts: [] }, members: [], recentExpenses: [] }));
require('../../services/spaces-split').shareCents = vi.fn(() => 10000);

let pg;
let dispatchIntent;
// `corregir_multiple` parsea el mensaje con un LLM: acá devuelve lo que cada caso fije.
let correccionesMultiples = vi.fn(async () => []);
let servicios;
function montar(filas) {
  pg = postgrestFalso(filas);
  const cliente = createClient('http://postgrest-falso.local', 'clave-falsa', { global: { fetch: pg.fetch } });
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { supabase: cliente } };
  for (const p of RECARGAR) delete require.cache[p];
  const debts = require(r('services/debts.js'));
  const metas = require(r('services/metas.js'));
  const tx = require(r('services/transactions.js'));
  servicios = { debts, metas, tx };
  ({ dispatchIntent } = require(r('handlers/intent-registry.js')));
  return cliente;
}

const USUARIO = { id: 'u-1', nombre: 'Rayza', plan: 'premium', trial_estado: 'activo', trial_vence: '2099-01-01' };
function ctx() {
  const { debts, metas, tx } = servicios;
  return {
    supabase: require(dbPath).supabase,
    log: require('../../lib/logger'),
    hoyPeru: () => '2026-10-02', formatFecha: (f) => f, mesActual: 10, anioActual: 2026,
    validarMonto: require('../../lib/validators').validarMonto,
    registrarDeuda: debts.registrarDeuda, abonarDeuda: debts.abonarDeuda, marcarDeudaPagada: debts.marcarDeudaPagada,
    formatearResumenDeudas: debts.formatearResumenDeudas, consolidarDeudasPorContraparte: debts.consolidarDeudasPorContraparte,
    saldarTodasDeudas: debts.saldarTodasDeudas,
    abonarMetaService: metas.abonarMeta, calcularRitmoAhorro: metas.calcularRitmoAhorro,
    registrarLogro: vi.fn(async () => null), verificarRachaAportes: vi.fn(async () => 0), barraProgreso: () => '',
    obtenerUltimaTransaccion: tx.obtenerUltimaTransaccion, recategorizarTransaccion: tx.recategorizarTransaccion,
    corregirTransaccionEspecifica: tx.corregirTransaccionEspecifica,
    guardarReglaComercio: vi.fn(async () => ({ ok: true, destino: { categoria: 'Transporte', subcategoria: null } })),
    retroaplicarRegla: vi.fn(async () => 0),
    asegurarCategoriaUsuario: vi.fn(async () => null), crearSubcategoriaLibreUsuario: vi.fn(async () => null),
    parsearCorreccionesMultiples: correccionesMultiples,
  };
}
const decir = async (intencion, msg, datos = {}) => {
  const d = await dispatchIntent({ intencion, msg, datos, usuario: USUARIO, from: '51999', ctx: ctx() });
  return String(d.respuesta);
};

beforeEach(() => { pg = null; espacios = []; vi.clearAllMocks(); });
afterEach(() => { if (pg) expect(pg.sinModelar, 'el falso recibió algo que no modela').toEqual([]); });

// ─── Metas ───────────────────────────────────────────────────────────────────────────────────────

const meta = (id, nombre, created_at, extra = {}) => ({
  id, usuario_id: 'u-1', nombre, monto_objetivo: 2000, monto_actual: 100, completada: false,
  status: 'active', fecha_limite: null, monthly_quota: null, invite_code: null, colaborativa: false, created_at, ...extra,
});
// Laptop es la MÁS RECIENTE: es la que el fallback a `metas[0]` elegía.
const LAPTOP = meta('m-laptop', 'Laptop', '2026-09-20');
const VIAJE = meta('m-viaje', 'Viaje Cusco', '2026-09-01');
const AJENA = { ...meta('m-ajena', 'Moto', '2026-09-25'), usuario_id: 'u-2' };
const DOS_METAS = { metas_ahorro: [LAPTOP, VIAJE, AJENA], meta_aportes: [] };

describe('metas · un nombre dicho que no coincide no escribe sobre otra meta', () => {
  it('"elimina la meta moto" con Laptop y Viaje Cusco no borra nada', async () => {
    montar(DOS_METAS);
    const resp = await decir('eliminar_meta', 'elimina la meta moto', { nombre: 'moto' });
    expect(pg.escrituras('metas_ahorro'), 'borró otra meta').toEqual([]);
    expect(resp).toMatch(/No encontré ninguna meta \*moto\*/);
    expect(resp).toMatch(/Laptop/);
  });

  it('"sube la meta moto a 3000" no edita Laptop', async () => {
    montar(DOS_METAS);
    await decir('editar_meta', 'sube la meta moto a 3000', { nombre: 'moto', monto_nuevo: 3000 });
    expect(pg.escrituras('metas_ahorro')).toEqual([]);
    expect(pg.fila('metas_ahorro', 'm-laptop').monto_objetivo).toBe(2000);
  });

  it('"aboné 100 a la meta moto" no abona a Laptop', async () => {
    montar(DOS_METAS);
    const resp = await decir('abonar_meta', 'aboné 100 a la meta moto', { nombre_meta: 'moto', monto: 100 });
    expect(pg.escrituras(), 'abonó a otra meta').toEqual([]);
    expect(resp).toMatch(/No encontré ninguna meta \*moto\*/);
  });

  it('"abandona la meta moto" no abandona Laptop', async () => {
    montar(DOS_METAS);
    await decir('abandonar_plan', 'abandona la meta moto', { nombre: 'moto' });
    expect(pg.escrituras()).toEqual([]);
    expect(pg.fila('metas_ahorro', 'm-laptop').status).toBe('active');
  });

  it('con UNA sola meta, un nombre que no es el suyo tampoco escribe', async () => {
    montar({ metas_ahorro: [LAPTOP], meta_aportes: [] });
    await decir('eliminar_meta', 'elimina la meta moto', { nombre: 'moto' });
    expect(pg.escrituras()).toEqual([]);
  });

  it('dos metas que coinciden por palabra ("viaje") preguntan cuál', async () => {
    montar({ metas_ahorro: [meta('m-eu', 'Viaje Europa', '2026-09-22'), VIAJE], meta_aportes: [] });
    const resp = await decir('eliminar_meta', 'elimina la meta viaje', { nombre: 'viaje' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/Viaje Europa/);
    expect(resp).toMatch(/Viaje Cusco/);
  });

  it('"viaje" con Viaje y Viaje Europa pregunta: la exacta no tiene prioridad (cuarta vuelta)', async () => {
    montar({ metas_ahorro: [meta('m-eu', 'Viaje Europa', '2026-09-22'), meta('m-v', 'Viaje', '2026-09-01')], meta_aportes: [] });
    await decir('eliminar_meta', 'elimina la meta viaje', { nombre: 'viaje' });
    expect(pg.escrituras()).toEqual([]);
  });

  it('sin nombre y con dos metas, "elimina mi meta" pregunta cuál', async () => {
    montar(DOS_METAS);
    const resp = await decir('eliminar_meta', 'elimina mi meta', {});
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/Cuál de tus metas/);
  });

  it('sin nombre y con dos metas, "aboné 100 a mi meta" pregunta cuál', async () => {
    montar(DOS_METAS);
    const resp = await decir('abonar_meta', 'aboné 100 a mi meta', { monto: 100 });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/Cuál de tus metas/);
  });

  it('"comparte mi meta viaje con Ana" comparte Viaje Cusco, no Laptop', async () => {
    montar(DOS_METAS);
    const resp = await decir('compartir_meta', 'comparte mi meta viaje con Ana', {});
    const upd = pg.escrituras('metas_ahorro').filter((p) => p.metodo === 'PATCH');
    expect(upd).toHaveLength(1);
    expect(upd[0].params).toContainEqual(['id', 'eq.m-viaje']);
    expect(resp).toMatch(/Viaje Cusco/);
  });

  it('control: "elimina la meta viaje" borra Viaje Cusco y nada más', async () => {
    montar(DOS_METAS);
    const resp = await decir('eliminar_meta', 'elimina la meta viaje', { nombre: 'viaje' });
    expect(pg.fila('metas_ahorro', 'm-viaje')).toBeUndefined();
    expect(pg.fila('metas_ahorro', 'm-laptop')).toBeDefined();
    expect(resp).toMatch(/Eliminé la meta \*Viaje Cusco\*/);
  });

  it('control: con una sola meta, "aboné 100 a mi meta" abona sin preguntar', async () => {
    montar({ metas_ahorro: [VIAJE], meta_aportes: [] });
    const resp = await decir('abonar_meta', 'aboné 100 a mi meta', { monto: 100 });
    expect(resp).toMatch(/Abono registrado/);
    expect(pg.fila('metas_ahorro', 'm-viaje').monto_actual).toBe(200);
  });

  it('control: "aboné 100 a la meta laptop" abona a Laptop aunque el modelo diga "meta laptop"', async () => {
    montar(DOS_METAS);
    await decir('abonar_meta', 'aboné 100 a la meta laptop', { nombre_meta: 'meta laptop', monto: 100 });
    expect(pg.fila('metas_ahorro', 'm-laptop').monto_actual).toBe(200);
    expect(pg.fila('metas_ahorro', 'm-viaje').monto_actual).toBe(100);
  });
});

// "Ahorré 200 para el viaje" llegaba del clasificador como `registrar_manual` con `es_ingreso`
// (15-dic-2026, lib/abono-meta.js). Los casos entran por ese intent, que es lo que el clasificador
// devuelve de verdad, y miran la base: un abono a la meta y CERO transacciones.
describe('metas · "ahorré X para <meta>" abona a la meta, no registra un ingreso', () => {
  const comoIngreso = (msg, monto) => decir('registrar_manual', msg, { monto, es_ingreso: true });

  it('"ahorré 200 para el viaje" abona a Viaje Cusco y no anota nada en transacciones', async () => {
    montar({ ...DOS_METAS, transacciones: [] });
    const resp = await comoIngreso('ahorré 200 para el viaje', 200);
    expect(pg.fila('metas_ahorro', 'm-viaje').monto_actual).toBe(300);
    expect(pg.fila('metas_ahorro', 'm-laptop').monto_actual).toBe(100);
    expect(pg.escrituras('transacciones'), 'se anotó como movimiento').toEqual([]);
    expect(resp).toMatch(/Abono registrado/);
    expect(resp).toMatch(/Viaje Cusco/);
  });

  it('la frase del check-in con el nombre completo ("ahorré 50 para Viaje Cusco") abona a esa', async () => {
    montar({ ...DOS_METAS, transacciones: [] });
    await comoIngreso('ahorré 50 para Viaje Cusco', 50);
    expect(pg.fila('metas_ahorro', 'm-viaje').monto_actual).toBe(150);
    expect(pg.escrituras('transacciones')).toEqual([]);
  });

  it('sin meta que calce, pregunta y no escribe nada', async () => {
    montar({ ...DOS_METAS, transacciones: [] });
    const resp = await comoIngreso('ahorré 200 para la moto', 200);
    expect(pg.escrituras(), 'escribió algo').toEqual([]);
    expect(resp).toMatch(/No encontré ninguna meta \*la moto\*/);
    expect(resp).toMatch(/Laptop/);
  });

  it('el monto sale de la cifra escrita, no del clasificador: "2k" que el modelo leyó como 2 abona 2000', async () => {
    montar({ ...DOS_METAS, transacciones: [] });
    await comoIngreso('ahorré 2k para la laptop', 2);
    expect(pg.fila('metas_ahorro', 'm-laptop').monto_actual).toBe(2100);
  });

  it('con un salto de línea no abona a la meta del ÚLTIMO "para" (revisión del 15-dic)', async () => {
    montar({ ...DOS_METAS, transacciones: [] });
    await comoIngreso('ahorré 200 para el viaje\n50 para la laptop', 200).catch(() => null);
    expect(pg.fila('metas_ahorro', 'm-laptop').monto_actual, 'abonó a Laptop').toBe(100);
    expect(pg.escrituras('meta_aportes')).toEqual([]);
  });

  it('sin ninguna meta, dice cómo crear una y no escribe nada', async () => {
    montar({ metas_ahorro: [], meta_aportes: [], transacciones: [] });
    const resp = await comoIngreso('ahorré 200 para el viaje', 200);
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/No tienes metas de ahorro activas/);
  });
});

// ─── Deudas ──────────────────────────────────────────────────────────────────────────────────────

const deuda = (id, contraparte, pendiente, created_at, extra = {}) => ({
  id, usuario_id: 'u-1', tipo: 'me_deben', contraparte, monto_original: pendiente, monto_pendiente: pendiente,
  moneda: 'PEN', estado: 'activa', descripcion: null, created_at, ...extra,
});
// Luisa es la más reciente: el `ilike '%Luis%'` ordenado por recencia la elegía a ella.
const LUISA = deuda('d-luisa', 'Luisa', 100, '2026-09-20');
const LUIS = deuda('d-luis', 'Luis', 50, '2026-09-01');
const LUIS_Y_LUISA = { deudas: [LUISA, LUIS], deuda_abonos: [] };

describe('deudas · "Luis" no alcanza a "Luisa"', () => {
  it('"salda todo con Luis" salda a Luis y deja a Luisa', async () => {
    montar(LUIS_Y_LUISA);
    const resp = await decir('saldar_todo_contraparte', 'salda todo con Luis', { contraparte: 'Luis' });
    expect(pg.fila('deudas', 'd-luis').estado).toBe('pagada');
    expect(pg.fila('deudas', 'd-luisa').estado, 'saldó a Luisa').toBe('activa');
    expect(resp).toMatch(/1 deuda con \*Luis\*/);
  });

  it('"Luis me pagó 20" abona a Luis, no a Luisa', async () => {
    montar(LUIS_Y_LUISA);
    await decir('abonar_deuda', 'Luis me pagó 20', { contraparte: 'Luis', monto: 20 });
    expect(pg.fila('deudas', 'd-luis').monto_pendiente).toBe(30);
    expect(pg.fila('deudas', 'd-luisa').monto_pendiente).toBe(100);
  });

  it('"Luis ya me pagó todo" marca a Luis', async () => {
    montar(LUIS_Y_LUISA);
    await decir('marcar_deuda_pagada', 'Luis ya me pagó todo', { contraparte: 'Luis' });
    expect(pg.fila('deudas', 'd-luis').estado).toBe('pagada');
    expect(pg.fila('deudas', 'd-luisa').estado).toBe('activa');
  });

  it('"Luis me pagó la mitad" saca la mitad de lo de Luis (25), no de Luisa', async () => {
    montar(LUIS_Y_LUISA);
    await decir('abonar_deuda', 'Luis me pagó la mitad', { contraparte: 'Luis' });
    expect(pg.fila('deudas', 'd-luis').monto_pendiente).toBe(25);
    expect(pg.fila('deudas', 'd-luisa').monto_pendiente).toBe(100);
  });

  it('dos personas que se llaman Luis: "Luis me pagó 20" pregunta cuál', async () => {
    montar({ deudas: [deuda('d-lp', 'Luis Pérez', 80, '2026-09-20'), deuda('d-ls', 'Luis Soto', 60, '2026-09-01')], deuda_abonos: [] });
    const resp = await decir('abonar_deuda', 'Luis me pagó 20', { contraparte: 'Luis', monto: 20 });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/Luis Pérez/);
    expect(resp).toMatch(/Luis Soto/);
  });

  it('"salda todo con Luis" con Luis Pérez y Luis Soto pregunta, no salda a los dos', async () => {
    montar({ deudas: [deuda('d-lp', 'Luis Pérez', 80, '2026-09-20'), deuda('d-ls', 'Luis Soto', 60, '2026-09-01')], deuda_abonos: [] });
    await decir('saldar_todo_contraparte', 'salda todo con Luis', { contraparte: 'Luis' });
    expect(pg.escrituras()).toEqual([]);
  });

  it('"Luis me debe 50" no borra como "opuesta" la deuda con Luisa', async () => {
    const reciente = new Date(Date.now() - 60 * 1000).toISOString();
    montar({ deudas: [deuda('d-luisa', 'Luisa', 50, reciente, { tipo: 'debo' })], deuda_abonos: [] });
    await decir('registrar_deuda', 'Luis me debe 50', { contraparte: 'Luis', monto: 50, tipo: 'me_deben' });
    expect(pg.fila('deudas', 'd-luisa'), 'borró la deuda con Luisa').toBeDefined();
  });

  it('control: la corrección de la opuesta sigue andando con la MISMA persona', async () => {
    const reciente = new Date(Date.now() - 60 * 1000).toISOString();
    montar({ deudas: [deuda('d-luis', 'luis ', 50, reciente, { tipo: 'debo' })], deuda_abonos: [] });
    await decir('registrar_deuda', 'Luis me debe 50', { contraparte: 'Luis', monto: 50, tipo: 'me_deben' });
    expect(pg.fila('deudas', 'd-luis')).toBeUndefined();
  });

  it('control: dos deudas con la MISMA persona, el abono va a la más reciente (como hoy)', async () => {
    montar({ deudas: [deuda('d-j2', 'Juan', 40, '2026-09-20'), deuda('d-j1', 'Juan', 70, '2026-09-01')], deuda_abonos: [] });
    await decir('abonar_deuda', 'Juan me pagó 10', { contraparte: 'Juan', monto: 10 });
    expect(pg.fila('deudas', 'd-j2').monto_pendiente).toBe(30);
    expect(pg.fila('deudas', 'd-j1').monto_pendiente).toBe(70);
  });

  it('control: "salda todo con Juan" salda TODAS las de Juan', async () => {
    montar({ deudas: [deuda('d-j2', 'Juan', 40, '2026-09-20'), deuda('d-j1', 'juan', 70, '2026-09-01'), LUISA], deuda_abonos: [] });
    const resp = await decir('saldar_todo_contraparte', 'salda todo con Juan', { contraparte: 'Juan' });
    expect(pg.fila('deudas', 'd-j2').estado).toBe('pagada');
    expect(pg.fila('deudas', 'd-j1').estado).toBe('pagada');
    expect(pg.fila('deudas', 'd-luisa').estado).toBe('activa');
    expect(resp).toMatch(/2 deudas/);
  });

  // Desde el 07-oct "me pagó" dice el lado (lib/prestamos.js), y sin deuda de ese lado se pregunta
  // qué era en vez de mandar a revisar: el texto cambió, lo que se afirma (no escribe, nombra a
  // Pedro y no a Luis) no.
  it('control: una persona que no existe no escribe y dice que no tiene esa deuda', async () => {
    montar(LUIS_Y_LUISA);
    const resp = await decir('abonar_deuda', 'Pedro me pagó 20', { contraparte: 'Pedro', monto: 20 });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/No tengo anotado que \*Pedro\* te deba/);
  });

  it('"Luis" con solo Luis Pérez anotado: el apellido no hace falta', async () => {
    montar({ deudas: [deuda('d-lp', 'Luis Pérez', 80, '2026-09-20')], deuda_abonos: [] });
    await decir('abonar_deuda', 'Luis me pagó 20', { contraparte: 'Luis', monto: 20 });
    expect(pg.fila('deudas', 'd-lp').monto_pendiente).toBe(60);
  });

  it('las deudas de otra persona no entran en la resolución', async () => {
    montar({ deudas: [{ ...deuda('d-ajena', 'Luis', 50, '2026-09-25'), usuario_id: 'u-2' }, LUISA], deuda_abonos: [] });
    await decir('abonar_deuda', 'Luis me pagó 20', { contraparte: 'Luis', monto: 20 });
    expect(pg.fila('deudas', 'd-ajena').monto_pendiente).toBe(50);
    expect(pg.fila('deudas', 'd-luisa').monto_pendiente).toBe(100);
  });
});

// ─── Espacios ────────────────────────────────────────────────────────────────────────────────────

describe('espacios · el gasto compartido va al espacio que la persona nombra', () => {
  it('"pagué 200 del hotel en el espacio playa" con Depa y Viaje Cusco no anota en ninguno', async () => {
    montar({});
    espacios = [ESPACIO_DEPA, ESPACIO_VIAJE];
    const resp = await decir('registrar_gasto_espacio', 'pagué 200 del hotel en el espacio playa', { monto: 200, nombre_espacio: 'playa' });
    expect(spaces.registrarGastoCompartido, 'anotó en otro espacio').not.toHaveBeenCalled();
    expect(resp).toMatch(/No encontré ningún espacio \*playa\*/);
  });

  it('sin nombre y con dos espacios, "pagué 200 de luz" pregunta en cuál', async () => {
    montar({});
    espacios = [ESPACIO_DEPA, ESPACIO_VIAJE];
    const resp = await decir('registrar_gasto_espacio', 'pagué 200 de luz', { monto: 200 });
    expect(spaces.registrarGastoCompartido).not.toHaveBeenCalled();
    expect(resp).toMatch(/Cuál de tus espacios/);
  });

  it('"invita a alguien al espacio playa" no reparte el link de Depa', async () => {
    montar({ space_members: [] });
    espacios = [ESPACIO_DEPA, ESPACIO_VIAJE];
    const resp = await decir('invitar_espacio', 'invita a alguien al espacio playa', { nombre_espacio: 'playa' });
    expect(resp).not.toMatch(/DEPA1234/);
    expect(resp).not.toMatch(/VIAJE123/);
  });

  it('"le pagué 50 a Ana del depa" con Mariana y Ana Torres le paga a Ana Torres', async () => {
    montar({ space_members: [
      { id: 'sm-1', space_id: 's-depa', user_id: 'u-1', usuarios: { nombre: 'Rayza' } },
      { id: 'sm-2', space_id: 's-depa', user_id: 'u-mariana', usuarios: { nombre: 'Mariana' } },
      { id: 'sm-3', space_id: 's-depa', user_id: 'u-ana', usuarios: { nombre: 'Ana Torres' } },
    ] });
    espacios = [ESPACIO_DEPA];
    await decir('liquidar_espacio', 'le pagué 50 a Ana del depa', { monto: 50, contraparte: 'Ana', nombre_espacio: 'depa' });
    expect(spaces.liquidarCuentas).toHaveBeenCalledWith('s-depa', 'u-1', 'u-ana', 50);
  });

  it('control: con un solo espacio y sin nombre, anota ahí', async () => {
    montar({});
    espacios = [ESPACIO_DEPA];
    await decir('registrar_gasto_espacio', 'pagué 200 de luz', { monto: 200 });
    expect(spaces.registrarGastoCompartido).toHaveBeenCalledWith('u-1', 's-depa', 200, null, null);
  });

  it('control: "pagué 200 del hotel en viaje" anota en Viaje Cusco', async () => {
    montar({});
    espacios = [ESPACIO_DEPA, ESPACIO_VIAJE];
    await decir('registrar_gasto_espacio', 'pagué 200 del hotel en viaje', { monto: 200, nombre_espacio: 'viaje' });
    expect(spaces.registrarGastoCompartido).toHaveBeenCalledWith('u-1', 's-viaje', 200, null, null);
  });
});

// ─── Restaurar lo borrado (backlog, ítem 43) ─────────────────────────────────────────────────────

const borrado = (id, comercio, monto, deleted_at) => ({
  id, usuario_id: 'u-1', restored_at: null, deleted_at,
  snapshot: { comercio, monto, monto_pen: monto, moneda: 'PEN', fecha: deleted_at.slice(0, 10), categoria: 'Ocio', tipo: 'gasto' },
});
// El cine es el último borrado: el fallback lo restauraba con cualquier pedido que no coincidiera.
const CINE = borrado('e-cine', 'Cine', 30, '2026-10-01T10:00:00');
const KFC = borrado('e-kfc', 'KFC', 25, '2026-09-28T10:00:00');

describe('restaurar · un pedido que no coincide no restaura otro gasto', () => {
  it('"recupera el gasto de la pizza" no restaura el cine', async () => {
    montar({ transacciones_eliminadas: [CINE, KFC], transacciones: [] });
    const resp = await decir('restaurar_eliminado', 'recupera el gasto de la pizza', { comercio: 'pizza' });
    expect(pg.escrituras(), 'restauró otro gasto').toEqual([]);
    expect(resp).toMatch(/pizza/);
  });

  it('"recupera el de 99" no restaura nada si ninguno era de 99', async () => {
    montar({ transacciones_eliminadas: [CINE, KFC], transacciones: [] });
    await decir('restaurar_eliminado', 'recupera el de 99', { monto: 99 });
    expect(pg.escrituras()).toEqual([]);
  });

  it('"recupera el uber" con Uber y Uber Eats borrados no restaura el Uber Eats (pregunta: son dos nombres)', async () => {
    montar({ transacciones_eliminadas: [borrado('e-ue', 'Uber Eats', 40, '2026-10-01T12:00:00'), borrado('e-u', 'Uber', 12, '2026-09-30T12:00:00')], transacciones: [] });
    const resp = await decir('restaurar_eliminado', 'recupera el uber', { comercio: 'uber' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/Uber Eats/);
  });

  it('dos comercios distintos que coinciden por palabra preguntan cuál', async () => {
    montar({ transacciones_eliminadas: [borrado('e-1', 'Pizza Hut', 40, '2026-10-01T12:00:00'), borrado('e-2', 'Pizza Raúl', 22, '2026-09-30T12:00:00')], transacciones: [] });
    const resp = await decir('restaurar_eliminado', 'recupera la pizza', { comercio: 'pizza' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/Pizza Hut/);
    expect(resp).toMatch(/Pizza Raúl/);
  });

  it('control: "restaura" a secas restaura el último borrado', async () => {
    montar({ transacciones_eliminadas: [CINE, KFC], transacciones: [] });
    await decir('restaurar_eliminado', 'restaura', {});
    expect(pg.escrituras('transacciones')[0].cuerpo.comercio).toBe('Cine');
  });

  it('control: "restaura" a secas con un comercio que el modelo sacó del historial restaura el último', async () => {
    // Es lo que hacía inseguro el arreglo ingenuo (DEFECTOS, 02-oct): la guarda de datos-dichos
    // descarta el comercio no dicho, así que "sin match no restaura" no rompe este caso.
    montar({ transacciones_eliminadas: [CINE, KFC], transacciones: [] });
    await decir('restaurar_eliminado', 'restaura', { comercio: 'pizza' });
    expect(pg.escrituras('transacciones')[0].cuerpo.comercio).toBe('Cine');
  });

  it('control: "recupera el kfc" restaura el KFC', async () => {
    montar({ transacciones_eliminadas: [CINE, KFC], transacciones: [] });
    await decir('restaurar_eliminado', 'recupera el kfc', { comercio: 'kfc' });
    expect(pg.escrituras('transacciones')[0].cuerpo.comercio).toBe('KFC');
  });

  it('"recupera lo de lina" no restaura la Gasolina (el servidor la trae por subcadena; decide la palabra)', async () => {
    montar({ transacciones_eliminadas: [borrado('e-g', 'Gasolina', 50, '2026-10-01T12:00:00'), KFC], transacciones: [] });
    const resp = await decir('restaurar_eliminado', 'recupera lo de lina', { comercio: 'lina' });
    expect(pg.escrituras(), 'restauró la gasolina').toEqual([]);
    expect(resp).toMatch(/no restauré nada/);
  });

  it('un borrado viejo, fuera del tope de los más recientes, se encuentra por nombre', async () => {
    // 55 > TOPE_BORRADOS (50): sin el filtro en la consulta, Cineplanet queda fuera del recorte.
    const recientes = Array.from({ length: 55 }, (_, i) => borrado('e-r' + i, 'Taxi', 10, new Date(Date.UTC(2026, 9, 1, 23, 0, 0) - i * 60000).toISOString().slice(0, 19)));
    montar({ transacciones_eliminadas: [...recientes, borrado('e-viejo', 'Cineplanet', 35, '2026-08-01T10:00:00')], transacciones: [] });
    await decir('restaurar_eliminado', 'recupera lo de cineplanet', { comercio: 'cineplanet' });
    expect(pg.escrituras('transacciones')[0]?.cuerpo.comercio).toBe('Cineplanet');
  });
});

// ─── Corregir la categoría de un comercio ────────────────────────────────────────────────────────

const tx = (id, comercio, created_at, extra = {}) => ({
  id, usuario_id: 'u-1', comercio, monto: 20, monto_pen: 20, moneda: 'PEN', categoria: 'Otros',
  subcategoria: null, tipo: 'gasto', fecha: created_at.slice(0, 10), created_at, ...extra,
});

describe('corregir_categoria · el comercio dicho, no el que lo contiene', () => {
  it('"el uber era transporte" con Uber y Uber Eats no mueve el Uber Eats más reciente (pregunta)', async () => {
    montar({ transacciones: [tx('t-ue', 'Uber Eats', '2026-10-01T12:00:00'), tx('t-u', 'Uber', '2026-09-30T12:00:00')] });
    await decir('corregir_categoria', 'el uber era transporte', { comercio: 'uber', categoria_nueva: 'Transporte' });
    expect(pg.fila('transacciones', 't-ue').categoria, 'movió el Uber Eats').toBe('Otros');
    expect(pg.escrituras('transacciones')).toEqual([]);
  });

  it('control: "el uber eats era salud" mueve el Uber Eats y no el Uber', async () => {
    montar({ transacciones: [tx('t-ue', 'Uber Eats', '2026-10-01T12:00:00'), tx('t-u', 'Uber', '2026-09-30T12:00:00')] });
    await decir('corregir_categoria', 'el uber eats era salud', { comercio: 'uber eats', categoria_nueva: 'Salud' });
    expect(pg.fila('transacciones', 't-ue').categoria).toBe('Salud');
    expect(pg.fila('transacciones', 't-u').categoria).toBe('Otros');
  });

  it('dos comercios que coinciden por palabra preguntan cuál', async () => {
    montar({ transacciones: [tx('t-1', 'Pedidosya Chifa', '2026-10-01T12:00:00'), tx('t-2', 'Pedidosya Kfc', '2026-09-30T12:00:00')] });
    const resp = await decir('corregir_categoria', 'lo de pedidosya era delivery', { comercio: 'pedidosya', categoria_nueva: 'Delivery' });
    expect(pg.escrituras('transacciones')).toEqual([]);
    expect(resp).toMatch(/Pedidosya Chifa/);
  });

  it('"starbucks coffee" con solo Starbucks anotado no mueve nada: ofrece Starbucks', async () => {
    montar({ transacciones: [tx('t-s', 'Starbucks', '2026-10-01T12:00:00')] });
    const resp = await decir('corregir_categoria', 'el starbucks coffee era comida', { comercio: 'starbucks coffee', categoria_nueva: 'Comida' });
    expect(pg.escrituras('transacciones')).toEqual([]);
    expect(resp).toMatch(/Starbucks/);
  });

  it('"lina" no mueve la gasolina', async () => {
    montar({ transacciones: [tx('t-g', 'Gasolina', '2026-10-01T12:00:00')] });
    await decir('corregir_categoria', 'lo de lina era belleza', { comercio: 'lina', categoria_nueva: 'Belleza' });
    expect(pg.escrituras('transacciones')).toEqual([]);
  });

  it('control: "el uber era transporte" con solo Uber Eats lo mueve (la palabra está entera)', async () => {
    montar({ transacciones: [tx('t-ue', 'Uber Eats', '2026-10-01T12:00:00')] });
    await decir('corregir_categoria', 'el uber era transporte', { comercio: 'uber', categoria_nueva: 'Transporte' });
    expect(pg.fila('transacciones', 't-ue').categoria).toBe('Transporte');
  });

  it('control: con varios del mismo comercio, mueve el más reciente', async () => {
    montar({ transacciones: [tx('t-2', 'Taxi', '2026-10-01T12:00:00'), tx('t-1', 'taxi', '2026-09-30T12:00:00')] });
    await decir('corregir_categoria', 'el taxi era transporte', { comercio: 'taxi', categoria_nueva: 'Transporte' });
    expect(pg.fila('transacciones', 't-2').categoria).toBe('Transporte');
    expect(pg.fila('transacciones', 't-1').categoria).toBe('Otros');
  });

  it('control: un comercio con tilde se encuentra sin ella ("cafe" → "Café Haití")', async () => {
    montar({ transacciones: [tx('t-c', 'Café Haití', '2026-10-01T12:00:00')] });
    await decir('corregir_categoria', 'el cafe haiti era salud', { comercio: 'cafe haiti', categoria_nueva: 'Salud' });
    expect(pg.fila('transacciones', 't-c').categoria).toBe('Salud');
  });

  it('un comercio con comodín (`*`) no alcanza a todos', async () => {
    montar({ transacciones: [tx('t-a', 'Wong', '2026-10-01T12:00:00'), tx('t-b', 'IZI*BARBANEGRA', '2026-09-30T12:00:00')] });
    await decir('corregir_categoria', 'lo de izi*barbanegra era belleza', { comercio: 'IZI*BARBANEGRA', categoria_nueva: 'Belleza' });
    expect(pg.fila('transacciones', 't-a').categoria).toBe('Otros');
    expect(pg.fila('transacciones', 't-b').categoria).toBe('Belleza');
  });
});

// ─── Retroaplicar una regla (en lote: por palabra entera, nunca por subcadena) ──────────────────

describe('retroaplicarRegla · "lina" no alcanza a "gasolina"', () => {
  const FILAS_LINA = [
    tx('t-1', 'Lina', '2026-10-01T12:00:00'), tx('t-2', 'Lina Salon', '2026-09-30T12:00:00'),
    tx('t-3', 'Gasolina', '2026-09-29T12:00:00'), tx('t-4', 'Medicina Catalina', '2026-09-28T12:00:00'),
    { ...tx('t-5', 'Lina', '2026-09-27T12:00:00'), usuario_id: 'u-2' },
  ];
  it('mueve Lina y Lina Salon; deja la gasolina, la medicina y lo de otra persona', async () => {
    montar({ transacciones: FILAS_LINA });
    const n = await servicios.tx.retroaplicarRegla('u-1', 'lina', 'Belleza', null);
    expect(n).toBe(2);
    expect(pg.fila('transacciones', 't-1').categoria).toBe('Belleza');
    expect(pg.fila('transacciones', 't-2').categoria).toBe('Belleza');
    expect(pg.fila('transacciones', 't-3').categoria).toBe('Otros');
    expect(pg.fila('transacciones', 't-4').categoria).toBe('Otros');
    expect(pg.fila('transacciones', 't-5').categoria).toBe('Otros');
  });

  it('control: "pedidosya" alcanza sus variantes ("todo lo de pedidosya" las quiere)', async () => {
    montar({ transacciones: [tx('t-1', 'Pedidosya Chifa Fong', '2026-10-01T12:00:00'), tx('t-2', 'PEDIDOSYA*PLUS', '2026-09-30T12:00:00'), tx('t-3', 'Rappi', '2026-09-29T12:00:00')] });
    const n = await servicios.tx.retroaplicarRegla('u-1', 'pedidosya', 'Delivery', null);
    expect(n).toBe(2);
    expect(pg.fila('transacciones', 't-3').categoria).toBe('Otros');
  });
});

// ─── Presupuestos ────────────────────────────────────────────────────────────────────────────────

const pres = (id, categoria) => ({ id, usuario_id: 'u-1', categoria, monto_limite: 300, mes: 10, anio: 2026 });

describe('eliminar_presupuesto · la categoría dicha, no la que la contiene', () => {
  it('"elimina el presupuesto de comida" con Comida rápida y Comida no borra ninguno (pregunta)', async () => {
    montar({ presupuestos: [pres('p-cr', 'Comida rápida'), pres('p-c', 'Comida')] });
    await decir('eliminar_presupuesto', 'elimina el presupuesto de comida', { categoria: 'comida' });
    expect(pg.escrituras()).toEqual([]);
  });

  it('control: "elimina el presupuesto de comida rápida" borra Comida rápida', async () => {
    // Comida rápida NO va primera: así borrar "el primero que devolvió la base" no pasa por acierto.
    montar({ presupuestos: [pres('p-c', 'Comida'), pres('p-cr', 'Comida rápida')] });
    await decir('eliminar_presupuesto', 'elimina el presupuesto de comida rápida', { categoria: 'comida rápida' });
    expect(pg.fila('presupuestos', 'p-cr')).toBeUndefined();
    expect(pg.fila('presupuestos', 'p-c')).toBeDefined();
  });

  it('dos categorías que coinciden por palabra preguntan cuál', async () => {
    montar({ presupuestos: [pres('p-cr', 'Comida rápida'), pres('p-cc', 'Comida china')] });
    const resp = await decir('eliminar_presupuesto', 'elimina el presupuesto de comida', { categoria: 'comida' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/Comida rápida/);
  });
});

describe('eliminar_presupuesto · un presupuesto por subcategoría se nombra por su subcategoría (13-dic-2026)', () => {
  const sub = (id, categoria, subcategoria) => ({ ...pres(id, categoria), subcategoria });

  it('"elimina mi presupuesto de delivery" borra Alimentación › Delivery y deja la raíz', async () => {
    montar({ presupuestos: [sub('p-a', 'Alimentación', null), sub('p-d', 'Alimentación', 'Delivery'), sub('p-t', 'Transporte', null)] });
    const resp = await decir('eliminar_presupuesto', 'elimina mi presupuesto de delivery', { categoria: 'delivery' });
    expect(pg.fila('presupuestos', 'p-d')).toBeUndefined();
    expect(pg.fila('presupuestos', 'p-a')).toBeDefined();
    expect(resp).toMatch(/Alimentación › Delivery/);
  });

  it('"elimina el presupuesto de alimentación" borra la raíz, no la subcategoría', async () => {
    montar({ presupuestos: [sub('p-d', 'Alimentación', 'Delivery'), sub('p-a', 'Alimentación', null)] });
    await decir('eliminar_presupuesto', 'elimina el presupuesto de alimentación', { categoria: 'alimentación' });
    expect(pg.fila('presupuestos', 'p-a')).toBeUndefined();
    expect(pg.fila('presupuestos', 'p-d')).toBeDefined();
  });

  it('"alimentación delivery" también llega a la subcategoría', async () => {
    montar({ presupuestos: [sub('p-a', 'Alimentación', null), sub('p-d', 'Alimentación', 'Delivery')] });
    await decir('eliminar_presupuesto', 'elimina el presupuesto de alimentación delivery', { categoria: 'alimentación delivery' });
    expect(pg.fila('presupuestos', 'p-d')).toBeUndefined();
    expect(pg.fila('presupuestos', 'p-a')).toBeDefined();
  });

  it('sin raíz, "alimentación" con dos subcategorías pregunta cuál (no dice que no hay)', async () => {
    montar({ presupuestos: [sub('p-d', 'Alimentación', 'Delivery'), sub('p-m', 'Alimentación', 'Mercado')] });
    const resp = await decir('eliminar_presupuesto', 'elimina el presupuesto de alimentación', { categoria: 'alimentación' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).not.toMatch(/No tienes/);
    expect(resp).toMatch(/Delivery/);
    expect(resp).toMatch(/Mercado/);
  });

  it('"Alimentación" y "Alimentacion" son la misma categoría: borra, no pregunta', async () => {
    montar({ presupuestos: [sub('p-a1', 'Alimentación', null), sub('p-a2', 'Alimentacion', null)] });
    const resp = await decir('eliminar_presupuesto', 'elimina el presupuesto de alimentación', { categoria: 'alimentación' });
    expect(resp).not.toMatch(/Cuál elimino/);
    expect(pg.escrituras('presupuestos').length).toBe(1);
  });

  it('la misma subcategoría bajo dos raíces pregunta y no borra', async () => {
    montar({ presupuestos: [sub('p-ad', 'Alimentación', 'Delivery'), sub('p-cd', 'Compras', 'Delivery')] });
    const resp = await decir('eliminar_presupuesto', 'elimina el presupuesto de delivery', { categoria: 'delivery' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/Alimentación › Delivery/);
    expect(resp).toMatch(/Compras › Delivery/);
  });
});

// ─── Segunda ronda: lo que encontró la revisión adversarial de 469e728 ──────────────────────────

describe('revisión de 469e728 · la palabra corta y la "s" también distinguen', () => {
  it('"Carlos M me pagó 50" con solo Carlos R no abona a Carlos R', async () => {
    montar({ deudas: [deuda('d-cr', 'Carlos R', 100, '2026-09-20')], deuda_abonos: [] });
    await decir('abonar_deuda', 'Carlos M me pagó 50', { contraparte: 'Carlos M', monto: 50 });
    expect(pg.fila('deudas', 'd-cr').monto_pendiente).toBe(100);
  });

  it('"salda todo con Juan C" no salda a Juan P', async () => {
    montar({ deudas: [deuda('d-jp', 'Juan P', 80, '2026-09-20'), deuda('d-jp2', 'Juan P', 30, '2026-09-01')], deuda_abonos: [] });
    await decir('saldar_todo_contraparte', 'salda todo con Juan C', { contraparte: 'Juan C' });
    expect(pg.escrituras()).toEqual([]);
  });

  it('"Lucas me pagó 20" no abona a Luca, ni "salda todo con Marcos" salda a Marco', async () => {
    montar({ deudas: [deuda('d-luca', 'Luca', 80, '2026-09-20'), deuda('d-marco', 'Marco', 40, '2026-09-01')], deuda_abonos: [] });
    await decir('abonar_deuda', 'Lucas me pagó 20', { contraparte: 'Lucas', monto: 20 });
    await decir('saldar_todo_contraparte', 'salda todo con Marcos', { contraparte: 'Marcos' });
    expect(pg.escrituras()).toEqual([]);
  });

  it('el modelo no puede cambiar "Marco" por "Marcos" ni "Carlos" por "Carlos M"', async () => {
    montar({ deudas: [deuda('d-ms', 'Marcos', 80, '2026-09-20'), deuda('d-m', 'Marco', 40, '2026-09-01'),
      deuda('d-cm', 'Carlos M', 70, '2026-09-10'), deuda('d-cr', 'Carlos R', 60, '2026-09-05')], deuda_abonos: [] });
    await decir('abonar_deuda', 'Marco me pagó 20', { contraparte: 'Marcos', monto: 20 });
    await decir('abonar_deuda', 'Carlos me pagó 20', { contraparte: 'Carlos M', monto: 20 });
    expect(pg.fila('deudas', 'd-ms').monto_pendiente).toBe(80);
    expect(pg.fila('deudas', 'd-cm').monto_pendiente).toBe(70);
  });

  it('"aboné 200 a la meta viaje a NY" no abona a Viaje Cusco', async () => {
    montar(DOS_METAS);
    await decir('abonar_meta', 'aboné 200 a la meta viaje a NY', { nombre_meta: 'viaje a NY', monto: 200 });
    expect(pg.escrituras()).toEqual([]);
  });

  it('control: "Juan me pagó 20" con solo Juan Pérez sigue resolviendo', async () => {
    montar({ deudas: [deuda('d-jp', 'Juan Pérez', 80, '2026-09-20')], deuda_abonos: [] });
    await decir('abonar_deuda', 'Juan me pagó 20', { contraparte: 'Juan', monto: 20 });
    expect(pg.fila('deudas', 'd-jp').monto_pendiente).toBe(60);
  });
});

describe('revisión de 469e728 · el lote de una regla', () => {
  it('"Mi Banco" no alcanza a Banco Pichincha ni a Banco de la Nación', async () => {
    montar({ transacciones: [tx('t-mb', 'Mi Banco', '2026-10-01T12:00:00'), tx('t-bp', 'Banco Pichincha', '2026-09-30T12:00:00'), tx('t-bn', 'Banco de la Nacion', '2026-09-29T12:00:00')] });
    const n = await servicios.tx.retroaplicarRegla('u-1', 'Mi Banco', 'Prestamos', null);
    expect(n).toBe(1);
    expect(pg.fila('transacciones', 't-bp').categoria).toBe('Otros');
    expect(pg.fila('transacciones', 't-bn').categoria).toBe('Otros');
  });

  it('"lo de mi banco era salud" con solo Banco Pichincha no lo mueve', async () => {
    montar({ transacciones: [tx('t-bp', 'Banco Pichincha', '2026-09-30T12:00:00')] });
    await decir('corregir_categoria', 'lo de mi banco era salud', { comercio: 'mi banco', categoria_nueva: 'Salud' });
    expect(pg.fila('transacciones', 't-bp').categoria).toBe('Otros');
  });

  it('un comercio con comillas no inyecta otro valor en la lista del update', async () => {
    montar({ transacciones: [tx('t-w', 'Wong","Rappi', '2026-10-01T12:00:00'), tx('t-r', 'Rappi', '2026-09-30T12:00:00')] });
    await servicios.tx.retroaplicarRegla('u-1', 'Wong","Rappi', 'Super', null);
    expect(pg.fila('transacciones', 't-r').categoria, 'movió Rappi').toBe('Otros');
  });
});

describe('revisión de 469e728 · entidades distintas con el mismo nombre preguntan', () => {
  it('dos miembros que se llaman Ana: no le paga a una al azar', async () => {
    montar({ space_members: [
      { id: 'sm-1', space_id: 's-depa', user_id: 'u-1', usuarios: { nombre: 'Rayza' } },
      { id: 'sm-2', space_id: 's-depa', user_id: 'u-ana1', usuarios: { nombre: 'Ana' } },
      { id: 'sm-3', space_id: 's-depa', user_id: 'u-ana2', usuarios: { nombre: 'ana' } },
    ] });
    espacios = [ESPACIO_DEPA];
    await decir('liquidar_espacio', 'le pagué 50 a Ana del depa', { monto: 50, contraparte: 'Ana', nombre_espacio: 'depa' });
    expect(spaces.liquidarCuentas).not.toHaveBeenCalled();
  });

  it('dos espacios que se llaman Viaje: no anota en uno al azar', async () => {
    montar({});
    espacios = [{ id: 's-v1', name: 'Viaje', invite_code: 'V1' }, { id: 's-v2', name: 'Viaje', invite_code: 'V2' }];
    await decir('registrar_gasto_espacio', 'pagué 200 del hotel en viaje', { monto: 200, nombre_espacio: 'viaje' });
    expect(spaces.registrarGastoCompartido).not.toHaveBeenCalled();
  });
});

describe('revisión de 469e728 · lo que preguntaba de más', () => {
  it('"recupera la pizza de 40" con Pizza Hut (40) y Pizza Raúl (22) restaura Pizza Hut', async () => {
    montar({ transacciones_eliminadas: [borrado('e-1', 'Pizza Hut', 40, '2026-10-01T12:00:00'), borrado('e-2', 'Pizza Raúl', 22, '2026-09-30T12:00:00')], transacciones: [] });
    await decir('restaurar_eliminado', 'recupera la pizza de 40', { comercio: 'pizza', monto: 40 });
    expect(pg.escrituras('transacciones')[0]?.cuerpo.comercio).toBe('Pizza Hut');
  });

  it('la pregunta de "varios" usa la categoría pedida y no rompe la negrita con el `*` del nombre', async () => {
    montar({ transacciones: [tx('t-1', 'Rappi*Restaurante Kfc', '2026-10-01T12:00:00'), tx('t-2', 'Rappi*Farmacia', '2026-09-30T12:00:00')] });
    const res = await servicios.tx.recategorizarTransaccion('u-1', 'rappi', 'Delivery');
    expect(res.ok).toBe(false);
    expect(res.msg).not.toMatch(/transporte/i);
    expect(res.msg).not.toMatch(/Rappi\*Restaurante/);
  });

  it('la pregunta de "varios" no trae una orden de borrado lista para copiar', async () => {
    montar({ metas_ahorro: [meta('m-eu', 'Viaje Europa', '2026-09-22'), VIAJE], meta_aportes: [] });
    const resp = await decir('eliminar_meta', 'elimina la meta viaje', { nombre: 'viaje' });
    expect(resp).not.toMatch(/elimina la meta Viaje/);
  });
});

// ─── Tercera vuelta: lo que encontró la revisión de 3cd1ba1 ──────────────────────────────────────
// La guarda estricta preguntaba de más; la que cierra la familia ACHICA el selector a lo que la
// persona escribió (lib/datos-dichos.js, `achicarAlMensaje`) y deja decidir al resolver estricto.

describe('revisión de 3cd1ba1 · lo legítimo no pregunta', () => {
  it('"el mcdonalds era comida" mueve el McDonald\'s (el apóstrofe no se escribe en WhatsApp)', async () => {
    montar({ transacciones: [tx('t-m', "McDonald's", '2026-10-01T12:00:00')] });
    await decir('corregir_categoria', 'el mcdonalds era salud', { comercio: 'mcdonalds', categoria_nueva: 'Salud' });
    expect(pg.fila('transacciones', 't-m').categoria).toBe('Salud');
  });

  it('"recupera lo de dominos" restaura el Domino\'s', async () => {
    montar({ transacciones_eliminadas: [borrado('e-d', "Domino's", 45, '2026-10-01T12:00:00')], transacciones: [] });
    await decir('restaurar_eliminado', 'recupera lo de dominos', { comercio: 'dominos' });
    expect(pg.escrituras('transacciones')[0]?.cuerpo.comercio).toBe("Domino's");
  });

  it('la regla de "mcdonalds" se retroaplica a McDonald\'s y MCDONALD\'S', async () => {
    montar({ transacciones: [tx('t-1', "McDonald's", '2026-10-01T12:00:00'), tx('t-2', "MCDONALD'S", '2026-09-30T12:00:00'), tx('t-3', 'Donald Shop', '2026-09-29T12:00:00')] });
    expect(await servicios.tx.retroaplicarRegla('u-1', 'mcdonalds', 'Comida', null)).toBe(2);
    expect(pg.fila('transacciones', 't-3').categoria).toBe('Otros');
  });

  it('"mi mamá me pagó 50" abona a Mamá (exacta sin el posesivo)', async () => {
    montar({ deudas: [deuda('d-ma', 'Mamá', 100, '2026-09-20'), deuda('d-j', 'Juan', 30, '2026-09-01')], deuda_abonos: [] });
    await decir('abonar_deuda', 'mi mamá me pagó 50', { contraparte: 'mi mamá', monto: 50 });
    expect(pg.fila('deudas', 'd-ma').monto_pendiente).toBe(50);
  });

  it('pero "lo de mi banco" sigue sin alcanzar a Banco Pichincha (por palabra, "mi" cuenta)', async () => {
    montar({ deudas: [deuda('d-bp', 'Banco Pichincha', 500, '2026-09-20')], deuda_abonos: [] });
    await decir('abonar_deuda', 'le pagué 50 a mi banco', { contraparte: 'mi banco', monto: 50 });
    expect(pg.fila('deudas', 'd-bp').monto_pendiente).toBe(500);
  });

  it('"aboné 100 al fondo de emergencias" abona a la meta Fondo de emergencia, diga el modelo lo que diga', async () => {
    montar({ metas_ahorro: [meta('m-f', 'Fondo de emergencia', '2026-09-20'), VIAJE], meta_aportes: [] });
    await decir('abonar_meta', 'aboné 100 al fondo de emergencias', { nombre_meta: 'Fondo de emergencia', monto: 100 });
    expect(pg.fila('metas_ahorro', 'm-f').monto_actual).toBe(200);
  });

  it('"el doctor ramírez me prestó 200" crea la deuda (crear no elige fila: el nombre se guarda tal cual)', async () => {
    montar({ deudas: [], deuda_abonos: [] });
    await decir('registrar_deuda', 'el doctor ramírez me prestó 200', { contraparte: 'Dr. Ramírez', monto: 200, tipo: 'debo' });
    expect(pg.tablas.deudas.map((d) => d.contraparte)).toEqual(['Dr. Ramírez']);
  });

  it('"le presté 60 a mis primos" crea la deuda con "primo"', async () => {
    montar({ deudas: [], deuda_abonos: [] });
    await decir('registrar_deuda', 'le presté 60 a mis primos', { contraparte: 'primo', monto: 60, tipo: 'me_deben' });
    expect(pg.tablas.deudas).toHaveLength(1);
  });

  it('"pagué 120 de luz en el depa" con "Depa 3B" del modelo PREGUNTA (costo declarado: la persona dijo menos)', async () => {
    montar({});
    espacios = [{ id: 's-3b', name: 'Depa 3B', invite_code: 'D3B' }];
    const resp = await decir('registrar_gasto_espacio', 'pagué 120 de luz en el depa', { monto: 120, nombre_espacio: 'Depa 3B' });
    expect(spaces.registrarGastoCompartido).not.toHaveBeenCalled();
    expect(resp).toMatch(/Hablas de \*Depa 3B\*/);
  });

  it('control: sin nombre del modelo y con un solo espacio, "pagué 120 de luz en el depa" anota', async () => {
    montar({});
    espacios = [{ id: 's-3b', name: 'Depa 3B', invite_code: 'D3B' }];
    await decir('registrar_gasto_espacio', 'pagué 120 de luz en el depa', { monto: 120, nombre_espacio: 'depa' });
    expect(spaces.registrarGastoCompartido).toHaveBeenCalledWith('u-1', 's-3b', 120, null, null);
  });

  it('"Carlos me pagó 20" con el modelo diciendo "Carlos M" pregunta, haya una o dos (costo declarado)', async () => {
    montar({ deudas: [deuda('d-cm', 'Carlos M', 70, '2026-09-10'), deuda('d-cr', 'Carlos R', 60, '2026-09-05')], deuda_abonos: [] });
    await decir('abonar_deuda', 'Carlos me pagó 20', { contraparte: 'Carlos M', monto: 20 });
    expect(pg.escrituras()).toEqual([]);
    montar({ deudas: [deuda('d-cm', 'Carlos M', 70, '2026-09-10')], deuda_abonos: [] });
    const resp = await decir('abonar_deuda', 'Carlos me pagó 20', { contraparte: 'Carlos M', monto: 20 });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/Hablas de \*Carlos M\*/);
  });

  it('control: "Carlos me pagó 20" con el modelo diciendo "Carlos" y solo Carlos M anotado, le abona', async () => {
    montar({ deudas: [deuda('d-cm', 'Carlos M', 70, '2026-09-10')], deuda_abonos: [] });
    await decir('abonar_deuda', 'Carlos me pagó 20', { contraparte: 'Carlos', monto: 20 });
    expect(pg.fila('deudas', 'd-cm').monto_pendiente).toBe(50);
  });

  it('"Marco me pagó 20" con el modelo diciendo "Marcos" abona a Marco', async () => {
    montar({ deudas: [deuda('d-ms', 'Marcos', 80, '2026-09-20'), deuda('d-m', 'Marco', 40, '2026-09-01')], deuda_abonos: [] });
    await decir('abonar_deuda', 'Marco me pagó 20', { contraparte: 'Marcos', monto: 20 });
    expect(pg.fila('deudas', 'd-m').monto_pendiente).toBe(20);
    expect(pg.fila('deudas', 'd-ms').monto_pendiente).toBe(80);
  });
});

describe('revisión de 3cd1ba1 · dos metas con el mismo nombre no eligen una a ciegas', () => {
  const DOS_VIAJES = () => ({ metas_ahorro: [meta('m-v2', 'Viaje', '2026-09-20'), meta('m-v1', 'Viaje', '2026-09-01')], meta_aportes: [] });
  it('"aboné 100 a la meta viaje" no abona', async () => {
    montar(DOS_VIAJES());
    const resp = await decir('abonar_meta', 'aboné 100 a la meta viaje', { nombre_meta: 'viaje', monto: 100 });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/2 metas que se llaman \*Viaje\*/);
  });
  it('"elimina la meta viaje" no borra', async () => {
    montar(DOS_VIAJES());
    await decir('eliminar_meta', 'elimina la meta viaje', { nombre: 'viaje' });
    expect(pg.escrituras()).toEqual([]);
  });
});

describe('revisión de 3cd1ba1 · el lote de la regla pasa de los 100 ids', () => {
  it('250 movimientos de Uber se mueven los 250', async () => {
    const filas = Array.from({ length: 250 }, (_, i) => tx('t-' + String(i).padStart(3, '0'), 'Uber', '2026-09-01T12:00:00'));
    montar({ transacciones: [...filas, tx('t-ue', 'Uber Eats', '2026-10-01T12:00:00')] });
    // "Uber Eats" también: "uber" por palabra entera lo alcanza. Lo que se fija acá es que no se
    // pierda ningún trozo de 100.
    expect(await servicios.tx.retroaplicarRegla('u-1', 'uber', 'Transporte', null)).toBe(251);
    expect(pg.tablas.transacciones.filter((t) => t.categoria === 'Transporte')).toHaveLength(251);
  });
});

// ─── Cuarta vuelta: lo que encontró la revisión de 89690c0 ───────────────────────────────────────

describe('revisión de 89690c0 · achicar no puede soltar la palabra que distingue', () => {
  it('"aboné 100 a la meta viaje dos" con Viaje y Viaje 2 (el modelo dice "Viaje 2") no abona a Viaje', async () => {
    montar({ metas_ahorro: [meta('m-v', 'Viaje', '2026-09-20'), meta('m-v2', 'Viaje 2', '2026-09-01')], meta_aportes: [] });
    await decir('abonar_meta', 'aboné 100 a la meta viaje dos', { nombre_meta: 'Viaje 2', monto: 100 });
    expect(pg.escrituras()).toEqual([]);
  });

  it('"Juan junior me pagó 20" y "salda todo con Juan junior" con Juan y Juan Jr no tocan a Juan', async () => {
    montar({ deudas: [deuda('d-j', 'Juan', 100, '2026-09-20'), deuda('d-jj', 'Juan Jr', 50, '2026-09-01')], deuda_abonos: [] });
    await decir('abonar_deuda', 'Juan junior me pagó 20', { contraparte: 'Juan Jr', monto: 20 });
    await decir('saldar_todo_contraparte', 'salda todo con Juan junior', { contraparte: 'Juan Jr' });
    expect(pg.escrituras()).toEqual([]);
  });

  it('"pagué 120 de luz en el depa 3-b" con Depa y Depa 3B no anota en Depa', async () => {
    montar({});
    espacios = [{ id: 's-d', name: 'Depa', invite_code: 'D1' }, { id: 's-3b', name: 'Depa 3B', invite_code: 'D3B' }];
    await decir('registrar_gasto_espacio', 'pagué 120 de luz en el depa 3-b', { monto: 120, nombre_espacio: 'Depa 3B' });
    expect(spaces.registrarGastoCompartido).not.toHaveBeenCalledWith('u-1', 's-d', 120, null, null);
  });

  it('"le pagué 20 a Carlos" con Carlos A y Carlos R: la "a" del mensaje no es la de "Carlos A"', async () => {
    montar({ deudas: [deuda('d-ca', 'Carlos A', 70, '2026-09-10'), deuda('d-cr', 'Carlos R', 60, '2026-09-05')], deuda_abonos: [] });
    await decir('abonar_deuda', 'le pagué 20 a Carlos', { contraparte: 'Carlos A', monto: 20 });
    expect(pg.escrituras()).toEqual([]);
  });

  it('"aboné 2 mil a la meta viaje" con Viaje 1 y Viaje 2: el 2 del monto no elige Viaje 2', async () => {
    montar({ metas_ahorro: [meta('m-1', 'Viaje 1', '2026-09-20'), meta('m-2', 'Viaje 2', '2026-09-01')], meta_aportes: [] });
    await decir('abonar_meta', 'aboné 2 mil a la meta viaje', { nombre_meta: 'Viaje 2', monto: 2000 });
    expect(pg.escrituras()).toEqual([]);
  });

  it('"aboné 2026 a la meta viaje" con Viaje 2026 y Viaje 2027: el monto 2026 no elige la meta', async () => {
    montar({ metas_ahorro: [meta('m-26', 'Viaje 2026', '2026-09-20'), meta('m-27', 'Viaje 2027', '2026-09-01')], meta_aportes: [] });
    await decir('abonar_meta', 'aboné 2026 a la meta viaje', { nombre_meta: 'Viaje 2026', monto: 2026 });
    expect(pg.escrituras()).toEqual([]);
  });

  it('control: "aboné 100 a la meta viaje 2" abona a Viaje 2', async () => {
    montar({ metas_ahorro: [meta('m-v', 'Viaje', '2026-09-20'), meta('m-v2', 'Viaje 2', '2026-09-01')], meta_aportes: [] });
    await decir('abonar_meta', 'aboné 100 a la meta viaje 2', { nombre_meta: 'Viaje 2', monto: 100 });
    expect(pg.fila('metas_ahorro', 'm-v2').monto_actual).toBe(200);
    expect(pg.fila('metas_ahorro', 'm-v').monto_actual).toBe(100);
  });
});

describe('revisión de 89690c0 · el posesivo exacto es solo "mi", y nunca en lotes', () => {
  it('"su mamá me pagó 50" no abona a Mamá', async () => {
    montar({ deudas: [deuda('d-ma', 'Mamá', 100, '2026-09-20'), deuda('d-j', 'Juan', 30, '2026-09-01')], deuda_abonos: [] });
    await decir('abonar_deuda', 'su mamá me pagó 50', { contraparte: 'su mamá', monto: 50 });
    expect(pg.fila('deudas', 'd-ma').monto_pendiente).toBe(100);
  });

  it('la regla de "Mi Banco" no se retroaplica a "BANCO"', async () => {
    montar({ transacciones: [tx('t-mb', 'Mi Banco', '2026-10-01T12:00:00'), tx('t-b', 'BANCO', '2026-09-30T12:00:00')] });
    expect(await servicios.tx.retroaplicarRegla('u-1', 'Mi Banco', 'Prestamos', null)).toBe(1);
    expect(pg.fila('transacciones', 't-b').categoria).toBe('Otros');
  });
});

// ─── Quinta vuelta: lo que encontró el fuzz de 19bf37b y el control de prod ──────────────────────

describe('fuzz de 19bf37b · el selector es lo que la persona dijo, también lo que dijo DESPUÉS', () => {
  it('H1 "aboné a la meta viaje 2 mil" (Viaje, Viaje 2; modelo "Viaje 2") no abona a Viaje 2', async () => {
    montar({ metas_ahorro: [meta('m-v', 'Viaje', '2026-09-20'), meta('m-v2', 'Viaje 2', '2026-09-01')], meta_aportes: [] });
    await decir('abonar_meta', 'aboné a la meta viaje 2 mil', { nombre_meta: 'Viaje 2', monto: 2000 });
    expect(pg.escrituras()).toEqual([]);
  });
  it('H2 "le pagué a Pedro 2 mil" (Pedro, Pedro 2; modelo "Pedro 2") no toca a Pedro 2', async () => {
    montar({ deudas: [deuda('d-p', 'Pedro', 3000, '2026-09-20'), deuda('d-p2', 'Pedro 2', 2500, '2026-09-01')], deuda_abonos: [] });
    await decir('abonar_deuda', 'le pagué a Pedro 2 mil', { contraparte: 'Pedro 2', monto: 2000 });
    expect(pg.fila('deudas', 'd-p2').monto_pendiente).toBe(2500);
  });
  it('H3 "le di 50 a Carlos a cuenta" (Carlos A, Carlos R; modelo "Carlos A") no escribe', async () => {
    montar({ deudas: [deuda('d-ca', 'Carlos A', 70, '2026-09-10'), deuda('d-cr', 'Carlos R', 60, '2026-09-05')], deuda_abonos: [] });
    await decir('abonar_deuda', 'le di 50 a Carlos a cuenta', { contraparte: 'Carlos A', monto: 50 });
    expect(pg.escrituras()).toEqual([]);
  });
  it('H4 "salda todo con Carlos y el resto lo vemos" (Carlos, Carlos Y; modelo "Carlos Y") no salda a Carlos Y', async () => {
    montar({ deudas: [deuda('d-c', 'Carlos', 70, '2026-09-10'), deuda('d-cy', 'Carlos Y', 60, '2026-09-05')], deuda_abonos: [] });
    await decir('saldar_todo_contraparte', 'salda todo con Carlos y el resto lo vemos', { contraparte: 'Carlos Y' });
    expect(pg.fila('deudas', 'd-cy').estado).toBe('activa');
  });
  it('H5 "Juan Jr me pagó 20" (Juan, Juan Jr; modelo "Juan") no abona a Juan (pregunta: son dos nombres)', async () => {
    montar({ deudas: [deuda('d-j', 'Juan', 100, '2026-09-20'), deuda('d-jj', 'Juan Jr', 50, '2026-09-01')], deuda_abonos: [] });
    await decir('abonar_deuda', 'Juan Jr me pagó 20', { contraparte: 'Juan', monto: 20 });
    expect(pg.escrituras()).toEqual([]);
  });
  it('H6 "aboné 100 a la meta viaje 2" (Viaje, Viaje 2; modelo "Viaje") no abona a Viaje (pregunta)', async () => {
    montar({ metas_ahorro: [meta('m-v', 'Viaje', '2026-09-20'), meta('m-v2', 'Viaje 2', '2026-09-01')], meta_aportes: [] });
    await decir('abonar_meta', 'aboné 100 a la meta viaje 2', { nombre_meta: 'Viaje', monto: 100 });
    expect(pg.escrituras()).toEqual([]);
  });
  it('"elimina la meta viaje europa" con el modelo diciendo "Viaje Cusco" no borra Viaje Cusco', async () => {
    montar(DOS_METAS);
    await decir('eliminar_meta', 'elimina la meta viaje europa', { nombre: 'Viaje Cusco' });
    expect(pg.escrituras()).toEqual([]);
  });
  it('"elimina la meta viaje" con el modelo diciendo "Viaje Cusco" (12 de 12 medido) pregunta mostrando el nombre', async () => {
    montar(DOS_METAS);
    const resp = await decir('eliminar_meta', 'elimina la meta viaje', { nombre: 'Viaje Cusco' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/Hablas de \*Viaje Cusco\*/);
  });

  it('control: con el nombre entero, "elimina la meta viaje cusco" borra Viaje Cusco y deja Laptop', async () => {
    montar(DOS_METAS);
    await decir('eliminar_meta', 'elimina la meta viaje cusco', { nombre: 'Viaje Cusco' });
    expect(pg.fila('metas_ahorro', 'm-viaje')).toBeUndefined();
    expect(pg.fila('metas_ahorro', 'm-laptop')).toBeDefined();
  });
});

describe('fuzz de la quinta vuelta · un número que es el monto no es el nombre', () => {
  const DOS_ANIOS = () => ({ metas_ahorro: [meta('m-26', 'Viaje 2026', '2026-09-20'), meta('m-27', 'Viaje 2027', '2026-09-01')], meta_aportes: [] });
  it('"aboné a la meta viaje 2026" (monto 2026) con Viaje 2026 y Viaje 2027 no abona', async () => {
    montar(DOS_ANIOS());
    await decir('abonar_meta', 'aboné a la meta viaje 2026', { nombre_meta: 'Viaje 2026', monto: 2026 });
    expect(pg.escrituras()).toEqual([]);
  });
  it('control: "aboné 100 a la meta viaje 2026" abona a Viaje 2026', async () => {
    montar(DOS_ANIOS());
    await decir('abonar_meta', 'aboné 100 a la meta viaje 2026', { nombre_meta: 'Viaje 2026', monto: 100 });
    expect(pg.fila('metas_ahorro', 'm-26').monto_actual).toBe(200);
  });
});

// ─── Sexta vuelta: lo que encontró la revisión de e7daf99 (y por qué se sacó la extensión) ──────

describe('revisión de e7daf99 · el nombre no se extiende por el mensaje ni se acepta a medias', () => {
  it('"salda todo con Juan. Carlos me debe aún" (Juan, Juan Carlos; modelo "Juan") no salda a Juan Carlos', async () => {
    montar({ deudas: [deuda('d-j', 'Juan', 100, '2026-09-20'), deuda('d-jc', 'Juan Carlos', 50, '2026-09-01')], deuda_abonos: [] });
    await decir('saldar_todo_contraparte', 'salda todo con Juan. Carlos me debe aún', { contraparte: 'Juan' });
    expect(pg.fila('deudas', 'd-jc').estado).toBe('activa');
  });
  it('"le pagué 50 a Ana, Rosa me paga mañana" (Ana, Ana Rosa; modelo "Ana") no abona a Ana Rosa', async () => {
    montar({ deudas: [deuda('d-a', 'Ana', 100, '2026-09-20'), deuda('d-ar', 'Ana Rosa', 80, '2026-09-01')], deuda_abonos: [] });
    await decir('abonar_deuda', 'le pagué 50 a Ana, Rosa me paga mañana', { contraparte: 'Ana', monto: 50 });
    expect(pg.fila('deudas', 'd-ar').monto_pendiente).toBe(80);
  });
  it('"Rosa me yapeó 20 por el taxi" (Rosa, Pedro Taxi; modelo "Pedro Taxi") no abona a Pedro Taxi', async () => {
    montar({ deudas: [deuda('d-r', 'Rosa', 100, '2026-09-20'), deuda('d-pt', 'Pedro Taxi', 80, '2026-09-01')], deuda_abonos: [] });
    await decir('abonar_deuda', 'Rosa me yapeó 20 por el taxi', { contraparte: 'Pedro Taxi', monto: 20 });
    expect(pg.fila('deudas', 'd-pt').monto_pendiente).toBe(80);
  });
  it('"elimina la meta laptop, ya no la necesito para la universidad" (modelo "Fondo Universidad") no borra Fondo Universidad', async () => {
    montar({ metas_ahorro: [LAPTOP, meta('m-fu', 'Fondo Universidad', '2026-09-01')], meta_aportes: [] });
    await decir('eliminar_meta', 'elimina la meta laptop, ya no la necesito para la universidad', { nombre: 'Fondo Universidad' });
    expect(pg.fila('metas_ahorro', 'm-fu')).toBeDefined();
  });
  it('"le pagué a Carlos S/50" (modelo "Carlos") no termina en "no encontré" por el prefijo del monto', async () => {
    // `debo`: "le pagué" solo baja lo que YO debo (07-oct). Con la fixture por defecto (me_deben) el
    // abono ya no entra, y este test es sobre el nombre, no sobre el lado.
    montar({ deudas: [deuda('d-c', 'Carlos', 100, '2026-09-20', { tipo: 'debo' })], deuda_abonos: [] });
    await decir('abonar_deuda', 'le pagué a Carlos S/50', { contraparte: 'Carlos', monto: 50 });
    expect(pg.fila('deudas', 'd-c').monto_pendiente).toBe(50);
  });
});

// ─── Préstamos: la dirección la dice el verbo (07-oct-2026, lib/prestamos.js) ─────────────────────
// Por `dispatchIntent`, con los `datos` que el clasificador mandó en prod. Los harness contra prod
// están en qa-e2e/qa-prestamos-direccion.mjs; esto es lo mismo sin OpenAI.
describe('préstamos · la dirección la dice el verbo y el abono va a la deuda que existe', () => {
  const TIO_ME_DEBE = () => deuda('d-tio', 'Tío', 300, '2026-09-10');

  it('"Y preste 118 soles" (el clasificador dijo `debo`) no anota y pregunta la dirección', async () => {
    montar({ deudas: [], deuda_abonos: [] });
    const resp = await decir('registrar_deuda', 'Y preste 118 soles', { tipo: 'debo', contraparte: 'desconocida', monto: 118 });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/¿Esos 118 los prestaste tú o te los prestaron/);
  });

  it('"Me preste 50 soles" que llegó como gasto no se registra: se pregunta', async () => {
    montar({ deudas: [], deuda_abonos: [], transacciones: [] });
    const resp = await decir('registrar_manual', 'Me preste 50 soles', { monto: 50, comercio: 'Prestamo', categoria: 'Finanzas' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/préstamo o un gasto/);
  });

  it('"No no, yo le preste 118 soles a mi madre" con `debo` del clasificador anota me_deben', async () => {
    montar({ deudas: [], deuda_abonos: [] });
    await decir('registrar_deuda', 'No no, yo le preste 118 soles a mi madre', { tipo: 'debo', contraparte: 'madre', monto: 118 });
    const nuevas = pg.tablas.deudas;
    expect(nuevas).toHaveLength(1);
    expect(nuevas[0]).toMatchObject({ tipo: 'me_deben', monto_original: 118, contraparte: 'madre' });
  });

  it('un préstamo que llegó como gasto no se anota ni como gasto ni como deuda: pregunta', async () => {
    montar({ deudas: [], deuda_abonos: [], transacciones: [] });
    const resp = await decir('registrar_manual', 'Presté 200 a Juan', { monto: 200, comercio: 'Juan' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/préstamo o un gasto/);
  });

  it('"Juan me pagó 50 de los 200 que me debía" (registrar_deuda) no abona otro monto ni crea deuda', async () => {
    montar({ deudas: [deuda('d-juan', 'Juan', 200, '2026-09-10')], deuda_abonos: [] });
    const resp = await decir('registrar_deuda', 'Juan me pagó 50 de los 200 que me debía', { tipo: 'me_deben', contraparte: 'Juan', monto: 200 });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/No cambié nada/);
  });

  it('con dos cifras desde un gasto no adivina cuál es la del préstamo', async () => {
    montar({ deudas: [], deuda_abonos: [], transacciones: [] });
    const resp = await decir('registrar_manual', 'almuerzo 15 y le presté 50 a Juan', { monto: 15, comercio: 'almuerzo' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toContain('No anoté nada');
  });

  it('"Me pagó mi tío 150 que me debía" en registrar_deuda ABONA a la deuda del tío', async () => {
    montar({ deudas: [TIO_ME_DEBE()], deuda_abonos: [] });
    await decir('registrar_deuda', 'Me pagó mi tío 150 que me debía', { tipo: 'me_deben', contraparte: 'tío', monto: 150 });
    expect(pg.tablas.deudas).toHaveLength(1);
    expect(pg.fila('deudas', 'd-tio').monto_pendiente).toBe(150);
    expect(pg.tablas.deuda_abonos).toEqual([expect.objectContaining({ deuda_id: 'd-tio', monto: 150 })]);
  });

  it('desde registrar_manual (sin persona del clasificador) también abona, al tío dicho', async () => {
    montar({ deudas: [TIO_ME_DEBE()], deuda_abonos: [], transacciones: [] });
    await decir('registrar_manual', 'Me pagó mi tío 150 que me debía', { monto: 150, es_ingreso: true });
    expect(pg.escrituras('transacciones')).toEqual([]);
    expect(pg.fila('deudas', 'd-tio').monto_pendiente).toBe(150);
  });

  it('"me pagó" va a lo que ME deben aunque lo que YO debo al tío sea más reciente', async () => {
    montar({ deudas: [TIO_ME_DEBE(), deuda('d-tio-debo', 'Tío', 80, '2026-10-01', { tipo: 'debo' })], deuda_abonos: [] });
    await decir('registrar_deuda', 'Me pagó mi tío 150 que me debía', { tipo: 'me_deben', contraparte: 'tío', monto: 150 });
    expect(pg.fila('deudas', 'd-tio').monto_pendiente).toBe(150);
    expect(pg.fila('deudas', 'd-tio-debo').monto_pendiente).toBe(80);
    expect(pg.tablas.deudas).toHaveLength(2);
  });

  it('"le pagué" va a lo que YO debo aunque lo que me deben sea más reciente', async () => {
    montar({ deudas: [deuda('d-ana-debo', 'Ana', 100, '2026-09-10', { tipo: 'debo' }), deuda('d-ana', 'Ana', 40, '2026-10-01')], deuda_abonos: [] });
    await decir('abonar_deuda', 'le pagué 30 a Ana', { contraparte: 'Ana', monto: 30 });
    expect(pg.fila('deudas', 'd-ana-debo').monto_pendiente).toBe(70);
    expect(pg.fila('deudas', 'd-ana').monto_pendiente).toBe(40);
  });

  it('sin deuda con el tío no crea ninguna: pregunta qué era', async () => {
    montar({ deudas: [], deuda_abonos: [] });
    const resp = await decir('registrar_deuda', 'Me pagó mi tío 150 que me debía', { tipo: 'me_deben', contraparte: 'tío', monto: 150 });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/No tengo anotado que \*tío\* te deba plata/);
    expect(resp).toContain('¿Lo anoto como un ingreso?');
  });

  it('con solo una deuda que YO le debo al tío, "me pagó" tampoco la toca', async () => {
    montar({ deudas: [deuda('d-tio-debo', 'Tío', 80, '2026-10-01', { tipo: 'debo' })], deuda_abonos: [] });
    const resp = await decir('registrar_deuda', 'Me pagó mi tío 150 que me debía', { tipo: 'me_deben', contraparte: 'tío', monto: 150 });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/No tengo anotado que \*tío\* te deba plata/);
  });

  // Mutación M-A de la revisión: un abono cuya referencia es "le presté" tiene que abonar, no crear.
  it('"Juan ya me devolvió lo que le presté 100 soles" en registrar_deuda abona a lo que Juan me debe', async () => {
    montar({ deudas: [deuda('d-juan', 'Juan', 100, '2026-09-10')], deuda_abonos: [] });
    const resp = await decir('registrar_deuda', 'Juan ya me devolvió lo que le presté 100 soles', { tipo: 'me_deben', contraparte: 'Juan', monto: 100 });
    expect(pg.tablas.deudas).toHaveLength(1);
    expect(pg.fila('deudas', 'd-juan')).toMatchObject({ monto_pendiente: 0, estado: 'pagada' });
    expect(resp).toContain('quedó saldada');
  });

  // Mutación M-J de la revisión: el muro juzga el intent ENRUTADO. Un préstamo que el clasificador
  // mandó como gasto (libre) es una deuda (la cobra el muro).
  it('en el muro, un abono que llegó como gasto lo frena el muro y no se escribe', async () => {
    montar({ deudas: [TIO_ME_DEBE()], deuda_abonos: [], transacciones: [] });
    const enMuro = { id: 'u-1', nombre: 'Rayza', plan: 'free', trial_estado: 'vencido', trial_vence: '2026-01-01' };
    const d = await dispatchIntent({ intencion: 'registrar_manual', msg: 'Me pagó mi tío 150 que me debía', datos: { monto: 150 }, usuario: enMuro, from: '51999', ctx: ctx() });
    expect(d.muro).toBe(true);
    expect(pg.escrituras()).toEqual([]);
  });

  it('"Juan me pagó la mitad" saca la mitad de lo que Juan me debe, no de lo que le debo', async () => {
    montar({ deudas: [deuda('d-juan', 'Juan', 100, '2026-09-10'), deuda('d-juan-debo', 'Juan', 40, '2026-10-01', { tipo: 'debo' })], deuda_abonos: [] });
    await decir('abonar_deuda', 'Juan me pagó la mitad', { contraparte: 'Juan' });
    expect(pg.fila('deudas', 'd-juan').monto_pendiente).toBe(50);
    expect(pg.fila('deudas', 'd-juan-debo').monto_pendiente).toBe(40);
  });
});

// ─── corregir_categoria · el monto elige la fila y una pregunta no escribe (08-oct-2026) ─────────
//
// Producción, usuario 90ba3e37 (25 y 27-sep): "si pero 11.40 a Salud" movió BOTICAS Y SALUD (S/ 15),
// y dos PREGUNTAS movieron un gasto, guardaron la regla y la retroaplicaron a los nueve de IKF.
// `datos` es lo que el clasificador manda con el historial encima (medido en el harness de prod
// `qa-e2e/qa-corregir-categoria-fila.mjs`): el comercio del turno anterior y "Salud".

describe('corregir_categoria · el monto dicho elige la fila; una pregunta no escribe', () => {
  const IKF = 'IKF 38 SANTA ANITA 1';
  const sembrar = () => montar({ transacciones: [
    tx('t-ikf', IKF, '2026-10-02T12:00:00', { monto: 11.4, monto_pen: 11.4, categoria: 'Alimentación', subcategoria: 'Snacks' }),
    tx('t-bot', 'BOTICAS Y SALUD', '2026-09-20T12:00:00', { monto: 15, monto_pen: 15, categoria: 'Alimentación', subcategoria: 'Snacks' }),
    tx('t-centinela', IKF, '2026-09-15T12:00:00', { monto: 23, monto_pen: 23, categoria: 'Alimentación', subcategoria: 'Snacks' }),
  ] });
  const sinRegla = () => {
    expect(ctxUsado.guardarReglaComercio, 'guardó una regla').not.toHaveBeenCalled();
    expect(ctxUsado.retroaplicarRegla, 'retroaplicó').not.toHaveBeenCalled();
  };
  let ctxUsado;
  const decirCon = async (msg, datos) => {
    ctxUsado = ctx();
    const d = await dispatchIntent({ intencion: 'corregir_categoria', msg, datos, usuario: USUARIO, from: '51999', ctx: ctxUsado });
    return String(d.respuesta);
  };

  it('"si pero 11.40 a Salud" mueve SOLO el de 11.40, aunque el modelo traiga BOTICAS', async () => {
    sembrar();
    const resp = await decirCon('si pero 11.40 a Salud', { comercio: 'BOTICAS Y SALUD', categoria_nueva: 'Salud' });
    expect(pg.fila('transacciones', 't-ikf').categoria).toBe('Salud');
    expect(pg.fila('transacciones', 't-bot').categoria, 'movió BOTICAS').toBe('Alimentación');
    expect(pg.fila('transacciones', 't-centinela').categoria, 'movió otro de IKF').toBe('Alimentación');
    sinRegla();
    expect(resp).toMatch(/IKF 38 SANTA ANITA 1/);
    expect(resp).not.toMatch(/BOTICAS/);
  });

  it('con el monto en `datos` y no en un formato fuerte ("el de 23"), igual elige por monto', async () => {
    sembrar();
    await decirCon('el ikf de 23 era salud', { comercio: 'ikf', monto: 23, categoria_nueva: 'Salud' });
    expect(pg.fila('transacciones', 't-centinela').categoria).toBe('Salud');
    expect(pg.fila('transacciones', 't-ikf').categoria).toBe('Alimentación');
    sinRegla();
  });

  it('dos gastos del mismo monto preguntan cuál, sin escribir', async () => {
    montar({ transacciones: [
      tx('t-a', 'Tambo', '2026-10-02T12:00:00', { monto: 11.4, monto_pen: 11.4 }),
      tx('t-b', 'Oxxo', '2026-10-01T12:00:00', { monto: 11.4, monto_pen: 11.4 }),
    ] });
    const resp = await decirCon('el de 11.40 era salud', { categoria_nueva: 'Salud' });
    expect(pg.escrituras('transacciones')).toEqual([]);
    expect(resp).toMatch(/2 gastos de S\/ 11\.40/);
    expect(resp).toMatch(/Tambo/);
    expect(resp).toMatch(/Oxxo/);
    sinRegla();
  });

  it('un monto que no tiene ningún gasto no escribe sobre el último', async () => {
    sembrar();
    const resp = await decirCon('el de 99.99 era salud', { categoria_nueva: 'Salud' });
    expect(pg.escrituras('transacciones')).toEqual([]);
    expect(resp).toMatch(/No encontré ningún gasto de S\/ 99\.99/);
  });

  it('"y lo de IKF 38 SANTA ANITA 1 ?" no escribe nada y dice dónde están', async () => {
    sembrar();
    const resp = await decirCon('y lo de IKF 38 SANTA ANITA 1 ?', { comercio: IKF, categoria_nueva: 'Salud' });
    expect(pg.escrituras('transacciones')).toEqual([]);
    sinRegla();
    expect(resp).toMatch(/No moví nada/);
    expect(resp).toMatch(/11\.40/);
    expect(resp).toMatch(/Alimentación > Snacks/);
  });

  it('"a que te refieres con los 15 soles en boticas y salud?" no mueve el último (IKF)', async () => {
    sembrar();
    const resp = await decirCon('a que te refieres con los 15 soles en boticas y salud?', { categoria_nueva: 'Salud' });
    expect(pg.escrituras('transacciones')).toEqual([]);
    sinRegla();
    expect(resp).toMatch(/BOTICAS Y SALUD/);
    expect(resp).not.toMatch(/IKF/);
  });

  it('un "No" no re-mueve nada ni guarda la regla (13-ago)', async () => {
    montar({ transacciones: [tx('t-taxi', 'taxi', '2026-10-02T12:00:00', { categoria: 'Salud' })] });
    const resp = await decirCon('No', { comercio: 'taxi', categoria_nueva: 'Salud' });
    expect(pg.escrituras('transacciones')).toEqual([]);
    sinRegla();
    expect(resp).toMatch(/No moví nada/);
  });

  it('dos montos van a corregir_multiple: cada uno mueve su fila', async () => {
    montar({ transacciones: [
      tx('t-c1', 'Cabify', '2026-10-02T12:00:00', { monto: 8.37, monto_pen: 8.37 }),
      tx('t-c2', 'Cabify', '2026-10-01T12:00:00', { monto: 99.91, monto_pen: 99.91 }),
    ] });
    correccionesMultiples = vi.fn(async () => [
      { comercio: 'cabify', monto: 8.37, categoria_nueva: 'Salud' },
      { comercio: 'cabify', monto: 99.91, categoria_nueva: 'Educación' },
    ]);
    try {
      await decirCon('el cabify de 8.37 era salud y el cabify de 99.91 era educación', { comercio: 'cabify', monto: 8.37, categoria_nueva: 'Salud' });
    } finally { correccionesMultiples = vi.fn(async () => []); }
    expect(pg.fila('transacciones', 't-c1').categoria).toBe('Salud');
    expect(pg.fila('transacciones', 't-c2').categoria).toBe('Educación');
    sinRegla();
  });

  // ── La revisión adversarial del 08-oct sobre la primera versión ──
  it('la subcategoría con el nombre del comercio no hace caer al último ("el taxi era transporte", sub Taxi)', async () => {
    montar({ transacciones: [
      tx('t-ultimo', 'IKF', '2026-10-02T12:00:00'),
      tx('t-taxi', 'taxi', '2026-09-30T12:00:00'),
    ] });
    await decirCon('el taxi era transporte', { comercio: 'taxi', categoria_nueva: 'Transporte', subcategoria_nueva: 'taxi' });
    expect(pg.fila('transacciones', 't-taxi').categoria).toBe('Transporte');
    expect(pg.fila('transacciones', 't-ultimo').categoria, 'movió el último').toBe('Otros');
  });

  it('mismo comercio NOMBRADO y mismo monto: el más reciente, sin bucle de preguntas', async () => {
    montar({ transacciones: [
      tx('t-u2', 'Uber', '2026-10-02T12:00:00'),
      tx('t-u1', 'Uber', '2026-09-30T12:00:00'),
    ] });
    await decirCon('el uber de 20 era transporte', { comercio: 'uber', monto: 20, categoria_nueva: 'Transporte' });
    expect(pg.fila('transacciones', 't-u2').categoria).toBe('Transporte');
    expect(pg.fila('transacciones', 't-u1').categoria).toBe('Otros');
    sinRegla();
  });

  it('un gasto en dólares se encuentra por los soles que muestra la app', async () => {
    montar({ transacciones: [tx('t-nf', 'Netflix', '2026-10-02T12:00:00', { monto: 11.99, monto_pen: 44.9, moneda: 'USD' })] });
    await decirCon('el netflix de 44.90 era suscripciones', { comercio: 'netflix', categoria_nueva: 'Suscripciones' });
    expect(pg.fila('transacciones', 't-nf').categoria).toBe('Suscripciones');
  });

  it('el monto no elige un ingreso ("el de 1500 era salud" no mueve el sueldo)', async () => {
    montar({ transacciones: [tx('t-sueldo', 'Sueldo', '2026-10-02T12:00:00', { monto: 1500, monto_pen: 1500, tipo: 'ingreso' })] });
    await decirCon('el de 1500 soles era salud', { categoria_nueva: 'Salud' });
    expect(pg.escrituras('transacciones')).toEqual([]);
  });

  it('en el muro, la pregunta no lista los gastos (leer lo cobra el muro)', async () => {
    sembrar();
    ctxUsado = ctx();
    const enMuro = { ...USUARIO, plan: 'free', trial_estado: 'vencido' };
    const d = await dispatchIntent({ intencion: 'corregir_categoria', msg: 'y lo de IKF 38 SANTA ANITA 1 ?', datos: { comercio: IKF, categoria_nueva: 'Salud' }, usuario: enMuro, from: '51999', ctx: ctxUsado });
    expect(pg.escrituras('transacciones')).toEqual([]);
    expect(String(d.respuesta)).toMatch(/No moví nada/);
    expect(String(d.respuesta)).not.toMatch(/11\.40/);
  });

  it.each(['ya pe', 'nooo', '👍', 'y el ikf', 'xq lo moviste a salud', 'y lo de pollos a la brasa'])('%j no escribe', async (msg) => {
    montar({ transacciones: [
      tx('t-ultimo', IKF, '2026-10-02T12:00:00'),
      tx('t-pollo', 'Pollos a la Brasa', '2026-09-30T12:00:00'),
    ] });
    await decirCon(msg, { comercio: /pollo/.test(msg) ? 'pollos a la brasa' : (/ikf/.test(msg) ? 'ikf' : 'IKF'), categoria_nueva: 'Salud' });
    expect(pg.escrituras('transacciones')).toEqual([]);
    sinRegla();
  });

  // ── La segunda revisión del 08-oct ──
  it('"eso va en farmacia" con Farmacia Universal del historial no lo nombra (cae al último)', async () => {
    montar({ transacciones: [
      tx('t-ultimo', 'IKF', '2026-10-02T12:00:00'),
      tx('t-fu', 'Farmacia Universal', '2026-09-30T12:00:00'),
    ] });
    await decirCon('eso va en farmacia', { comercio: 'Farmacia Universal', categoria_nueva: 'Salud', subcategoria_nueva: 'Farmacia' });
    expect(pg.fila('transacciones', 't-fu').categoria, 'movió Farmacia Universal').toBe('Otros');
    expect(pg.fila('transacciones', 't-ultimo').categoria).toBe('Salud');
  });

  it('"el uber de 20" con Uber 20.00 y 20.40 pregunta (centavos distintos); "20.00" elige el exacto', async () => {
    montar({ transacciones: [
      tx('t-2040', 'Uber', '2026-09-30T12:00:00', { monto: 20.4, monto_pen: 20.4 }),
      tx('t-2000', 'Uber', '2026-09-20T12:00:00'),
    ] });
    const resp = await decirCon('el uber de 20 era transporte', { comercio: 'uber', monto: 20, categoria_nueva: 'Transporte' });
    expect(pg.escrituras('transacciones')).toEqual([]);
    expect(resp).toMatch(/20\.40/);
    await decirCon('el uber de 20.00 era transporte', { comercio: 'uber', categoria_nueva: 'Transporte' });
    expect(pg.fila('transacciones', 't-2000').categoria).toBe('Transporte');
    expect(pg.fila('transacciones', 't-2040').categoria).toBe('Otros');
  });

  it('una fecha numérica ("del 15.09") no mueve el más reciente con regla: contesta dónde están', async () => {
    sembrar();
    const resp = await decirCon('el ikf del 15.09 era salud', { comercio: 'ikf', categoria_nueva: 'Salud' });
    expect(pg.escrituras('transacciones')).toEqual([]);
    sinRegla();
    expect(resp).toMatch(/No moví nada/);
    expect(resp).toMatch(/23\.00/);
  });

  // ── La tercera revisión del 08-oct ──
  it('"de hoy en adelante lo de rappi va en delivery" no se pierde por la palabra "hoy"', async () => {
    montar({ transacciones: [tx('t-r', 'Rappi', '2026-10-02T12:00:00')] });
    await decirCon('de hoy en adelante lo de rappi va en delivery', { comercio: 'rappi', categoria_nueva: 'Delivery' });
    expect(pg.fila('transacciones', 't-r').categoria).toBe('Delivery');
    expect(ctxUsado.guardarReglaComercio).toHaveBeenCalled();
  });

  it('"no el de 11.40 no, el de 15 a salud" no elige el monto rechazado', async () => {
    sembrar();
    const resp = await decirCon('no el de 11.40 no, el de 15 a salud', { comercio: 'BOTICAS Y SALUD', monto: 15, categoria_nueva: 'Salud' });
    expect(pg.escrituras('transacciones')).toEqual([]);
    expect(resp).toMatch(/no moví nada/);
  });

  it('"salud" como respuesta suelta con BOTICAS Y SALUD del historial mueve el último, no BOTICAS', async () => {
    sembrar();
    await decirCon('salud', { comercio: 'BOTICAS Y SALUD', categoria_nueva: 'Salud' });
    expect(pg.fila('transacciones', 't-bot').categoria, 'movió BOTICAS').toBe('Alimentación');
    expect(pg.fila('transacciones', 't-ikf').categoria).toBe('Salud');
  });

  it('"lo pasaste a salud" (lo que hizo Neto) no escribe', async () => {
    sembrar();
    await decirCon('lo pasaste a salud', { categoria_nueva: 'Salud' });
    expect(pg.escrituras('transacciones')).toEqual([]);
    sinRegla();
  });

  it('en el muro, el empate por monto tampoco lista los gastos', async () => {
    montar({ transacciones: [
      tx('t-a', 'Tambo', '2026-10-02T12:00:00', { monto: 11.4, monto_pen: 11.4 }),
      tx('t-b', 'Oxxo', '2026-10-01T12:00:00', { monto: 11.4, monto_pen: 11.4 }),
    ] });
    ctxUsado = ctx();
    const d = await dispatchIntent({ intencion: 'corregir_categoria', msg: 'el de 11.40 era salud', datos: { categoria_nueva: 'Salud' },
      usuario: { ...USUARIO, plan: 'free', trial_estado: 'vencido' }, from: '51999', ctx: ctxUsado });
    expect(pg.escrituras('transacciones')).toEqual([]);
    expect(String(d.respuesta)).not.toMatch(/Tambo|Oxxo/);
  });

  it('un gasto en soles cercano no tapa al gasto en dólares del comercio dicho', async () => {
    montar({ transacciones: [
      tx('t-tottus', 'Tottus', '2026-10-02T12:00:00', { monto: 45, monto_pen: 45 }),
      tx('t-nf', 'Netflix', '2026-10-01T12:00:00', { monto: 11.99, monto_pen: 44.9, moneda: 'USD' }),
    ] });
    await decirCon('el netflix de 44.90 era suscripciones', { comercio: 'netflix', categoria_nueva: 'Suscripciones' });
    expect(pg.fila('transacciones', 't-nf').categoria).toBe('Suscripciones');
    expect(pg.fila('transacciones', 't-tottus').categoria).toBe('Otros');
  });

  it('control: "pasalo a salud?" es un pedido y mueve el último', async () => {
    sembrar();
    await decirCon('pasalo a salud?', { categoria_nueva: 'Salud' });
    expect(pg.fila('transacciones', 't-ikf').categoria).toBe('Salud');
  });

  it('control: sin monto ni pregunta, "eso va en medicamentos" sigue moviendo el último', async () => {
    sembrar();
    await decirCon('eso no va alimentacion snacks, eso va en medicamentos', { comercio: 'BOTICAS Y SALUD', categoria_nueva: 'Salud' });
    // BOTICAS salía "dicho" por la palabra Salud del destino; ahora no, y cae al último: IKF 11.40.
    expect(pg.fila('transacciones', 't-bot').categoria).toBe('Alimentación');
    expect(pg.fila('transacciones', 't-ikf').categoria).toBe('Salud');
  });
});

// ─── 15-dic-2026: el nombre que el clasificador copia de la creación de la meta ──────────────────
// Justo después de crear la meta por chat, la respuesta de creación ("🎯 *Viaje a Cusco*") está entre
// los turnos que ve el clasificador, y gpt-4o-mini devuelve `nombre_meta: "viaje_a_cusco"` (5 de 5)
// aunque la persona escribió solo "viaje". La guarda de datos dichos lo marcaba recortado y preguntaba
// "¿Hablas de *viaje a cusco*?": el flujo del video 06 no abonaba nunca. Para `abonar_meta` lo dicho
// pasa al resolutor de metas, que abona si una sola meta calza y pregunta si calzan varias.
describe('abonar_meta · el nombre copiado de la creación de la meta no frena el abono', () => {
  const CUSCO = meta('m-cusco', 'Viaje a Cusco', '2026-12-15');
  const PIURA = meta('m-piura', 'Viaje a Piura', '2026-12-10');
  const VIDEO = () => ({ metas_ahorro: [CUSCO, LAPTOP], meta_aportes: [] });

  it('"aboné 200 a mi meta del viaje" con el modelo diciendo "viaje_a_cusco" abona a Viaje a Cusco', async () => {
    montar(VIDEO());
    const resp = await decir('abonar_meta', 'aboné 200 a mi meta del viaje', { monto: 200, nombre_meta: 'viaje_a_cusco' });
    expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(300);
    expect(pg.fila('metas_ahorro', 'm-laptop').monto_actual).toBe(100);
    expect(resp).toMatch(/Abono registrado/);
  });

  it('"ahorré 200 para el viaje" clasificado como abonar_meta "viaje_a_cusco" abona a Viaje a Cusco', async () => {
    montar(VIDEO());
    await decir('abonar_meta', 'ahorré 200 para el viaje', { monto: 200, nombre_meta: 'viaje_a_cusco' });
    expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(300);
  });

  it('con Viaje a Cusco y Viaje a Piura, "aboné 200 a mi meta del viaje" pregunta y no escribe', async () => {
    montar({ metas_ahorro: [CUSCO, PIURA, LAPTOP], meta_aportes: [] });
    const resp = await decir('abonar_meta', 'aboné 200 a mi meta del viaje', { monto: 200, nombre_meta: 'viaje_a_cusco' });
    expect(pg.escrituras(), 'abonó sin saber a cuál').toEqual([]);
    expect(resp).toMatch(/Viaje a Cusco/);
    expect(resp).toMatch(/Viaje a Piura/);
  });

  it('sin palabra de ahorro ni de meta ("gasté 50 en el viaje") sigue preguntando', async () => {
    montar(VIDEO());
    const resp = await decir('abonar_meta', 'gasté 50 en el viaje', { monto: 50, nombre_meta: 'viaje_a_cusco' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/Hablas de \*viaje a cusco\*/);
  });

  // Revisión adversarial del 15-dic: la primera versión pasaba al resolutor lo que quedaba del nombre del
  // modelo con cualquier palabra de ahorro en el mensaje, y estas frases escribían (antes preguntaban).
  const NO_ESCRIBEN = [
    ['aboné 200 a la laptop, el viaje lo dejo para después', { monto: 200, nombre_meta: 'viaje_a_cusco' }],
    ['ya no ahorro para el viaje, aboné 300 a la laptop', { monto: 300, nombre_meta: 'viaje_a_cusco' }],
    ['aboné 200 a la laptop, no al viaje', { monto: 200, nombre_meta: 'viaje_a_cusco', nombre: 'laptop' }],
    ['para la laptop aboné 150, y para el viaje nada este mes', { monto: 150, nombre_meta: 'Viaje a Cusco' }],
    ['aboné 80 a la laptop, el viaje de regreso me salió caro', { monto: 80, nombre_meta: 'viaje_a_cusco' }],
    ['pasé 100 de la meta del viaje a la laptop', { monto: 100, nombre_meta: 'viaje_a_cusco' }],
    ['saque 100 del cajero para el viaje', { monto: 100, nombre_meta: 'viaje_a_cusco' }],
    ['retire 500 del banco para el viaje', { monto: 500, nombre_meta: 'viaje_a_cusco' }],
    ['le aporté 50 a Juan para el viaje', { monto: 50, nombre_meta: 'viaje_a_cusco' }],
    ['pagué el abono de 300 del viaje a la agencia', { monto: 300, nombre_meta: 'viaje_a_cusco' }],
    ['junté 200 con mis amigos para la chela del viaje', { monto: 200, nombre_meta: 'viaje_a_cusco' }],
    ['ahorré 200 para la laptop', { monto: 200, nombre_meta: 'viaje_a_cusco' }],
  ];
  for (const [msg, datos] of NO_ESCRIBEN) {
    it(`"${msg}" con el modelo diciendo "${datos.nombre_meta}" no escribe`, async () => {
      montar(VIDEO());
      await decir('abonar_meta', msg, datos);
      expect(pg.escrituras()).toEqual([]);
    });
  }

  it('"saqué 100 de la meta del viaje" con el modelo diciendo "viaje_a_cusco" RETIRA de Viaje a Cusco, como su aporte', async () => {
    // Hasta el 15-dic sumaba (la regex de retiro no veía la "é"); la fila 560 lo dejó preguntando, y la
    // segunda revisión del arreglo de retiros pidió que el retiro resuelva el nombre igual que el aporte.
    montar(VIDEO());
    await decir('abonar_meta', 'saqué 100 de la meta del viaje', { monto: 100, nombre_meta: 'viaje_a_cusco' });
    expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(0);
    expect(pg.fila('metas_ahorro', 'm-laptop').monto_actual).toBe(100);
  });

  it('lo que queda es solo una palabra del dominio: "aboné 50 a la meta" no abona a la única meta', async () => {
    montar({ metas_ahorro: [LAPTOP], meta_aportes: [] });
    await decir('abonar_meta', 'aboné 50 a la meta', { monto: 50, nombre_meta: 'meta_bicicleta' });
    await decir('abonar_meta', 'ahorré 100, ponlo en el ahorro', { monto: 100, nombre_meta: 'ahorro_casa' });
    expect(pg.escrituras()).toEqual([]);
  });

  it('una cifra sola no nombra la meta: "aboné 200 a la meta 2027" no abona a Auto 2027', async () => {
    montar({ metas_ahorro: [meta('m-auto', 'Auto 2027', '2026-12-01')], meta_aportes: [] });
    await decir('abonar_meta', 'aboné 200 a la meta 2027', { monto: 200, nombre_meta: 'viaje 2027' });
    expect(pg.escrituras()).toEqual([]);
  });

  it('una palabra compartida fuera de las formas cerradas no salta a otra meta: "aboné 200 al fondo" no abona', async () => {
    montar({ metas_ahorro: [meta('m-fu', 'Fondo universidad', '2026-12-01'), LAPTOP], meta_aportes: [] });
    await decir('abonar_meta', 'aboné 200 al fondo', { monto: 200, nombre_meta: 'fondo_de_emergencia' });
    expect(pg.escrituras()).toEqual([]);
  });

  it('límite declarado: "separé 200 para el fondo" abona a la única meta con "fondo", como por registrar_manual', async () => {
    // Es la forma cerrada de lib/abono-meta.js: la misma frase clasificada como `registrar_manual` ya abona
    // a Fondo universidad desde 60a0e44. Preguntar solo porque el modelo copió otro nombre sería incoherente.
    montar({ metas_ahorro: [meta('m-fu', 'Fondo universidad', '2026-12-01'), LAPTOP], meta_aportes: [] });
    await decir('abonar_meta', 'separé 200 para el fondo', { monto: 200, nombre_meta: 'fondo_de_emergencia' });
    expect(pg.fila('metas_ahorro', 'm-fu').monto_actual).toBe(300);
    expect(pg.fila('metas_ahorro', 'm-laptop').monto_actual).toBe(100);
  });

  // Segunda revisión adversarial del 15-dic: un segundo "meta" elegía la meta y pisaba un `nombre` dicho entero.
  const DOS_META = [
    ['aboné 200 a mi meta: el viaje, no la meta laptop', { monto: 200, nombre: 'viaje', nombre_meta: 'laptop_nueva' }],
    ['Aboné 200 a mi meta. La del viaje, no la meta laptop', { monto: 200, nombre: 'viaje', nombre_meta: 'laptop_nueva' }],
    ['aboné 200 a mi meta, la del viaje, no a la meta laptop', { monto: 200, nombre_meta: 'viaje', nombre: 'laptop_nueva' }],
    ['aboné 200 a mi meta del viaje', { monto: 200, nombre_meta: 'viaje_a_cusco', nombre: 'laptop' }],
  ];
  for (const [msg, datos] of DOS_META) {
    it(`"${msg}" con ${JSON.stringify(datos)} no abona a Laptop nueva`, async () => {
      montar({ metas_ahorro: [CUSCO, meta('m-ln', 'Laptop nueva', '2026-12-01')], meta_aportes: [] });
      await decir('abonar_meta', msg, datos);
      expect(pg.fila('metas_ahorro', 'm-ln').monto_actual).toBe(100);
    });
  }

  // ...y en este camino el monto del clasificador no se usa: sale de la cifra escrita, o se pregunta.
  const MONTOS = [
    ['aboné 2k a mi meta del viaje', 2, 2100], ['aboné 1,500 a mi meta del viaje', 1.5, 1600],
    ['ahorré 2k para el viaje', 2, 2100],
    ['aboné 100+50 a mi meta del viaje', 100, 100], ['ahorré 100+50 para el viaje', 100, 100],
    ['aboné 10% a mi meta del viaje', 10, 100], ['aboné 200 € a mi meta del viaje', 200, 100],
    ['aboné 200, 300 a mi meta del viaje', 200, 100],
  ];
  for (const [msg, delModelo, queda] of MONTOS) {
    it(`"${msg}" con monto ${delModelo} del modelo deja Viaje a Cusco en ${queda}`, async () => {
      montar(VIDEO());
      await decir('abonar_meta', msg, { monto: delModelo, nombre_meta: 'viaje_a_cusco' });
      expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(queda);
    });
  }

  // Defecto abierto el 15-dic (DEFECTOS.md): con el nombre completo el monto era el del clasificador, y
  // la guarda de datos dichos deja pasar cualquier lectura cuyos dígitos estén en el texto.
  const MONTOS_NOMBRE_COMPLETO = [
    ['aboné 2 mil a la meta viaje a cusco', 2, 2100], ['aboné 1.500 a la meta viaje a cusco', 1.5, 1600],
    ['aboné 2k a mi meta de viaje a cusco', 2, 2100], ['ahorré 2 mil para el viaje a cusco', 2, 2100],
    ['aboné 100+50 a la meta viaje a cusco', 100, 100], ['ahorré 100+50 para el viaje a cusco', 100, 100],
    ['aboné 200 a la meta viaje a cusco', 200, 300],
  ];
  for (const [msg, delModelo, queda] of MONTOS_NOMBRE_COMPLETO) {
    it(`con el nombre completo, "${msg}" y monto ${delModelo} del modelo deja Viaje a Cusco en ${queda}`, async () => {
      montar(VIDEO());
      await decir('abonar_meta', msg, { monto: delModelo, nombre_meta: 'Viaje a Cusco' });
      expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(queda);
      expect(pg.fila('metas_ahorro', 'm-laptop').monto_actual).toBe(100);
    });
  }

  it('con el nombre completo y una cifra que no se lee sin adivinar, pregunta cuánto', async () => {
    montar(VIDEO());
    const resp = await decir('abonar_meta', 'aboné 100+50 a la meta viaje a cusco', { monto: 100, nombre_meta: 'Viaje a Cusco' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/cuánto quieres abonar/);
  });
});

// Defecto abierto el 15-dic (DEFECTOS.md): `esRetiro` usaba `\b`, que en JS es ASCII aunque lleve la
// bandera `u`: después de "é" no hay límite de palabra, así que "saqué 50 de la meta" SUMABA 50. Y el
// clasificador manda el retiro en NEGATIVO (`monto: -300`, logs de producción), que la guarda borraba: el
// retiro por chat contestaba "Dime cuánto quieres abonar". Hoy el retiro es una forma cerrada
// (`direccionDelAbono`, lib/abono-meta.js) con el monto de la cifra escrita; fuera de ella, pregunta.
describe('abonar_meta · un retiro con tilde resta, no suma', () => {
  const CUSCO = meta('m-cusco', 'Viaje a Cusco', '2026-12-15');
  const DOS = () => ({ metas_ahorro: [CUSCO, LAPTOP], meta_aportes: [] });
  const RETIROS = ['saqué', 'Saqué', 'SAQUÉ', 'retiré', 'quité', 'usé', 'tomé', 'saque', 'retire', 'Saqué,', 'saqué:', 'ya saqué'];
  for (const verbo of RETIROS) {
    for (const delModelo of [50, -50]) {
      it(`"${verbo} 50 de la meta viaje a cusco" con monto ${delModelo} del modelo deja la meta en 50`, async () => {
        montar(DOS());
        const resp = await decir('abonar_meta', `${verbo} 50 de la meta viaje a cusco`, { monto: delModelo, nombre_meta: 'Viaje a Cusco' });
        expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(50);
        expect(pg.fila('metas_ahorro', 'm-laptop').monto_actual).toBe(100);
        expect(resp).toMatch(/Retiro registrado/);
      });
    }
  }

  it('el monto del retiro sale de la cifra escrita: "saqué 2 mil de mi meta del viaje a cusco" con 2 del modelo resta 2000', async () => {
    montar({ metas_ahorro: [meta('m-cusco', 'Viaje a Cusco', '2026-12-15', { monto_actual: 5000, monto_objetivo: 9000 }), LAPTOP], meta_aportes: [] });
    await decir('abonar_meta', 'saqué 2 mil de mi meta del viaje a cusco', { monto: -2, nombre_meta: 'Viaje a Cusco' });
    expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(3000);
  });

  // Segunda revisión adversarial del 15-dic, medido con el clasificador real: estas llegan como
  // `abonar_meta` con monto POSITIVO, y con la lista vieja de cinco verbos SUMABAN 300.
  const CON_500 = () => ({ metas_ahorro: [meta('m-cusco', 'Viaje a Cusco', '2026-12-15', { monto_actual: 500 }), LAPTOP], meta_aportes: [] });
  const OTROS_VERBOS = [
    'retira 300 de mi meta viaje a cusco', 'saca 300 de la meta viaje a cusco', 'quiero sacar 300 de la meta viaje a cusco',
    'retirar 300 de la meta viaje a cusco', 'he sacado 300 de la meta viaje a cusco', 'agarré 300 de la meta viaje a cusco',
    'descuenta 300 de mi meta viaje a cusco', 'réstale 300 de la meta viaje a cusco',
  ];
  for (const msg of OTROS_VERBOS) {
    it(`"${msg}" con +300 del modelo resta 300`, async () => {
      montar(CON_500());
      const resp = await decir('abonar_meta', msg, { monto: 300, nombre_meta: 'viaje_a_cusco' });
      expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(200);
      expect(resp).toMatch(/Retiro registrado/);
    });
  }

  it('"saqué 2 mil de mi meta del viaje a cusco" con +2 del modelo resta 2000, no 2', async () => {
    montar({ metas_ahorro: [meta('m-cusco', 'Viaje a Cusco', '2026-12-15', { monto_actual: 5000, monto_objetivo: 9000 }), LAPTOP], meta_aportes: [] });
    await decir('abonar_meta', 'saqué 2 mil de mi meta del viaje a cusco', { monto: 2, nombre_meta: 'Viaje a Cusco' });
    expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(3000);
  });

  it('un retiro con el nombre corto resuelve como el aporte: "Saque 300 de la meta viaje" con "viaje_a_cusco"', async () => {
    montar(CON_500());
    await decir('abonar_meta', 'Saque 300 de la meta viaje', { monto: -300, nombre_meta: 'viaje_a_cusco' });
    expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(200);
  });

  it('un nombre entero del modelo que no está en el escrito pregunta: "saqué 300 de la meta viaje para la laptop" con "laptop"', async () => {
    montar(CON_500());
    await decir('abonar_meta', 'saqué 300 de la meta viaje para la laptop', { monto: -300, nombre_meta: 'laptop' });
    expect(pg.escrituras()).toEqual([]);
  });

  // Tercera revisión adversarial del 15-dic: el nombre escrito es todo lo que sigue a "meta", así que el del
  // modelo siempre "cabía" en él, y un traspaso restaba de la meta DESTINO. Ninguno de estos escribe.
  const CINCO_Y_CINCO = () => ({ metas_ahorro: [meta('m-cusco', 'Viaje a Cusco', '2026-12-15', { monto_actual: 500 }), meta('m-laptop', 'Laptop', '2026-09-20', { monto_actual: 500 })], meta_aportes: [] });
  const TRASPASOS = [
    ['saqué 300 de la meta viaje a la laptop', { monto: -300, nombre_meta: 'laptop' }],
    ['saqué 300 de la meta viaje por la laptop', { monto: 300, nombre_meta: 'laptop' }],
    ['saqué 300 de la meta viaje y se lo pasé a mi meta laptop', { monto: -300, nombre_meta: 'laptop' }],
    ['saqué 300 de la meta viaje pa la laptop', { monto: -300, nombre_meta: 'laptop' }],
    ['saqué 300 de la meta viaje hacia la laptop', { monto: -300, nombre_meta: 'laptop' }],
    ['saqué 300 de la meta viaje, no de la laptop', { monto: -300, nombre_meta: 'laptop' }],
    ['saqué 50 de la meta viaje y lo pasé a la laptop', { monto: 50, nombre_meta: 'viaje' }],
    ['moví 50 de la meta viaje a la laptop', { monto: 50, nombre_meta: 'viaje' }],
    // Jerga: con la lista de verbos de antes salían aporte y SUMABAN con el monto positivo del modelo.
    ['me presté 300 del viaje', { monto: 300, nombre_meta: 'Viaje a Cusco' }],
    ['jalé 300 del viaje', { monto: 300, nombre_meta: 'Viaje a Cusco' }],
    ['bájale 300 a la meta del viaje', { monto: 300, nombre_meta: 'Viaje a Cusco' }],
    ['menos 300 a la meta viaje a cusco', { monto: 300, nombre_meta: 'Viaje a Cusco' }],
    ['ocupé 300 de lo del viaje', { monto: 300, nombre_meta: 'Viaje a Cusco' }],
    // Un verbo que no está en ninguna lista: "de la meta" sin verbo de aporte alcanza para no sumar.
    ['descárgale 300 de la meta viaje a cusco', { monto: 300, nombre_meta: 'Viaje a Cusco' }],
  ];
  for (const [msg, datos] of TRASPASOS) {
    it(`"${msg}" con ${JSON.stringify(datos)} no escribe en ninguna meta`, async () => {
      montar(CINCO_Y_CINCO());
      await decir('abonar_meta', msg, datos);
      expect(pg.escrituras()).toEqual([]);
    });
  }

  // Un "meta" pelado del modelo no nombra CUÁL: dejaba que la única meta (Laptop) recibiera lo del viaje.
  for (const [msg, monto] of [['saqué 300 de la meta viaje', -300], ['aboné 300 a la meta viaje', 300]]) {
    for (const datos of [{ monto, nombre_meta: 'meta' }, { monto, nombre: 'Meta' }]) {
      it(`con Laptop como única meta, "${msg}" con ${JSON.stringify(datos)} no toca Laptop`, async () => {
        montar({ metas_ahorro: [meta('m-laptop', 'Laptop', '2026-09-20', { monto_actual: 500 })], meta_aportes: [] });
        await decir('abonar_meta', msg, datos);
        expect(pg.escrituras()).toEqual([]);
      });
    }
  }

  it('con una cifra que no se lee sin adivinar, pregunta cuánto sacó y no escribe', async () => {
    montar(DOS());
    const resp = await decir('abonar_meta', 'saqué 100+50 de la meta viaje a cusco', { monto: -100, nombre_meta: 'Viaje a Cusco' });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/cuánto sacaste/);
  });

  // Un verbo de retiro fuera de la forma cerrada, o junto a uno de aporte, no decide la dirección: con la
  // palabra suelta "usé mi gratificación para abonar 1000" RESTABA, y el tope en cero borra el progreso.
  const DUDAS = [
    ['usé mi gratificación para abonar 1000 a mi meta viaje a cusco', 1000],
    ['saqué 300 del banco y los aboné a la meta viaje a cusco', 300],
    ['no saqué nada, aboné 50 a la meta viaje a cusco', 50],
    ['aboné 100 a la meta viaje a cusco, ya no usé la tarjeta', 100],
    ['tomé 200 de mi sueldo para la meta viaje a cusco', 200],
    ['le quité 50 a la comida y lo puse en la meta viaje a cusco', 50],
    ['de la meta viaje a cusco ya saqué 50.', -50],
    ['saqué $100 de la meta viaje a cusco', -100],
    ['¿saqué 100 de la meta viaje a cusco?', -100],
    ['saqué50 de la meta viaje a cusco', -50],
    // Un traspaso entre metas: con la forma cerrada del retiro y el nombre dicho entero se anotaba solo la mitad.
    ['saqué 300 de la meta viaje a cusco y lo puse en la laptop', -300],
    // Una negación o algo antes del verbo no es la forma cerrada (desanclarla restaba "no saqué 300…").
    ['no saqué 300 de la meta viaje a cusco', 300],
    ['oye neto saqué 300 de la meta viaje a cusco', 300],
    // Sin verbo de retiro conocido, "de la meta" sin verbo de aporte tampoco suma.
    ['bájale 300 de la meta viaje a cusco', 300],
    // Un verbo de retiro que no es de la lista vieja, sin "de la meta": con esa lista sumaba.
    ['saca 300 del ahorro del viaje a cusco', 300],
    ['retira 300 de mi viaje a cusco', 300],
    ['descuéntale 300 a mi viaje a cusco', 300],
  ];
  for (const [msg, delModelo] of DUDAS) {
    it(`"${msg}" pregunta si sacó o abonó, y no escribe`, async () => {
      montar(DOS());
      const resp = await decir('abonar_meta', msg, { monto: delModelo, nombre_meta: 'Viaje a Cusco' });
      expect(pg.escrituras()).toEqual([]);
      expect(resp).toMatch(/Sacaste plata de la meta o le abonaste/);
    });
  }

  // Que el verbo sea palabra entera: "museo", "tomate", "usuario" no son retiro.
  const APORTES = [
    'aboné 50 a la meta viaje a cusco',
    'aboné 50 a la meta viaje a cusco, para el museo',
    'aboné 50 a la meta viaje a cusco por el tomate que vendí',
  ];
  for (const msg of APORTES) {
    it(`"${msg}" sigue sumando`, async () => {
      montar(DOS());
      await decir('abonar_meta', msg, { monto: 50, nombre_meta: 'Viaje a Cusco' });
      expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(150);
    });
  }
});

// Revisión adversarial del 15-dic: con la forma cerrada y SIN nombre del clasificador, el monto ya salía
// del texto pero el nombre no, y `abonarMeta(null)` con una sola meta abonaba (o retiraba) de esa aunque
// el mensaje nombrara otra.
describe('abonar_meta · forma cerrada sin nombre del clasificador', () => {
  const CUSCO = meta('m-cusco', 'Viaje a Cusco', '2026-12-15');

  it('"aboné 2 mil a la meta viaje a cusco" con {monto: 2} abona 2000 a Viaje a Cusco', async () => {
    montar({ metas_ahorro: [LAPTOP, CUSCO], meta_aportes: [] });
    await decir('abonar_meta', 'aboné 2 mil a la meta viaje a cusco', { monto: 2 });
    expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(2100);
    expect(pg.fila('metas_ahorro', 'm-laptop').monto_actual).toBe(100);
  });

  it('con Laptop como única meta, "aboné 200 a mi meta del viaje" con {monto: 200} no abona a Laptop', async () => {
    montar({ metas_ahorro: [LAPTOP], meta_aportes: [] });
    await decir('abonar_meta', 'aboné 200 a mi meta del viaje', { monto: 200 });
    expect(pg.escrituras()).toEqual([]);
  });

  it('"saqué 50 de la meta viaje a cusco" con {monto: -50} retira de Viaje a Cusco', async () => {
    montar({ metas_ahorro: [LAPTOP, CUSCO], meta_aportes: [] });
    await decir('abonar_meta', 'saqué 50 de la meta viaje a cusco', { monto: -50 });
    expect(pg.fila('metas_ahorro', 'm-cusco').monto_actual).toBe(50);
    expect(pg.fila('metas_ahorro', 'm-laptop').monto_actual).toBe(100);
  });

  it('con Laptop como única meta, "saqué 50 de la meta viaje" con {monto: -50} no retira de Laptop', async () => {
    montar({ metas_ahorro: [LAPTOP], meta_aportes: [] });
    await decir('abonar_meta', 'saqué 50 de la meta viaje', { monto: -50 });
    expect(pg.escrituras()).toEqual([]);
  });
});

describe('abonar_meta · deudas no se tocan', () => {
  it('en deudas el recorte sigue preguntando ("Rosa me yapeó 20 por el taxi" no toca a Pedro Taxi)', async () => {
    montar({ deudas: [deuda('d-pt', 'Pedro Taxi', 100, '2026-09-20')], deuda_abonos: [] });
    const resp = await decir('abonar_deuda', 'Rosa me yapeó 20 por el taxi', { contraparte: 'Pedro Taxi', monto: 20 });
    expect(pg.escrituras()).toEqual([]);
    expect(resp).toMatch(/Hablas de \*Pedro Taxi\*/);
  });
});
