// Agente con herramientas para PREGUNTAS sobre los datos y CONFIGURACIÓN (prototipo en sombra,
// 13-dic-2026). No reemplaza al router: lo usa de portero. El clasificador actual sigue decidiendo
// primero, y el agente solo toma el turno cuando el router eligió una lectura, una configuración,
// ayuda o "no entendí". Registros, ediciones del último movimiento y deudas siguen exactamente
// por el camino de hoy, así que el set de registro del 17-oct no puede regresionar por esta vía.
//
// Bandera `NETO_AGENTE`: `off` (default) no hace nada; `sombra` corre el agente en paralelo y guarda
// su respuesta junto a la del router (handlers/agente/sombra.js). `on` (que conteste el agente) es la
// etapa 3 y NO está cableado en message-processor: `modo()` y `atenderConfirmacion` quedan para ella.
//
// Las tres reglas que lo hacen seguro con plata:
//  1. El modelo no hace aritmética. Las herramientas suman en código y la guarda de cifras
//     descarta cualquier respuesta con una cifra que no salió de una herramienta.
//  2. El modelo no escribe. Propone; el texto de la propuesta lo arma el código; la escritura
//     ocurre con el "sí" del turno siguiente y pasa por las mismas guardas que hoy.
//  3. El muro se evalúa antes de la primera herramienta de datos.

const { openai } = require('../../lib/ai');
const log = require('../../lib/logger');
const { hoyPeru } = require('../../lib/dates');
const lect = require('./lecturas');
const prop = require('./propuestas');
const { revisarCifras } = require('./guarda-cifras');
const { PERIODOS } = require('./periodo');

const MODELO = process.env.NETO_AGENTE_MODELO || 'gpt-4o-mini';
const MAX_VUELTAS = 4;

function modo() {
  const v = String(process.env.NETO_AGENTE || 'off').toLowerCase();
  return v === 'on' || v === 'sombra' ? v : 'off';
}

// Lo que el router manda al agente. Todo lo demás (registro, edición, deudas, borrados, cuenta,
// espacios, Gmail, consulta_financiera con gpt-4o) sigue por el router sin tocarse.
const INTENTS_AGENTE = new Set([
  'listar_gastos_mes', 'listar_gastos_semana', 'listar_gastos_dia', 'listar_gastos_categoria',
  'ver_total_gastado', 'ver_gastos_rango_fecha', 'ver_gastos_fin_de_semana', 'gastos_hormiga',
  'ver_gasto_mayor', 'ver_gasto_menor', 'ver_promedio_diario', 'ver_ingresos', 'ver_balance',
  'buscar_gasto', 'comparar_meses', 'ver_frecuencia_comercio', 'ver_reporte',
  'ver_presupuesto', 'configurar_presupuesto', 'eliminar_presupuesto', 'ver_categorias', 'editar_categorias',
  'ver_metas', 'crear_meta', 'viabilidad_plan', 'ver_deudas', 'editar_categoria_comercio',
  'ayuda', 'desconocido', 'recordatorio_pago',
]);
function debeIntentar(intencion) { return INTENTS_AGENTE.has(intencion || 'desconocido'); }

const P_PERIODO = {
  periodo: { type: 'string', description: 'Uno de: ' + PERIODOS.join(', ') + ', o el nombre del mes ("noviembre") si no dijo año, o "mes:YYYY-MM" / "anio:YYYY" solo si dijo el año.' },
  desde: { type: 'string', description: 'YYYY-MM-DD, solo si la persona dijo fechas concretas' },
  hasta: { type: 'string', description: 'YYYY-MM-DD' },
};
const fn = (name, description, properties, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });

