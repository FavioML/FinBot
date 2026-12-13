// Herramientas de LECTURA del agente. Regla única: el modelo no suma, no resta, no promedia y no
// calcula fechas. Cada herramienta filtra y agrega en código y devuelve `datos` (para que el
// modelo redacte) y `texto` (una respuesta determinista y completa, que es el respaldo cuando la
// guarda de cifras rechaza lo que el modelo escribió).

const { supabase } = require('../../lib/db');
const { todasLasFilas } = require('../../lib/todas-las-filas');
const { hoyPeru } = require('../../lib/dates');
const { getHistoryDateLimit } = require('../../helpers/db-helpers');
const { resolverPeriodo, MESES, sumarDias } = require('./periodo');

const r2 = (x) => Math.round(x * 100) / 100;
const soles = (x) => 'S/ ' + r2(x).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : 0);
const norm = (s) => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const montoPen = (t) => Number(t.monto_pen ?? t.monto) || 0;

// ── Árbol de categorías ──────────────────────────────────────────────────────────────────────
async function arbol(usuarioId) {
  const { data, error } = await supabase.from('categorias_usuario').select('id, nombre, padre_id').eq('usuario_id', usuarioId).eq('activa', true);
  if (error) throw error;
  const filas = data || [];
  const raices = filas.filter((c) => !c.padre_id);
  return raices.map((r) => ({ nombre: r.nombre, subs: filas.filter((c) => c.padre_id === r.id).map((c) => c.nombre) }));
}

/**
 * Resuelve un nombre dicho contra el árbol. El padre de una subcategoría lo pone el CÓDIGO, no el
 * modelo: "Gasolina" es Auto › Gasolina aunque el modelo haya escrito "Transporte".
 * @returns {{categoria, subcategoria}|{ambiguo: string[]}|{ninguno: true}}
 */
function resolverCategoria(t, nombre, padreSugerido) {
  const n = norm(nombre);
  if (!n) return { ninguno: true };
  const singular = (s) => s.replace(/s$/, '');
  const igual = (a) => norm(a) === n || singular(norm(a)) === singular(n);
  const raiz = t.find((r) => igual(r.nombre));
  if (raiz) return { categoria: raiz.nombre, subcategoria: null };
  const subs = [];
  for (const r of t) for (const s of r.subs) if (igual(s)) subs.push({ categoria: r.nombre, subcategoria: s });
  if (subs.length === 1) return subs[0];
  if (subs.length > 1) {
    const p = padreSugerido && subs.find((x) => norm(x.categoria) === norm(padreSugerido));
    return p || { ambiguo: subs.map((x) => x.categoria + ' › ' + x.subcategoria) };
  }
  return { ninguno: true };
}

function filtroCategoria(t, categoria, subcategoria) {
  if (!categoria && !subcategoria) return { ok: true };
  if (subcategoria) {
    const r = resolverCategoria(t, subcategoria, categoria);
    if (r.categoria && r.subcategoria) return { ok: true, categoria: r.categoria, subcategoria: r.subcategoria };
    if (r.categoria && !r.subcategoria) return { ok: true, categoria: r.categoria };
    if (r.ambiguo) return { ok: false, error: 'La subcategoría "' + subcategoria + '" existe en varias categorías: ' + r.ambiguo.join(', ') + '. ¿Cuál?' };
  }
  if (categoria) {
    const r = resolverCategoria(t, categoria);
    if (r.categoria) return { ok: true, categoria: r.categoria, subcategoria: r.subcategoria || null };
    if (r.ambiguo) return { ok: false, error: 'Hay varias categorías con ese nombre: ' + r.ambiguo.join(', ') + '. ¿Cuál?' };
  }
  return { ok: false, error: 'No tienes una categoría "' + (subcategoria || categoria) + '". Tus categorías: ' + t.map((r) => r.nombre).join(', ') + '.' };
}

