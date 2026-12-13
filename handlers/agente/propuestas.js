// Herramientas de ESCRITURA de configuración. El agente nunca escribe: PROPONE. Cada propuesta se
// valida en código (el monto tiene que estar dicho, el nombre tiene que existir en el árbol o
// estar dicho, el padre de una subcategoría lo pone el árbol), el texto de confirmación lo arma
// el código, y la escritura ocurre recién cuando la persona contesta "sí" en el turno siguiente.
//
// Prototipo: la propuesta pendiente vive en memoria. En producción tiene que ir a la base
// (p. ej. `usuarios.propuesta_pendiente jsonb`): el backend asume instancia única, y un redeploy
// entre la propuesta y el "sí" la perdería.

const { supabase } = require('../../lib/db');
const { hoyPeru } = require('../../lib/dates');
const { validarMonto } = require('../../lib/validators');
const { montoDicho, textoDicho } = require('../../lib/datos-dichos');
const { arbol, resolverCategoria, norm, soles } = require('./lecturas');
const { MESES } = require('./periodo');

const TTL_MS = 30 * 60 * 1000;
const pendientes = new Map();

function guardarPendiente(usuarioId, propuesta) { pendientes.set(usuarioId, { propuesta, expira: Date.now() + TTL_MS }); }
function tomarPendiente(usuarioId) {
  const p = pendientes.get(usuarioId);
  if (!p) return null;
  if (p.expira < Date.now()) { pendientes.delete(usuarioId); return null; }
  return p.propuesta;
}
function soltarPendiente(usuarioId) { pendientes.delete(usuarioId); }

const SI = /^(si|sii+|sip|dale|ok|okey|okay|ya|listo|confirmo|confirmado|de una|hazlo|correcto|claro|perfecto|va|vale|si confirmo|si porfa|si por favor|si dale|ok dale)$/;
const NO = /^(no|nop|nope|cancela|cancelalo|mejor no|no gracias|olvidalo|dejalo|no lo hagas)$/;
function respuestaAPropuesta(msg) {
  const n = norm(msg).replace(/\b(neto|porfa|por favor)\b/g, '').replace(/\s+/g, ' ').trim();
  if (SI.test(n)) return 'si';
  if (NO.test(n)) return 'no';
  return null;
}

// Un nombre vale si lo dijo la persona (en este mensaje o en el turno anterior) o si existe tal
// cual en su árbol. El modelo no puede inventar una categoría que nadie nombró.
function nombreDicho(nombre, ctx) {
  const fuentes = [ctx.msg, ctx.msgAnterior].filter(Boolean);
  return fuentes.some((f) => textoDicho(nombre, f));
}

// ── presupuesto ──────────────────────────────────────────────────────────────────────────────
async function proponerPresupuesto(ctx, a) {
  const accion = a.accion || 'crear';
  const t = await arbol(ctx.usuario.id);
  const nombre = a.subcategoria || a.categoria;
  if (!nombre) return { error: '¿Para qué categoría es el presupuesto?' };
  if (!nombreDicho(nombre, ctx) && !(a.subcategoria && nombreDicho(a.categoria || '', ctx))) return { error: 'La persona no nombró esa categoría. Pregúntale para cuál.' };
  const r = a.subcategoria ? resolverCategoria(t, a.subcategoria, a.categoria) : resolverCategoria(t, a.categoria);
  if (r.ambiguo) return { error: 'Hay varias con ese nombre: ' + r.ambiguo.join(', ') + '. Pregunta cuál.' };
  if (r.ninguno) return { error: 'No existe la categoría "' + nombre + '". Sus categorías: ' + t.map((x) => x.nombre + (x.subs.length ? ' (' + x.subs.join(', ') + ')' : '')).join('; ') + '. Pregunta cuál o propón crearla.' };
  const [A, M] = (ctx.hoy || hoyPeru()).split('-').map(Number);
  const { data: existe, error } = await supabase.from('presupuestos').select('id, monto_limite, subcategoria').eq('usuario_id', ctx.usuario.id).eq('categoria', r.categoria).eq('mes', M).eq('anio', A);
  if (error) throw error;
  const actual = (existe || []).find((p) => norm(p.subcategoria) === norm(r.subcategoria));
  const etiqueta = r.categoria + (r.subcategoria ? ' › ' + r.subcategoria : '');
  if (accion === 'eliminar') {
    if (!actual) return { error: 'No hay presupuesto de ' + etiqueta + ' este mes.' };
    return propuesta(ctx, { tipo: 'presupuesto', accion: 'eliminar', categoria: r.categoria, subcategoria: r.subcategoria, mes: M, anio: A },
      'Elimino tu presupuesto de ' + soles(actual.monto_limite) + ' para ' + etiqueta + ' de ' + MESES[M - 1] + '. ¿Lo confirmo?');
  }
  const monto = validarMonto(a.monto);
  if (monto === null) return { error: 'Falta un monto válido. Pregunta cuánto.' };
  if (!montoDicho(monto, ctx.msg) && !montoDicho(monto, ctx.msgAnterior || '')) return { error: 'La persona no dijo ese monto. Pregúntale cuánto.' };
  const verbo = actual ? 'Cambio tu presupuesto de ' + etiqueta + ' de ' + soles(actual.monto_limite) + ' a ' + soles(monto) + ' al mes' : 'Creo un presupuesto de ' + soles(monto) + ' al mes para ' + etiqueta;
  return propuesta(ctx, { tipo: 'presupuesto', accion: actual ? 'cambiar' : 'crear', categoria: r.categoria, subcategoria: r.subcategoria, monto, mes: M, anio: A }, verbo + '. ¿Lo confirmo?');
}