const TOOLS = [
  fn('consultar_movimientos', 'Gastos o ingresos de un periodo, con filtros y agrupación. Suma en código. Es la herramienta por defecto para "¿cuánto gasté / voy gastando?" (sin periodo = este mes), rankings ("en qué gasté más"), listas y detalle.', {
    ...P_PERIODO,
    tipo: { type: 'string', enum: ['gasto', 'ingreso', 'ambos'] },
    categoria: { type: 'string' }, subcategoria: { type: 'string' }, comercio: { type: 'string' },
    excluir: { type: 'array', items: { type: 'string' }, description: 'Categorías, subcategorías o comercios a dejar fuera ("sin contar el alquiler")' },
    agrupar_por: { type: 'string', enum: ['categoria', 'subcategoria', 'comercio', 'dia', 'semana', 'mes', 'metodo_pago', 'ninguno'] },
    detalle: { type: 'boolean', description: 'true si pide la lista de movimientos' },
    orden: { type: 'string', enum: ['fecha', 'monto'] },
    limite: { type: 'integer' },
  }),
  fn('comparar_periodos', 'Compara dos periodos (total y por grupo). La diferencia la calcula el código.', {
    periodo_a: { type: 'object', properties: P_PERIODO, additionalProperties: false },
    periodo_b: { type: 'object', properties: P_PERIODO, additionalProperties: false },
    tipo: { type: 'string', enum: ['gasto', 'ingreso'] }, categoria: { type: 'string' }, subcategoria: { type: 'string' },
    agrupar_por: { type: 'string', enum: ['categoria', 'subcategoria', 'comercio'] },
  }, ['periodo_a', 'periodo_b']),
  fn('ver_presupuestos', 'Presupuestos del mes con lo gastado, lo disponible y el porcentaje (también sub-presupuestos por subcategoría).', { mes: { type: 'integer' }, anio: { type: 'integer' } }),
  fn('ver_metas', 'Metas de ahorro activas con lo ahorrado, lo que falta y cuánto ahorrar por día/mes para llegar a la fecha.', {}),
  fn('cuanto_puedo_gastar', 'Cuánto le queda este mes y cuánto puede gastar por día: ingresos anotados menos gastos menos lo reservado para metas.', {}),
  fn('ver_deudas', 'Deudas activas: lo que debe y lo que le deben.', {}),
  fn('ver_categorias', 'Árbol de categorías y subcategorías de la persona.', {}),
  fn('proponer_presupuesto', 'Proponer crear, cambiar o eliminar un presupuesto mensual (puede ser de una subcategoría). No escribe: la persona confirma después.', {
    accion: { type: 'string', enum: ['crear', 'cambiar', 'eliminar'] }, categoria: { type: 'string' }, subcategoria: { type: 'string' }, monto: { type: 'number' },
  }, ['accion']),
  fn('proponer_meta', 'Proponer una meta de ahorro nueva.', { nombre: { type: 'string' }, monto: { type: 'number' }, fecha_limite: { type: 'string', description: 'YYYY-MM-DD si la dijo' } }, ['nombre', 'monto']),
  fn('proponer_categoria', 'Proponer crear una categoría o una subcategoría (dentro_de = categoría padre).', { nombre: { type: 'string' }, dentro_de: { type: 'string' } }, ['nombre']),
  fn('proponer_regla_comercio', 'Proponer una regla: todo lo de un comercio va siempre a una categoría/subcategoría.', { comercio: { type: 'string' }, categoria: { type: 'string' }, subcategoria: { type: 'string' } }, ['comercio', 'categoria']),
  fn('proponer_pago_recurrente', 'Cuando pide crear un pago o gasto que se repite cada mes.', { nombre: { type: 'string' }, monto: { type: 'number' } }, ['nombre']),
  fn('derivar', 'El mensaje NO es una pregunta sobre sus datos ni un pedido de configuración (es un gasto/ingreso para anotar, una corrección del último movimiento, una deuda nueva, un saludo, una pregunta sobre cómo funciona Neto o su plan). Devuélvelo al flujo normal.', { motivo: { type: 'string' } }, ['motivo']),
];

const LECTURAS = {
  consultar_movimientos: lect.consultarMovimientos, comparar_periodos: lect.compararPeriodos, ver_presupuestos: lect.verPresupuestos,
  ver_metas: lect.verMetas, cuanto_puedo_gastar: lect.cuantoPuedoGastar, ver_deudas: lect.verDeudas, ver_categorias: lect.verCategorias,
};
const PROPUESTAS = {
  proponer_presupuesto: prop.proponerPresupuesto, proponer_meta: prop.proponerMeta, proponer_categoria: prop.proponerCategoria,
  proponer_regla_comercio: prop.proponerRegla, proponer_pago_recurrente: prop.proponerPagoRecurrente,
};
// Intent de lectura con que se consulta el muro antes de la primera herramienta de datos.
const INTENT_MURO = { consultar_movimientos: 'ver_total_gastado', comparar_periodos: 'comparar_meses', ver_presupuestos: 'ver_presupuesto', ver_metas: 'ver_metas',
  cuanto_puedo_gastar: 'ver_balance', ver_deudas: 'ver_deudas', ver_categorias: 'ver_categorias', proponer_presupuesto: 'configurar_presupuesto', proponer_meta: 'crear_meta' };

