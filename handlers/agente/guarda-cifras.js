// Guarda de cifras: toda cifra que el agente escribe tiene que salir de una herramienta, del
// mensaje de la persona o de la fecha de hoy. Si el modelo suma dos totales, redondea distinto o
// inventa un monto, la cifra no aparece en ninguna fuente y la respuesta se descarta: se manda el
// `texto` determinista de la herramienta en su lugar.
//
// Compara VALORES, no cadenas: "S/ 2,397.80", "2397.8" y "2397,80" son la misma cifra. Tolera
// medio céntimo. Un porcentaje se compara como número igual que un monto.

// Cifras con separador de miles (1,234.56 / 1.234,56), decimales con punto o coma, o enteros.
const RE_CIFRA = /\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?/g;

function aNumero(s) {
  // "1,234.56" → miles con coma. "1.234,56" → miles con punto. "12,5" → decimal con coma.
  if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(s)) return Number(s.replace(/,/g, ''));
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(s)) return Number(s.replace(/\./g, '').replace(',', '.'));
  return Number(s.replace(',', '.'));
}

function cifrasDe(texto) {
  return (String(texto == null ? '' : texto).match(RE_CIFRA) || []).map(aNumero).filter(Number.isFinite);
}

function recolectar(v, out) {
  if (v == null) return;
  if (typeof v === 'number') { out.push(v); return; }
  if (typeof v === 'string') { for (const n of cifrasDe(v)) out.push(n); return; }
  if (Array.isArray(v)) { for (const x of v) recolectar(x, out); return; }
  if (typeof v === 'object') for (const k of Object.keys(v)) recolectar(v[k], out);
}

/**
 * @param {string} respuesta  lo que escribió el modelo
 * @param {{fuentes: any[], msg?: string, hoy?: string}} o  salidas de herramientas (datos + texto)
 * @returns {{ok: boolean, sobrantes: number[]}}
 */
function revisarCifras(respuesta, { fuentes = [], msg = '', hoy = '' } = {}) {
  const permitidas = [];
  recolectar(fuentes, permitidas);
  recolectar(msg, permitidas);
  if (hoy) { const [a, m, d] = hoy.split('-').map(Number); permitidas.push(a, m, d); }
  const sobrantes = [];
  for (const n of cifrasDe(respuesta)) {
    if (!permitidas.some((p) => Math.abs(p - n) < 0.005)) sobrantes.push(n);
  }
  return { ok: sobrantes.length === 0, sobrantes };
}

module.exports = { revisarCifras, cifrasDe };