// ── meta ─────────────────────────────────────────────────────────────────────────────────────
async function proponerMeta(ctx, a) {
  const monto = validarMonto(a.monto);
  if (!a.nombre) return { error: 'Falta el nombre de la meta.' };
  if (monto === null) return { error: 'Falta el monto objetivo.' };
  if (!montoDicho(monto, ctx.msg)) return { error: 'La persona no dijo ese monto. Pregúntale cuánto.' };
  if (!nombreDicho(a.nombre, ctx)) return { error: 'La persona no dijo ese nombre. Pregúntale para qué es la meta.' };
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(a.fecha_limite || '') && a.fecha_limite > (ctx.hoy || hoyPeru()) ? a.fecha_limite : null;
  return propuesta(ctx, { tipo: 'meta', nombre: a.nombre, monto, fecha_limite: fecha },
    'Creo la meta "' + a.nombre + '" de ' + soles(monto) + (fecha ? ' para el ' + fecha : '') + '. ¿La confirmo?');
}

// ── categoría ────────────────────────────────────────────────────────────────────────────────
async function proponerCategoria(ctx, a) {
  if (!a.nombre || !nombreDicho(a.nombre, ctx)) return { error: 'La persona no dijo el nombre de la categoría. Pregúntale.' };
  const t = await arbol(ctx.usuario.id);
  const ya = resolverCategoria(t, a.nombre);
  if (ya.categoria) return { error: 'Ya existe: ' + ya.categoria + (ya.subcategoria ? ' › ' + ya.subcategoria : '') + '.' };
  let padre = null;
  if (a.dentro_de) {
    const p = resolverCategoria(t, a.dentro_de);
    if (!p.categoria || p.subcategoria) return { error: 'No encuentro la categoría "' + a.dentro_de + '" para colgarla. Sus categorías: ' + t.map((x) => x.nombre).join(', ') + '.' };
    padre = p.categoria;
  }
  const nombre = a.nombre.trim().charAt(0).toUpperCase() + a.nombre.trim().slice(1);
  return propuesta(ctx, { tipo: 'categoria', nombre, padre }, padre ? 'Creo la subcategoría ' + padre + ' › ' + nombre + '. ¿La confirmo?' : 'Creo la categoría ' + nombre + '. ¿La confirmo?');
}

// ── regla de comercio ────────────────────────────────────────────────────────────────────────
async function proponerRegla(ctx, a) {
  if (!a.comercio || !nombreDicho(a.comercio, ctx)) return { error: 'La persona no dijo el comercio. Pregúntale cuál.' };
  const t = await arbol(ctx.usuario.id);
  const r = a.subcategoria ? resolverCategoria(t, a.subcategoria, a.categoria) : resolverCategoria(t, a.categoria);
  if (r.ambiguo) return { error: 'Hay varias: ' + r.ambiguo.join(', ') + '. Pregunta cuál.' };
  if (r.ninguno) return { error: 'No existe la categoría "' + (a.subcategoria || a.categoria) + '". Pregunta cuál, o propón crearla primero.' };
  // La propuesta dice el nombre con que la regla se va a GUARDAR, no el del árbol: la escritura
  // pasa por `resolverCategoriaPersistida` (B28) y "Auto" se guarda como Transporte. Medido en la
  // batería del 13-dic: la propuesta decía "Auto › Gasolina" y se escribía "Transporte › Gasolina".
  const { resolverCategoriaPersistida } = require('../../services/categories');
  const categoria = resolverCategoriaPersistida(r.categoria);
  return propuesta(ctx, { tipo: 'regla', comercio: a.comercio.trim(), categoria, subcategoria: r.subcategoria },
    'Desde ahora todo lo de ' + a.comercio.trim() + ' va a ' + categoria + (r.subcategoria ? ' › ' + r.subcategoria : '') + ', y actualizo lo que ya tienes anotado. ¿Lo confirmo?');
}