// ── Transacciones de un rango ────────────────────────────────────────────────────────────────
async function transaccionesEnRango(usuarioId, desde, hasta, tipo) {
  const tipos = tipo === 'gasto' || tipo === 'ingreso' ? [tipo] : ['gasto', 'ingreso'];
  const { data, error } = await todasLasFilas((ini, fin, primera) => supabase.from('transacciones').select('*', primera ? { count: 'exact' } : undefined).eq('usuario_id', usuarioId)
    .in('tipo', tipos).gte('fecha', desde).lte('fecha', hasta).order('fecha', { ascending: false }).order('id', { ascending: false }).range(ini, fin), (t) => t.id);
  if (error) throw error;
  return data || [];
}

/** Recorta el rango al historial del plan. Devuelve el rango efectivo y si se recortó. */
function recortarAlPlan(usuario, desde, hasta) {
  const limite = getHistoryDateLimit(usuario);
  if (!limite || desde >= limite) return { desde, hasta, recortado: false };
  if (hasta < limite) return { vacio: true, limite };
  return { desde: limite, hasta, recortado: true, limite };
}

const CLAVES = {
  categoria: (t) => t.categoria || 'Sin categoría',
  subcategoria: (t) => (t.categoria || 'Sin categoría') + (t.subcategoria ? ' › ' + t.subcategoria : ''),
  comercio: (t) => t.comercio || 'Sin comercio',
  dia: (t) => t.fecha,
  semana: (t) => { const d = new Date(t.fecha + 'T12:00:00Z'); const dow = (d.getUTCDay() + 6) % 7; return 'semana del ' + sumarDias(t.fecha, -dow); },
  mes: (t) => MESES[Number(t.fecha.slice(5, 7)) - 1] + ' ' + t.fecha.slice(0, 4),
  metodo_pago: (t) => t.metodo_pago || 'sin método',
};

function agrupar(filas, por) {
  const f = CLAVES[por];
  const m = new Map();
  for (const t of filas) { const k = f(t); const g = m.get(k) || { nombre: k, total: 0, cantidad: 0 }; g.total += montoPen(t); g.cantidad++; m.set(k, g); }
  const lista = [...m.values()].map((g) => ({ ...g, total: r2(g.total) }));
  if (['dia', 'semana', 'mes'].includes(por)) lista.sort((a, b) => (a.nombre < b.nombre ? -1 : 1));
  else lista.sort((a, b) => b.total - a.total);
  return lista;
}

function lineaTx(t) {
  const sub = t.subcategoria ? ' › ' + t.subcategoria : '';
  return t.fecha.slice(8, 10) + '/' + t.fecha.slice(5, 7) + ' ' + soles(montoPen(t)) + ' ' + (t.comercio || '') + ' (' + (t.categoria || 'Sin categoría') + sub + ')' + (t.moneda === 'USD' ? ' [US$ ' + r2(t.monto) + ']' : '');
}

const PALABRA_TIPO = { gasto: 'Gastos', ingreso: 'Ingresos', ambos: 'Movimientos' };