function promptSistema(hoy, arbolTxt) {
  return [
    'Eres Neto, asistente de finanzas personales por WhatsApp en Perú. Hoy es ' + hoy + ' (hora Lima). Moneda: soles (S/).',
    'Respondes preguntas sobre los datos de la persona y la ayudas a configurar presupuestos, metas, categorías y reglas.',
    'REGLAS:',
    '- Toda cifra sale de una herramienta. Nunca sumes, restes, promedies ni calcules porcentajes o fechas tú: si necesitas un número que la herramienta no dio, llama a otra herramienta o di que no lo tienes.',
    '- Copia las cifras tal como vienen (S/ 1,234.56). No redondees.',
    '- Para crear, cambiar o borrar configuración usa una herramienta proponer_*. Nunca digas que algo quedó guardado.',
    '- Si falta un dato para proponer (monto, categoría), pregunta en una línea.',
    '- Si el mensaje es un gasto o ingreso para anotar, una corrección del último movimiento, una deuda nueva, un saludo o una pregunta sobre cómo funciona Neto o su plan: llama a derivar.',
    '- "¿y esta semana?" y similares continúan la pregunta anterior con otro periodo.',
    '- Respuestas cortas, estilo WhatsApp, con *negritas* para los totales. Sin tablas. Si piden gráficos: hoy no puedes enviar imágenes, da el ranking en texto y menciona app.neto.pe.',
    'Categorías de la persona: ' + arbolTxt,
  ].join('\n');
}

/**
 * @returns {Promise<{derivar?: boolean, respuesta?: string, propuesta?: object, uso: object, traza: object[]}>}
 */