// ── pago recurrente ──────────────────────────────────────────────────────────────────────────
// No hay función en el backend que cree un pago recurrente (la webapp solo maneja deudas
// recurrentes y overrides de suscripciones detectadas). El agente lo reconoce y lo dice; no
// inventa una tabla. Queda como brecha en el informe.
async function proponerPagoRecurrente(ctx, a) {
  return { no_soportado: true, texto: 'Todavía no puedo crear pagos recurrentes por aquí. Cuando pagues ' + (a.nombre || 'ese pago') + ', mándamelo como gasto ("pagué ' + (a.monto || 'X') + ' de ' + (a.nombre || '...') + '") y lo anoto.' };
}

function propuesta(ctx, p, texto) {
  const completa = { ...p, msgOriginal: ctx.msg, texto };
  return { propuesta: completa, texto };
}

// ── ejecución tras el "sí" ───────────────────────────────────────────────────────────────────
async function ejecutarPropuesta(p, { usuario, from, ctx, dispatchIntent, respuestaMuroSiCorresponde }) {
  const { guardarPresupuesto } = require('../../services/budget');
  switch (p.tipo) {
    case 'presupuesto': {
      const muro = await respuestaMuroSiCorresponde({ intencion: p.accion === 'eliminar' ? 'eliminar_presupuesto' : 'configurar_presupuesto', usuario, ctx });
      if (muro !== null) return muro;
      const etiqueta = p.categoria + (p.subcategoria ? ' › ' + p.subcategoria : '');
      if (p.accion === 'eliminar') {
        let q = supabase.from('presupuestos').delete().eq('usuario_id', usuario.id).eq('categoria', p.categoria).eq('mes', p.mes).eq('anio', p.anio);
        q = p.subcategoria ? q.eq('subcategoria', p.subcategoria) : q.is('subcategoria', null);
        const { error } = await q;
        if (error) throw error;
        return '✅ Eliminé tu presupuesto de ' + etiqueta + '.';
      }
      await guardarPresupuesto(usuario.id, p.categoria, p.monto, p.subcategoria);
      return '✅ Listo: presupuesto de ' + soles(p.monto) + ' al mes para ' + etiqueta + '.';
    }
    case 'meta': {
      const r = await dispatchIntent({ intencion: 'crear_meta', msg: p.msgOriginal, datos: { nombre: p.nombre, monto: p.monto, fecha_limite: p.fecha_limite }, usuario, from, ctx });
      return r.respuesta;
    }
    case 'regla': {
      const r = await dispatchIntent({ intencion: 'editar_categoria_comercio', msg: p.msgOriginal, datos: { comercio: p.comercio, categoria: p.categoria, subcategoria: p.subcategoria }, usuario, from, ctx });
      return r.respuesta;
    }
    case 'categoria': {
      const cats = require('../../services/categories');
      if (p.padre) await cats.crearSubcategoriaLibreUsuario(usuario.id, p.padre, p.nombre);
      else await cats.asegurarCategoriaUsuario(usuario.id, p.nombre);
      // Se verifica leyendo: las dos funciones degradan en silencio (log.warn) en vez de lanzar.
      const t = await arbol(usuario.id);
      const ok = resolverCategoria(t, p.nombre, p.padre);
      if (!ok.categoria) return 'No pude crear la categoría. Inténtalo desde app.neto.pe › Categorías.';
      return '✅ Listo: ' + (p.padre ? p.padre + ' › ' + p.nombre : p.nombre) + ' ya está en tus categorías.';
    }
    default: return null;
  }
}

module.exports = { proponerPresupuesto, proponerMeta, proponerCategoria, proponerRegla, proponerPagoRecurrente, ejecutarPropuesta, guardarPendiente, tomarPendiente, soltarPendiente, respuestaAPropuesta, _pendientes: pendientes };