// ── consultar_movimientos ────────────────────────────────────────────────────────────────────
async function consultarMovimientos(ctx, a) {
  const { usuario } = ctx;
  const p = resolverPeriodo(ctx.hoy || hoyPeru(), a, [ctx.msg, ctx.msgAnterior].filter(Boolean).join(' '));
  if (p.error) return { error: p.error };
  const rec = recortarAlPlan(usuario, p.desde, p.hasta);
  if (rec.vacio) return { error: 'Tu plan guarda historial desde el ' + rec.limite + '. Ese periodo queda fuera.' };
  const tipo = a.tipo || 'gasto';
  const t = await arbol(usuario.id);
  const fc = filtroCategoria(t, a.categoria, a.subcategoria);
  if (!fc.ok) return { error: fc.error };
  let filas = await transaccionesEnRango(usuario.id, rec.desde, rec.hasta, tipo);
  if (fc.categoria) filas = filas.filter((x) => norm(x.categoria) === norm(fc.categoria));
  if (fc.subcategoria) filas = filas.filter((x) => norm(x.subcategoria) === norm(fc.subcategoria));
  // "sin contar el alquiler": la resta la hace el código, filtrando, nunca el modelo.
  const excluidos = [];
  for (const ex of a.excluir || []) {
    const r = resolverCategoria(t, ex);
    if (r.categoria) { excluidos.push(r.subcategoria ? r.categoria + ' › ' + r.subcategoria : r.categoria); filas = filas.filter((x) => !(norm(x.categoria) === norm(r.categoria) && (!r.subcategoria || norm(x.subcategoria) === norm(r.subcategoria)))); }
    else { const c = norm(ex); excluidos.push(ex); filas = filas.filter((x) => !((' ' + norm(x.comercio) + ' ').includes(' ' + c + ' '))); }
  }
  if (a.comercio) { const c = norm(a.comercio); filas = filas.filter((x) => (' ' + norm(x.comercio) + ' ').includes(' ' + c + ' ') || norm(x.comercio) === c); }
  const total = r2(filas.reduce((s, x) => s + (tipo === 'ambos' && x.tipo === 'ingreso' ? 0 : montoPen(x)), 0));
  const totalIngresos = tipo === 'ambos' ? r2(filas.filter((x) => x.tipo === 'ingreso').reduce((s, x) => s + montoPen(x), 0)) : null;
  const filtroTxt = [fc.subcategoria ? fc.categoria + ' › ' + fc.subcategoria : fc.categoria, a.comercio ? 'en ' + a.comercio : null, excluidos.length ? 'sin contar ' + excluidos.join(', ') : null].filter(Boolean).join(' ');
  const titulo = PALABRA_TIPO[tipo] + (filtroTxt ? ' de ' + filtroTxt : '') + ' (' + p.etiqueta + ')';
  const datos = { periodo: { desde: rec.desde, hasta: rec.hasta, etiqueta: p.etiqueta }, tipo, filtro: { categoria: fc.categoria || null, subcategoria: fc.subcategoria || null, comercio: a.comercio || null, excluidos }, total, cantidad: filas.length };
  if (totalIngresos != null) { datos.total_gastos = total; datos.total_ingresos = totalIngresos; datos.balance = r2(totalIngresos - total); }
  if (rec.recortado) datos.aviso = 'Tu plan muestra historial desde el ' + rec.limite;
  const lineas = [];
  if (tipo === 'ambos') lineas.push(titulo + ':', 'Ingresos: ' + soles(totalIngresos), 'Gastos: ' + soles(total), 'Balance: ' + soles(totalIngresos - total));
  else lineas.push(titulo + ': ' + soles(total) + ' en ' + filas.length + ' movimiento' + (filas.length === 1 ? '' : 's'));
  if (filas.length === 0) lineas.push('No hay movimientos con ese filtro.');
  const por = a.agrupar_por && a.agrupar_por !== 'ninguno' ? a.agrupar_por : null;
  if (por && filas.length) {
    const g = agrupar(filas.filter((x) => tipo !== 'ambos' || x.tipo === 'gasto'), por);
    const tope = a.limite || 15;
    datos.grupos = g.slice(0, tope).map((x) => ({ ...x, porcentaje: pct(x.total, total) }));
    if (g.length > tope) datos.grupos_omitidos = g.length - tope;
    for (const x of datos.grupos) lineas.push('• ' + x.nombre + ': ' + soles(x.total) + (['dia', 'semana', 'mes'].includes(por) ? '' : ' (' + x.porcentaje + '%)'));
    if (datos.grupos_omitidos) lineas.push('…y ' + datos.grupos_omitidos + ' más.');
  }
  if (a.detalle && filas.length) {
    const tope = Math.min(a.limite || 30, 60);
    const orden = a.orden === 'monto' ? [...filas].sort((x, y) => montoPen(y) - montoPen(x)) : filas;
    datos.movimientos = orden.slice(0, tope).map((x) => ({ fecha: x.fecha, monto: r2(montoPen(x)), comercio: x.comercio, categoria: x.categoria, subcategoria: x.subcategoria, tipo: x.tipo }));
    if (filas.length > tope) datos.movimientos_omitidos = filas.length - tope;
    for (const x of orden.slice(0, tope)) lineas.push(lineaTx(x));
    if (datos.movimientos_omitidos) lineas.push('…y ' + datos.movimientos_omitidos + ' más. La lista completa está en app.neto.pe.');
  }
  if (datos.aviso) lineas.push('(' + datos.aviso + ')');
  return { datos, texto: lineas.join('\n') };
}