async function atender({ msg, usuario, from, ctx = {}, historialConv = [], hoy = hoyPeru(), registrar = true, intencionRouter = null }) {
  const { respuestaMuroSiCorresponde } = require('../muro-gate');
  const uso = { llamadas: 0, prompt: 0, cached: 0, completion: 0 };
  const traza = [];
  const msgAnterior = [...historialConv].reverse().find((h) => h.rol === 'usuario' && h.mensaje !== msg)?.mensaje || '';
  const tctx = { usuario, msg, msgAnterior, hoy };
  let arbolTxt = '';
  try { arbolTxt = (await lect.arbol(usuario.id)).map((r) => r.nombre + (r.subs.length ? ' (' + r.subs.join(', ') + ')' : '')).join('; '); } catch (_) { arbolTxt = '(no disponible)'; }
  const mensajes = [
    { role: 'system', content: promptSistema(hoy, arbolTxt) + (intencionRouter ? '\nPista del clasificador previo (puede equivocarse): ' + intencionRouter : '') },
    ...historialConv.slice(-4).map((h) => ({ role: h.rol === 'usuario' ? 'user' : 'assistant', content: String(h.mensaje || '').slice(0, 600) })),
    { role: 'user', content: msg },
  ];
  const fuentes = [];
  const murosRevisados = new Set();
  for (let vuelta = 0; vuelta < MAX_VUELTAS; vuelta++) {
    const r = await openai.chat.completions.create({ model: MODELO, temperature: 0, messages: mensajes, tools: TOOLS, tool_choice: vuelta === 0 ? 'required' : 'auto', parallel_tool_calls: true });
    uso.llamadas++; uso.prompt += r.usage?.prompt_tokens || 0; uso.completion += r.usage?.completion_tokens || 0; uso.cached += r.usage?.prompt_tokens_details?.cached_tokens || 0;
    const m = r.choices[0].message;
    const llamadas = m.tool_calls || [];
    if (!llamadas.length) {
      const texto = String(m.content || '').trim();
      const g = revisarCifras(texto, { fuentes, msg: msg + ' ' + msgAnterior, hoy });
      traza.push({ final: texto, guarda: g });
      if (g.ok) return { respuesta: texto, uso, traza };
      log.warn({ tag: 'AGENTE_CIFRA', cuantas: (g.sobrantes || []).length /* las cifras van a agente_sombra, nunca al log */ }, 'Respuesta con cifras que no salieron de una herramienta: se usa el texto determinista');
      const respaldo = fuentes.filter((f) => f && f.texto).map((f) => f.texto).join('\n\n');
      return { respuesta: respaldo || 'No pude calcular eso con seguridad. ¿Me lo preguntas de otra forma?', uso, traza, guardaRechazo: g.sobrantes };
    }
    mensajes.push(m);
    for (const c of llamadas) {
      const nombre = c.function.name;
      let args = {};
      try { args = JSON.parse(c.function.arguments || '{}'); } catch (_) { args = {}; }
      traza.push({ tool: nombre, args });
      if (nombre === 'derivar') return { derivar: true, motivo: args.motivo, uso, traza };
      // Por intent, no una vez por turno: hoy todos los mapeados son lectura y el muro depende del
      // usuario, pero una herramienta futura con otro intent no debe heredar el pase de la primera.
      // Regla y categoría no se mapean a propósito: en el producto son intents LIBRES.
      const im = INTENT_MURO[nombre];
      if (im && !murosRevisados.has(im)) {
        murosRevisados.add(im);
        const muro = await respuestaMuroSiCorresponde({ intencion: im, usuario, ctx });
        if (muro !== null) return { respuesta: muro, muro: true, uso, traza };
      }
      let salida;
      try {
        if (LECTURAS[nombre]) salida = await LECTURAS[nombre](tctx, args);
        else if (PROPUESTAS[nombre]) salida = await PROPUESTAS[nombre](tctx, args);
        else salida = { error: 'herramienta desconocida' };
      } catch (e) {
        // Solo el código: el mensaje de PostgREST puede traer el valor que mandó la persona
        // (`invalid input syntax for type date: "…"`). El texto completo va a la fila de sombra.
        log.error({ tag: 'AGENTE_TOOL', tool: nombre, code: e && e.code, nombreError: e && e.name }, 'Herramienta del agente falló');
        return { respuesta: 'No pude leer tus datos ahora mismo. Inténtalo en un momento.', uso, traza, errorTool: e.message };
      }
      // Una propuesta o un "no soportado" terminan el turno con el texto del CÓDIGO.
      if (salida.propuesta) {
        if (registrar) prop.guardarPendiente(usuario.id, salida.propuesta);
        traza.push({ propuesta: salida.propuesta });
        return { respuesta: salida.texto, propuesta: salida.propuesta, uso, traza };
      }
      if (salida.no_soportado) return { respuesta: salida.texto, noSoportado: true, uso, traza };
      fuentes.push(salida);
      mensajes.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(salida.error ? { error: salida.error } : salida.datos) });
    }
  }
  const respaldo = fuentes.filter((f) => f && f.texto).map((f) => f.texto).join('\n\n');
  return { respuesta: respaldo || 'No llegué a una respuesta. ¿Me lo preguntas de otra forma?', uso, traza, agotado: true };
}

/** El turno que sigue a una propuesta. Devuelve null si el mensaje no la contesta. */
async function atenderConfirmacion({ msg, usuario, from, ctx }) {
  const p = prop.tomarPendiente(usuario.id);
  if (!p) return null;
  const r = prop.respuestaAPropuesta(msg);
  prop.soltarPendiente(usuario.id);
  if (r === 'no') return 'Listo, no hice ningún cambio.';
  if (r !== 'si') return null;   // cualquier otra cosa: la propuesta se cae y el mensaje sigue su camino
  const { dispatchIntent } = require('../intent-registry');
  const { respuestaMuroSiCorresponde } = require('../muro-gate');
  try {
    return await prop.ejecutarPropuesta(p, { usuario, from, ctx, dispatchIntent, respuestaMuroSiCorresponde });
  } catch (e) {
    log.error({ tag: 'AGENTE_EJECUTAR', tipo: p.tipo, err: e.message }, 'No se pudo ejecutar la propuesta confirmada');
    return 'No pude guardar el cambio. Vuelve a pedírmelo en un momento.';
  }
}

module.exports = { modo, debeIntentar, atender, atenderConfirmacion, TOOLS, INTENTS_AGENTE, MODELO };
