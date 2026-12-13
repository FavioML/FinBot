const log = require('../../lib/logger');
const { ahoraPeru } = require('../../lib/dates');
const { subcategoriaUtil } = require('../../lib/subcategoria');
const { todasLasFilas } = require('../../lib/todas-las-filas');

const MESES_LARGO = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/**
 * ¿La pregunta es "en qué gasté más" (categoría) y no "cuál fue mi gasto más grande" (transacción)?
 *
 * Categoría: "en qué / dónde ... gasté / se me fue ... más", o "qué categoría ... más".
 * Transacción, y gana si aparece: "gasto/compra más grande/alto/caro", "mayor gasto", "gasto mayor".
 * Lo que no encaja en ninguna sigue siendo la transacción, que es lo que este intent respondía.
 */
function preguntaPorCategoria(msg) {
  const m = String(msg || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  // Otra dimensión ("en qué comercio / día gasté más") o un umbral ("más de 100") no es el ranking
  // por categoría: sigue al comportamiento de antes.
  if (/\b(comercios?|tiendas?|restaurantes?|locales?|lugar(es)?|dias?|semanas?|fechas?)\b/.test(m) || /\bmas\s+de\s+(s\/\s*)?\d/.test(m)) return false;
  // "qué categoría tiene mayor gasto" nombra la categoría: gana antes que "mayor gasto".
  if (/\bcategorias?\b.*\b(mas|mayor)\b|\b(mas|mayor)\b.*\bcategorias?\b/.test(m)) return true;
  if (/\b(gasto|compra|pago|consumo)s?\s+(mas\s+(grande|alto|caro|fuerte)|mayor)\b|\bmayor(es)?\s+(gasto|compra|pago)/.test(m)) return false;
  return /\b(en\s+que|donde|adonde)\b.*\b(gast\w*|se\s+me\s+(fue|va|van|fueron|esta\s+yendo)|consum\w*|me\s+gaste)\b.*\bmas\b/.test(m);
}

module.exports = {
  intents: ['ver_gasto_mayor', 'ver_gasto_menor', 'ver_promedio_diario', 'ver_historial_cambios', 'ver_ultima_transaccion', 'ver_ingresos', 'ver_suscripciones'],
  async handle({ intencion, msg, datos, usuario, from, ctx }) {
    const {
      supabase, mesActual, anioActual, mE, ultimoDiaMes,
      obtenerGastosMes, obtenerUltimaTransaccion, formatFecha
    } = ctx;

    switch (intencion) {

      // "el último movimiento", "mi último gasto", "qué registré último" → SOLO mostrar.
      // Nunca borrar: este intent existe justamente porque antes "último movimiento" se
      // clasificaba como deshacer_ultimo y borraba la transacción (caso Edgar, 23-jun).
      case 'ver_ultima_transaccion': {
        try {
          const ultima = await obtenerUltimaTransaccion(usuario.id);
          if (!ultima) return 'Todavía no tienes movimientos registrados. Escribe algo como _"gasté 20 en taxi"_ y arrancamos.';
          const signo = ultima.tipo === 'ingreso' ? '📥 Ingreso' : '📤 Gasto';
          const monto = ultima.moneda === 'USD' ? '$' + parseFloat(ultima.monto).toFixed(2) : 'S/ ' + parseFloat(ultima.monto).toFixed(2);
          return '🧾 *Tu último movimiento:*\n\n' + signo + ': ' + monto + '\n🏪 ' + (ultima.comercio || 'Sin comercio') +
            '\n📁 ' + (ultima.categoria || 'Sin categoría') + (subcategoriaUtil(ultima.subcategoria) ? ' > ' + subcategoriaUtil(ultima.subcategoria) : '') +
            '\n📅 ' + (ultima.fecha ? formatFecha(ultima.fecha) : '') +
            '\n\n_Si quieres corregirlo escribe qué cambiar; para borrarlo, "elimina el de ' + monto + '"._';
        } catch(e) {
          log.error({ tag: 'ULTIMA_TX', err: e.message }, 'Error ver última transacción');
          return 'No pude traer tu último movimiento. Intenta de nuevo.';
        }
      }

      // Dos preguntas distintas llegan acá (13-dic-2026, evaluación agente vs router):
      //  - "¿en qué gasté más?" pide la CATEGORÍA donde se fue más plata (ranking por total);
      //  - "¿cuál fue mi gasto más grande?" pide la TRANSACCIÓN más grande.
      // Hasta ese día las dos recibían la transacción ("Alquiler S/ 1400" a quien preguntaba en
      // qué gastó más), y siempre del mes en curso aunque dijera "el mes pasado" o "noviembre":
      // el `mes` que el clasificador sí manda no se leía. Ahora se respeta el mes pedido y la
      // pregunta decide qué se calcula (`preguntaPorCategoria`, abajo del módulo).
      case 'ver_gasto_mayor': {
        try {
          // `mes` llega del clasificador sin garantía de forma: fuera de 1-12 vale el mes en curso.
          const mesPedido = Number(datos.mes);
          const mesValido = Number.isInteger(mesPedido) && mesPedido >= 1 && mesPedido <= 12;
          const mesMay = mesValido ? mesPedido : mesActual;
          // "noviembre" dicho en enero es el del año pasado: un mes futuro sin año no tiene gastos.
          const anioPedido = Number(datos.anio);
          const anioMay = Number.isInteger(anioPedido) && anioPedido >= 2000 && anioPedido <= 2100 ? anioPedido : (mesValido && mesMay > mesActual ? anioActual - 1 : anioActual);
          const desdeMay = anioMay + '-' + String(mesMay).padStart(2, '0') + '-01';
          const hastaMay = anioMay + '-' + String(mesMay).padStart(2, '0') + '-' + String(ultimoDiaMes(anioMay, mesMay)).padStart(2, '0');
          const esMesActual = mesMay === mesActual && anioMay === anioActual;
          const nombreMes = esMesActual ? 'este mes' : 'en ' + MESES_LARGO[mesMay - 1] + (anioMay !== anioActual ? ' ' + anioMay : '');
          const { data: txsMayor, error: errMayor } = await todasLasFilas((ini, fin, primera) => supabase.from('transacciones')
            .select('*', primera ? { count: 'exact' } : undefined).eq('usuario_id', usuario.id).eq('tipo', 'gasto')
            .gte('fecha', desdeMay).lte('fecha', hastaMay).order('id').range(ini, fin), (t) => t.id);
          // Un `[]` por lectura caída diría "No tienes gastos": al catch, que dice que no pudo.
          if (errMayor) throw errMayor;
          const gastosMayor = (txsMayor || []).filter(t => t.tipo !== 'ingreso');
          if (!gastosMayor.length) return 'No tienes gastos registrados ' + nombreMes + '.';
          const enSoles = (t) => parseFloat(t.monto_pen || t.monto || 0) || 0;

          if (preguntaPorCategoria(msg)) {
            // Agrupa sin tildes ni mayúsculas: la base guarda "Alimentación" y "Alimentacion" según
            // por dónde entró el gasto, y partirlas en dos filas le daba el primer puesto a otra.
            const clave = (c) => c.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
            const porCat = new Map();
            for (const t of gastosMayor) {
              const cat = t.categoria || 'Sin categoría';
              const g = porCat.get(clave(cat)) || { nombre: cat, total: 0 };
              // Se muestra la grafía con tilde si alguna la tiene.
              if (cat !== clave(cat) && g.nombre === clave(g.nombre)) g.nombre = cat;
              g.total += enSoles(t);
              porCat.set(clave(cat), g);
            }
            const ranking = [...porCat.values()].map((g) => [g.nombre, g.total]).sort((a, b) => b[1] - a[1]);
            const total = ranking.reduce((s, [, v]) => s + v, 0);
            const pct = (v) => (total > 0 ? Math.round((v / total) * 100) : 0);
            const [primera, montoPrimera] = ranking[0];
            const emoji = (c) => (typeof ctx.getEmojiCategoria === 'function' && ctx.getEmojiCategoria(c)) || '📁';
            return '🔝 *Donde más gastaste ' + nombreMes + ':* ' + emoji(primera) + ' ' + primera + ', S/ ' + montoPrimera.toFixed(2) + ' (' + pct(montoPrimera) + '% del total)\n\n' +
              ranking.slice(0, 3).map(([c, v], i) => (i + 1) + '. ' + emoji(c) + ' ' + c + ': S/ ' + v.toFixed(2) + ' (' + pct(v) + '%)').join('\n') +
              '\n\n_Total ' + nombreMes + ': S/ ' + total.toFixed(2) + ' en ' + gastosMayor.length + ' gastos._';
          }

          gastosMayor.sort((a, b) => enSoles(b) - enSoles(a));
          const top = gastosMayor[0];
          const montoMayor = top.moneda === 'USD' ? '$' + parseFloat(top.monto).toFixed(2) : 'S/ ' + parseFloat(top.monto).toFixed(2);
          return '🔝 *Tu gasto más grande ' + (esMesActual ? 'del mes' : 'de ' + MESES_LARGO[mesMay - 1] + (anioMay !== anioActual ? ' ' + anioMay : '')) + ':*\n\n' + (top.comercio || 'Sin comercio') + ' — ' + montoMayor + '\n📁 ' + (top.categoria || 'Sin categoría') + '\n📅 ' + (top.fecha || '') + '\n\n_De un total de ' + gastosMayor.length + ' gastos ' + nombreMes + '._';
        } catch(e) {
          log.error({ tag: 'GASTO_MAYOR', err: e.message }, 'Error ver gasto mayor');
          return 'No pude obtener el dato. Intenta de nuevo.';
        }
      }

      case 'ver_gasto_menor': {
        try {
          const txsMenor = await obtenerGastosMes(usuario.id);
          const gastosMenor = txsMenor.filter(t => t.tipo !== 'ingreso' && parseFloat(t.monto_pen || t.monto || 0) > 0);
          if (!gastosMenor.length) return 'No tienes gastos registrados este mes.';
          gastosMenor.sort((a, b) => parseFloat(a.monto_pen || a.monto || 0) - parseFloat(b.monto_pen || b.monto || 0));
          const bottom = gastosMenor[0];
          const montoMenor = bottom.moneda === 'USD' ? '$' + parseFloat(bottom.monto).toFixed(2) : 'S/ ' + parseFloat(bottom.monto).toFixed(2);
          return '🔻 *Tu gasto más pequeño del mes:*\n\n' + (bottom.comercio || 'Sin comercio') + ' — ' + montoMenor + '\n📁 ' + (bottom.categoria || 'Sin categoría') + '\n📅 ' + (bottom.fecha || '') + '\n\n_De un total de ' + gastosMenor.length + ' gastos este mes._';
        } catch(e) {
          log.error({ tag: 'GASTO_MENOR', err: e.message }, 'Error ver gasto menor');
          return 'No pude obtener el dato. Intenta de nuevo.';
        }
      }

      case 'ver_promedio_diario': {
        try {
          const txsProm = await obtenerGastosMes(usuario.id);
          const gastosProm = txsProm.filter(t => t.tipo !== 'ingreso');
          if (!gastosProm.length) return 'No tienes gastos registrados este mes para calcular el promedio.';
          const totalProm = gastosProm.reduce((s, t) => s + parseFloat(t.monto_pen || t.monto || 0), 0);
          const hoyDia = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Lima' })).getDate();
          const promDiario = totalProm / hoyDia;
          const diasMes = new Date(anioActual, mesActual, 0).getDate();
          const proyeccion = promDiario * diasMes;
          return '📊 *Promedio diario de gasto:*\n\n💰 S/ ' + promDiario.toFixed(2) + ' por día\n📅 Basado en ' + hoyDia + ' días transcurridos\n💸 Total acumulado: S/ ' + totalProm.toFixed(2) + '\n📈 Proyección a fin de mes: S/ ' + proyeccion.toFixed(0) + '\n\n_Llevas ' + gastosProm.length + ' gastos en ' + hoyDia + ' días._';
        } catch(e) {
          log.error({ tag: 'PROMEDIO', err: e.message }, 'Error promedio diario');
          return 'No pude calcular el promedio. Intenta de nuevo.';
        }
      }

      case 'ver_historial_cambios': {
        try {
          const hoyStr = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Lima' })).toISOString().split('T')[0];
          const { data: txsModif, error: errModif } = await supabase.from('transacciones').select('*')
            .eq('usuario_id', usuario.id)
            .gte('updated_at', hoyStr + 'T00:00:00')
            .order('updated_at', { ascending: false }).limit(10);
          // Al `catch`, que dice "No pude consultar los cambios recientes". El vacio de este
          // sitio afirma de mas: "No hiciste cambios hoy. Todo esta igual que ayer 👍" — un
          // visto bueno sobre una pregunta que no se pudo hacer.
          if (errModif) throw errModif;
          if (!txsModif || !txsModif.length) return 'No hiciste cambios hoy. Todo está igual que ayer. 👍';
          let respHist = '📝 *Cambios recientes (hoy):*\n\n';
          txsModif.forEach(t => {
            const m = t.moneda === 'USD' ? '$' + parseFloat(t.monto).toFixed(2) : 'S/ ' + parseFloat(t.monto).toFixed(2);
            respHist += '• ' + (t.comercio || 'N/D') + ' — ' + m + ' (' + (t.categoria || 'S/C') + ')\n';
          });
          return respHist + '\n_Mostrando las últimas ' + txsModif.length + ' transacciones modificadas hoy._';
        } catch(e) {
          log.error({ tag: 'HISTORIAL', err: e.message }, 'Error historial cambios');
          return 'No pude consultar los cambios recientes. Intenta de nuevo.';
        }
      }

      case 'ver_ingresos': {
        try {
          const mesIng = datos.mes || mesActual;
          const anioIng = datos.anio || anioActual;
          const periodoIng = datos.periodo || 'mes';
          let txsIng;
          if (periodoIng === 'semana') {
            const hace7 = ahoraPeru(); hace7.setDate(hace7.getDate() - 7);
            const desdeIng = hace7.getFullYear() + '-' + String(hace7.getMonth() + 1).padStart(2, '0') + '-' + String(hace7.getDate()).padStart(2, '0');
            const { data, error: errIngSem } = await todasLasFilas((ini, fin, primera) => supabase.from('transacciones').select('*', primera ? { count: 'exact' } : undefined).eq('usuario_id', usuario.id).eq('tipo', 'ingreso').gte('fecha', desdeIng).order('fecha', { ascending: false }).order('id', { ascending: false }).range(ini, fin), (t) => t.id);
            // Las dos ramas de `ver_ingresos` son EXCLUSIVAS (semana o mes), no un par: cada
            // una necesita su propia guarda porque solo corre una. Sin ella, "No tienes
            // ingresos registrados esta semana" sobre el sueldo que la persona anoto ayer.
            if (errIngSem) throw errIngSem;
            txsIng = data || [];
          } else {
            const desdeIng = anioIng + '-' + String(mesIng).padStart(2,'0') + '-01';
            const hastaIng = anioIng + '-' + String(mesIng).padStart(2,'0') + '-' + String(ultimoDiaMes(anioIng, mesIng)).padStart(2,'0');
            const { data, error: errIngMes } = await todasLasFilas((ini, fin, primera) => supabase.from('transacciones').select('*', primera ? { count: 'exact' } : undefined).eq('usuario_id', usuario.id).eq('tipo', 'ingreso').gte('fecha', desdeIng).lte('fecha', hastaIng).order('fecha', { ascending: false }).order('id', { ascending: false }).range(ini, fin), (t) => t.id);
            if (errIngMes) throw errIngMes;
            txsIng = data || [];
          }
          if (txsIng.length === 0) return 'No tienes ingresos registrados ' + (periodoIng === 'semana' ? 'esta semana' : 'en ' + mE[mesIng]) + '.\n\n_Registra ingresos: "mi sueldo fue S/4500"_';
          const totalIng = txsIng.reduce((s,t) => s + parseFloat(t.monto_pen || t.monto || 0), 0);
          const detalleIng = txsIng.slice(0,6).map(t => '💰 ' + (t.comercio || t.banco || 'Ingreso') + ' — ' + (t.moneda === 'USD' ? '$' : 'S/ ') + parseFloat(t.monto).toFixed(2) + ' (' + formatFecha(t.fecha) + ')').join('\n');
          // La version con IA producia exactamente lo mismo sin negritas y 0.9s mas lenta.
          return '💰 *Ingresos ' + (periodoIng === 'semana' ? 'de la semana' : 'de ' + mE[mesIng]) + '*\n\nTotal: *S/ ' + totalIng.toFixed(2) + '*\n\n' + detalleIng;
        } catch(e) {
          log.error({ tag: 'INGRESOS', err: e.message }, 'Error consultando ingresos');
          return 'No pude consultar tus ingresos. Intenta de nuevo.';
        }
      }

      case 'ver_suscripciones': {
        try {
          // Detección unificada: mismo motor que usa el cron de recordatorios y el
          // generador de recomendaciones (services/subscriptions), para que el usuario
          // vea exactamente la misma detección. Incluye match de catálogo (Netflix,
          // Spotify, etc.) + patrón recurrente, no la heurística de solo-2-meses que
          // vivía acá reimplementada con umbrales distintos.
          const { detectarSuscripciones, generarTextoSuscripciones } = require('../../services/subscriptions');
          const dataSubs = await detectarSuscripciones(usuario.id);
          return generarTextoSuscripciones(dataSubs, usuario.nombre);
        } catch(e) {
          log.error({ tag: 'SUBS', err: e.message }, 'Error detectando suscripciones');
          return 'No pude detectar tus suscripciones. Intenta de nuevo.';
        }
      }
    }
  }
};

module.exports.preguntaPorCategoria = preguntaPorCategoria;

/**
 * El ÚNICO mes que nombra el mensaje ("el mes pasado", "noviembre", "este mes"), o null si no nombra
 * ninguno o nombra más de uno. Lo usa `comparar_meses` para devolver a `ver_gasto_mayor` una
 * pregunta de un solo mes que el clasificador leyó como comparación.
 */
const MESES_RE = MESES_LARGO.map((m) => m === 'septiembre' ? 'sep?tiembre' : m);
function mesUnicoDelTexto(msg, mesActual, anioActual) {
  const m = String(msg || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const hallados = [];
  if (/\bmes\s+(pasado|anterior)\b/.test(m)) hallados.push(mesActual === 1 ? { mes: 12, anio: anioActual - 1 } : { mes: mesActual - 1, anio: anioActual });
  if (/\b(este|del)\s+mes\b|\bmes\s+actual\b/.test(m)) hallados.push({ mes: mesActual, anio: anioActual });
  MESES_RE.forEach((re, i) => { if (new RegExp('\\b' + re + '\\b').test(m)) hallados.push({ mes: i + 1, anio: i + 1 > mesActual ? anioActual - 1 : anioActual }); });
  const distintos = [...new Map(hallados.map((h) => [h.anio * 100 + h.mes, h])).values()];
  return distintos.length === 1 ? distintos[0] : null;
}

/** "¿En qué gasté más el mes pasado?" es una pregunta de UN mes aunque el clasificador la lea como comparación. */
function esRankingDeUnMes(msg) {
  const m = String(msg || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return preguntaPorCategoria(msg) && !/\b(compar\w*|vs|versus|contra|diferencia|frente\s+a|respecto)\b/.test(m);
}
module.exports.mesUnicoDelTexto = mesUnicoDelTexto;
module.exports.esRankingDeUnMes = esRankingDeUnMes;