// ── comparar_periodos ────────────────────────────────────────────────────────────────────────
async function compararPeriodos(ctx, a) {
  const uno = await consultarMovimientos(ctx, { ...a.periodo_a, tipo: a.tipo, categoria: a.categoria, subcategoria: a.subcategoria, agrupar_por: a.agrupar_por || 'categoria', limite: 8 });
  if (uno.error) return uno;
  const dos = await consultarMovimientos(ctx, { ...a.periodo_b, tipo: a.tipo, categoria: a.categoria, subcategoria: a.subcategoria, agrupar_por: a.agrupar_por || 'categoria', limite: 8 });
  if (dos.error) return dos;
  const A = uno.datos, B = dos.datos;
  const dif = r2(A.total - B.total);
  const variacion = B.total > 0 ? Math.round((dif / B.total) * 100) : null;
  const nombres = new Set([...(A.grupos || []).map((g) => g.nombre), ...(B.grupos || []).map((g) => g.nombre)]);
  const porGrupo = [...nombres].map((n) => {
    const x = (A.grupos || []).find((g) => g.nombre === n)?.total || 0;
    const y = (B.grupos || []).find((g) => g.nombre === n)?.total || 0;
    return { nombre: n, a: x, b: y, diferencia: r2(x - y) };
  }).sort((p, q) => Math.abs(q.diferencia) - Math.abs(p.diferencia));
  const datos = { a: { etiqueta: A.periodo.etiqueta, total: A.total }, b: { etiqueta: B.periodo.etiqueta, total: B.total }, diferencia: dif, variacion_pct: variacion, por_grupo: porGrupo.slice(0, 8) };
  const lineas = [PALABRA_TIPO[A.tipo] + ': ' + A.periodo.etiqueta + ' ' + soles(A.total) + ' vs ' + B.periodo.etiqueta + ' ' + soles(B.total) + '.',
    'Diferencia: ' + (dif >= 0 ? '+' : '−') + soles(Math.abs(dif)) + (variacion != null ? ' (' + (variacion >= 0 ? '+' : '') + variacion + '%)' : '') + '.'];
  for (const g of datos.por_grupo.slice(0, 5)) lineas.push('• ' + g.nombre + ': ' + soles(g.a) + ' vs ' + soles(g.b));
  return { datos, texto: lineas.join('\n') };
}

