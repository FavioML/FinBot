// Resuelve un periodo a un rango de fechas EN CÓDIGO. El modelo nunca calcula fechas: elige un
// nombre de periodo (o copia dos fechas que la persona dijo) y esto devuelve desde/hasta.
// Puro: recibe `hoy` (YYYY-MM-DD, hora Lima) y no lee el reloj.

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'setiembre', 'octubre', 'noviembre', 'diciembre'];
const PERIODOS = ['hoy', 'ayer', 'esta_semana', 'semana_pasada', 'ultimos_7_dias', 'este_mes', 'mes_pasado', 'ultimos_30_dias', 'este_anio', 'anio_pasado'];

const iso = (d) => d.toISOString().slice(0, 10);
const fecha = (s) => new Date(s + 'T12:00:00Z');
const sumarDias = (s, n) => { const d = fecha(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const finDeMes = (a, m) => iso(new Date(Date.UTC(a, m, 0, 12)));
const esFecha = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(fecha(s));

/**
 * @param {string} hoy
 * @param {{periodo?: string, desde?: string, hasta?: string}} p
 *   periodo: uno de PERIODOS, o 'mes:YYYY-MM', o 'anio:YYYY'.
 * @returns {{desde, hasta, etiqueta} | {error}}
 */
// El año que la persona no dijo lo pone el código, no el modelo. Medido el 13-dic-2026: con
// "noviembre" gpt-4o-mini pedía `mes:2023-11` (el año de su entrenamiento) y contestaba "no
// gastaste nada". Es la misma regla que `lib/datos-dichos.js` aplica a las escrituras.
function anioDicho(anio, dicho) { return dicho == null || new RegExp('(^|\\D)' + anio + '(\\D|$)').test(String(dicho)); }
function anclarMes(hoy, mm) { const [A, M] = hoy.split('-').map(Number); return mm <= M ? A : A - 1; }

function resolverPeriodo(hoy, p = {}, dicho = null) {
  const [A, M] = hoy.split('-').map(Number);
  // Nombre de mes suelto ("noviembre"): el último que ya ocurrió.
  const iMes = MESES.indexOf(String(p.periodo || '').toLowerCase().replace('septiembre', 'setiembre'));
  if (iMes >= 0) p = { periodo: 'mes:' + anclarMes(hoy, iMes + 1) + '-' + String(iMes + 1).padStart(2, '0') };
  let mm;
  if ((mm = /^mes:(\d{4})-(\d{2})$/.exec(p.periodo || '')) && !anioDicho(mm[1], dicho)) p = { periodo: 'mes:' + anclarMes(hoy, Number(mm[2])) + '-' + mm[2] };
  if ((mm = /^anio:(\d{4})$/.exec(p.periodo || '')) && !anioDicho(mm[1], dicho)) p = { periodo: 'este_anio' };
  if (p.desde || p.hasta) {
    const fix = (f) => (f && /^\d{4}-\d{2}-\d{2}$/.test(f) && !anioDicho(f.slice(0, 4), dicho) ? anclarMes(hoy, Number(f.slice(5, 7))) + f.slice(4) : f);
    p = { desde: fix(p.desde), hasta: fix(p.hasta) };
  }
  if (p.desde || p.hasta) {
    const desde = p.desde, hasta = p.hasta || hoy;
    if (!esFecha(desde) || !esFecha(hasta) || desde > hasta) return { error: 'rango de fechas inválido' };
    return { desde, hasta: hasta > hoy ? hoy : hasta, etiqueta: 'del ' + desde + ' al ' + hasta };
  }
  const per = p.periodo || 'este_mes';
  const dow = (fecha(hoy).getUTCDay() + 6) % 7; // 0 = lunes
  const lunes = sumarDias(hoy, -dow);
  let m;
  switch (per) {
    case 'hoy': return { desde: hoy, hasta: hoy, etiqueta: 'hoy' };
    case 'ayer': { const y = sumarDias(hoy, -1); return { desde: y, hasta: y, etiqueta: 'ayer' }; }
    case 'esta_semana': return { desde: lunes, hasta: hoy, etiqueta: 'esta semana (desde el lunes ' + lunes + ')' };
    case 'semana_pasada': return { desde: sumarDias(lunes, -7), hasta: sumarDias(lunes, -1), etiqueta: 'la semana pasada' };
    case 'ultimos_7_dias': return { desde: sumarDias(hoy, -6), hasta: hoy, etiqueta: 'los últimos 7 días' };
    case 'ultimos_30_dias': return { desde: sumarDias(hoy, -29), hasta: hoy, etiqueta: 'los últimos 30 días' };
    case 'este_mes': return { desde: hoy.slice(0, 8) + '01', hasta: hoy, etiqueta: MESES[M - 1] };
    case 'mes_pasado': { const a = M === 1 ? A - 1 : A, mm = M === 1 ? 12 : M - 1; return { desde: a + '-' + String(mm).padStart(2, '0') + '-01', hasta: finDeMes(a, mm), etiqueta: MESES[mm - 1] + (a !== A ? ' ' + a : '') }; }
    case 'este_anio': return { desde: A + '-01-01', hasta: hoy, etiqueta: 'este año' };
    case 'anio_pasado': return { desde: (A - 1) + '-01-01', hasta: (A - 1) + '-12-31', etiqueta: String(A - 1) };
    default:
      if ((m = /^mes:(\d{4})-(\d{2})$/.exec(per))) {
        const a = Number(m[1]), mm = Number(m[2]);
        if (mm < 1 || mm > 12) return { error: 'mes inválido' };
        const desde = m[1] + '-' + m[2] + '-01';
        if (desde > hoy) return { error: 'ese mes todavía no llega' };
        const h = finDeMes(a, mm);
        return { desde, hasta: h > hoy ? hoy : h, etiqueta: MESES[mm - 1] + (a !== A ? ' ' + a : '') };
      }
      if ((m = /^anio:(\d{4})$/.exec(per))) {
        const a = Number(m[1]); if (a > A) return { error: 'ese año todavía no llega' };
        return { desde: a + '-01-01', hasta: a === A ? hoy : a + '-12-31', etiqueta: String(a) };
      }
      return { error: 'periodo desconocido: ' + per };
  }
}

module.exports = { resolverPeriodo, PERIODOS, MESES, sumarDias };