// ── ver_presupuestos ─────────────────────────────────────────────────────────────────────────
async function verPresupuestos(ctx, a = {}) {
  const hoy = ctx.hoy || hoyPeru();
  const [A, M] = hoy.split('-').map(Number);
  const mes = a.mes || M, anio = a.anio || A;
  const { data, error } = await supabase.from('presupuestos').select('*').eq('usuario_id', ctx.usuario.id).eq('mes', mes).eq('anio', anio);
  if (error) throw error;
  const pres = data || [];
  if (pres.length === 0) return { datos: { mes, anio, presupuestos: [] }, texto: 'No tienes presupuestos para ' + MESES[mes - 1] + '. Puedes pedirme uno, por ejemplo: "presupuesto de 300 al mes para Transporte".' };
  const desde = anio + '-' + String(mes).padStart(2, '0') + '-01';
  const fin = new Date(Date.UTC(anio, mes, 0)).toISOString().slice(0, 10);
  const gastos = await transaccionesEnRango(ctx.usuario.id, desde, fin < hoy ? fin : hoy, 'gasto');
  const lista = pres.map((p) => {
    const gastado = r2(gastos.filter((t) => norm(t.categoria) === norm(p.categoria) && (!p.subcategoria || norm(t.subcategoria) === norm(p.subcategoria))).reduce((s, t) => s + montoPen(t), 0));
    const limite = Number(p.monto_limite);
    return { nombre: p.categoria + (p.subcategoria ? ' › ' + p.subcategoria : ''), limite, gastado, disponible: r2(limite - gastado), porcentaje: pct(gastado, limite) };
  }).sort((x, y) => (x.nombre < y.nombre ? -1 : 1));
  const lineas = ['Presupuestos de ' + MESES[mes - 1] + ':'];
  for (const p of lista) lineas.push('• ' + p.nombre + ': ' + soles(p.gastado) + ' de ' + soles(p.limite) + ' (' + p.porcentaje + '%)' + (p.disponible < 0 ? ', te pasaste por ' + soles(-p.disponible) : ', te quedan ' + soles(p.disponible)));
  return { datos: { mes, anio, presupuestos: lista }, texto: lineas.join('\n') };
}

// ── ver_metas ────────────────────────────────────────────────────────────────────────────────
async function verMetas(ctx) {
  const hoy = ctx.hoy || hoyPeru();
  const { data, error } = await supabase.from('metas_ahorro').select('*').eq('usuario_id', ctx.usuario.id).eq('completada', false);
  if (error) throw error;
  const metas = (data || []).filter((m) => m.status !== 'cancelled' && m.status !== 'completed');
  if (!metas.length) return { datos: { metas: [] }, texto: 'No tienes metas activas. Puedes crear una, por ejemplo: "meta de 2000 para una laptop".' };
  const lista = metas.map((m) => {
    const objetivo = Number(m.monto_objetivo), actual = Number(m.monto_actual || 0), falta = r2(Math.max(0, objetivo - actual));
    const x = { nombre: m.nombre, objetivo, ahorrado: actual, falta, porcentaje: pct(actual, objetivo), fecha_limite: m.fecha_limite || null };
    if (m.fecha_limite && m.fecha_limite >= hoy) {
      const dias = Math.round((new Date(m.fecha_limite + 'T12:00:00Z') - new Date(hoy + 'T12:00:00Z')) / 864e5) + 1;
      x.dias_restantes = dias; x.por_dia = r2(falta / dias); x.por_semana = r2((falta / dias) * 7);
      x.meses_restantes = Math.max(1, Math.round(dias / 30.44)); x.por_mes = r2(falta / x.meses_restantes);
    }
    return x;
  });
  const lineas = ['Tus metas:'];
  for (const m of lista) lineas.push('• ' + m.nombre + ': ' + soles(m.ahorrado) + ' de ' + soles(m.objetivo) + ' (' + m.porcentaje + '%), faltan ' + soles(m.falta) + (m.por_dia != null ? '. Para llegar al ' + m.fecha_limite + ' necesitas ' + soles(m.por_dia) + ' al día (' + soles(m.por_mes) + ' al mes)' : ''));
  return { datos: { metas: lista }, texto: lineas.join('\n') };
}

// ── cuanto_puedo_gastar ──────────────────────────────────────────────────────────────────────
async function cuantoPuedoGastar(ctx) {
  const hoy = ctx.hoy || hoyPeru();
  const [A, M] = hoy.split('-').map(Number);
  const desde = hoy.slice(0, 8) + '01';
  const fin = new Date(Date.UTC(A, M, 0)).toISOString().slice(0, 10);
  const filas = await transaccionesEnRango(ctx.usuario.id, desde, hoy, 'ambos');
  const ingresos = r2(filas.filter((t) => t.tipo === 'ingreso').reduce((s, t) => s + montoPen(t), 0));
  const gastos = r2(filas.filter((t) => t.tipo === 'gasto').reduce((s, t) => s + montoPen(t), 0));
  const metas = (await verMetas(ctx)).datos.metas;
  const reservaMetas = r2(metas.reduce((s, m) => s + (m.por_mes || 0), 0));
  const disponible = r2(ingresos - gastos - reservaMetas);
  const dias = Math.round((new Date(fin + 'T12:00:00Z') - new Date(hoy + 'T12:00:00Z')) / 864e5) + 1;
  const porDia = r2(Math.max(0, disponible) / dias);
  const datos = { ingresos_mes: ingresos, gastos_mes: gastos, reserva_metas_mes: reservaMetas, disponible, dias_restantes: dias, por_dia: porDia };
  if (ingresos === 0) return { datos, texto: 'Este mes no tienes ingresos anotados, así que no puedo calcular cuánto te queda. Si me dices tu ingreso (por ejemplo "me pagaron 3000"), lo anoto y te lo calculo.' };
  const texto = ['Este mes: ingresos ' + soles(ingresos) + ', gastos ' + soles(gastos) + (reservaMetas ? ', y ' + soles(reservaMetas) + ' para tus metas' : '') + '.',
    disponible > 0 ? 'Te quedan ' + soles(disponible) + ' para los ' + dias + ' días que faltan: unos ' + soles(porDia) + ' al día.' : 'Ya gastaste más de lo que entró: vas ' + soles(-disponible) + ' por encima.'].join('\n');
  return { datos, texto };
}

// ── ver_deudas ───────────────────────────────────────────────────────────────────────────────
async function verDeudas(ctx) {
  const { data, error } = await supabase.from('deudas').select('*').eq('usuario_id', ctx.usuario.id).eq('estado', 'activa');
  if (error) throw error;
  const d = (data || []).map((x) => ({ tipo: x.tipo, persona: x.contraparte, pendiente: r2(Number(x.monto_pendiente)), original: r2(Number(x.monto_original)), moneda: x.moneda, descripcion: x.descripcion }));
  if (!d.length) return { datos: { deudas: [] }, texto: 'No tienes deudas ni cuentas por cobrar activas.' };
  const debo = d.filter((x) => x.tipo === 'debo'), meDeben = d.filter((x) => x.tipo !== 'debo');
  const tot = (l) => r2(l.reduce((s, x) => s + x.pendiente, 0));
  const lineas = [];
  if (debo.length) { lineas.push('Debes ' + soles(tot(debo)) + ':'); for (const x of debo) lineas.push('• ' + x.persona + ': ' + soles(x.pendiente)); }
  if (meDeben.length) { lineas.push('Te deben ' + soles(tot(meDeben)) + ':'); for (const x of meDeben) lineas.push('• ' + x.persona + ': ' + soles(x.pendiente)); }
  return { datos: { debo: debo, me_deben: meDeben, total_debo: tot(debo), total_me_deben: tot(meDeben) }, texto: lineas.join('\n') };
}

// ── ver_categorias ───────────────────────────────────────────────────────────────────────────
async function verCategorias(ctx) {
  const t = await arbol(ctx.usuario.id);
  return { datos: { categorias: t }, texto: 'Tus categorías:\n' + t.map((r) => '• ' + r.nombre + (r.subs.length ? ': ' + r.subs.join(', ') : '')).join('\n') };
}

module.exports = { consultarMovimientos, compararPeriodos, verPresupuestos, verMetas, cuantoPuedoGastar, verDeudas, verCategorias, arbol, resolverCategoria, norm, soles, r2 };
