// "Ahorré 200 para el viaje" es un ABONO a la meta Viaje, no un ingreso (15-dic-2026).
//
// El clasificador del router lo mandaba a `registrar_manual` con `es_ingreso: true` (medido en
// frío con gpt-4o-mini: 2 de 2 en "ahorré 200 para el viaje", "Ahorré 150 para el viaje a Cusco" y
// "ahorre 50 para la laptop"), y la persona quedaba con un ingreso de S/200 que nunca entró. Lo
// raro es que la frase la enseñaba el propio Neto: el check-in de planes (`cron/checks.js`), la
// lista de metas (`handlers/intents/metas.js`) y el aviso de `services/notifications.js` dicen
// _"ahorré X para [nombre]"_. Solo con la palabra "meta" adentro ("para mi meta Viaje a Cusco") el
// clasificador elegía `abonar_meta`.
//
// La decisión la toma el TEXTO, no el modelo, como el préstamo (`lib/prestamos.js`) y las órdenes
// de `lib/orden-edicion.js`: el verbo en pasado de apartar plata + monto + "para <algo>" no es
// plata que entró. Ahorrar no es ganar.
//
// Qué pasa después lo decide `abonar_meta` con `resolverNombre`, igual que "aboné 200 a mi meta":
//   - el nombre coincide con una meta → abona a esa;
//   - no coincide con ninguna, o coincide con varias → pregunta y NO escribe;
//   - no tiene metas → le dice cómo crear una y NO escribe.
// O sea que el peor caso dejó de ser un ingreso falso y pasó a ser una pregunta.
//
// Forma CERRADA, a propósito (el mensaje entero tiene que ser esto):
//   [ya|hoy|ayer|también|y|oe|bueno|listo]* <ahorré|separé|junté|guardé> [S/] <cifra> [mil|k] [soles|lucas] <para|pa|pal> <nombre>
// Lo que queda afuera y sigue por el camino de antes:
//   - "ahorré 20 con el cupón" / "ahorré 200" pelado: sin "para" no hay a qué abonar, y "ahorré
//     20 en la compra" es un descuento. Ninguno de los dos apareció nunca en producción (0 mensajes
//     reales con estos verbos + cifra al 15-dic-2026).
//   - dólares: una meta no tiene moneda y `abonarMeta` sumaría 100 dólares como 100 soles.
//   - una lista de movimientos ("ahorré 200 para el viaje y gasté 30 en taxi"): la registra
//     `handlers/registro-multiple.js` entera, y partirla acá perdería la otra mitad. Ahí el
//     "ahorré" puede seguir saliendo ingreso: es el límite declarado de este arreglo.
//   - "aparté": "aparte" sin tilde es el adverbio ("y aparte gasté 17", un mensaje real).
//   - un nombre con otra cifra detrás de "y", coma o guion ("Viaje a Cusco y Puno 2027"): se lee
//     como otro movimiento. Medido el 15-dic: de 38 metas en producción, ninguna tiene esa forma.
// Y lo que sí entra pero no escribe: "ahorré 300 para el viaje hoy" o "separé 30 para el almuerzo"
// no calzan con ninguna meta, así que Neto dice qué metas hay y no anota nada (antes el segundo iba
// al registro como gasto; 0 mensajes reales con estos verbos y una cifra al 15-dic).

const { normalizar } = require('./orden-edicion');
const { detectarMultiGasto, detectarIngresoMasGastos } = require('../services/multi-gasto-detector');
const { VACIAS } = require('./datos-dichos');
const { PALABRAS_DEL_DOMINIO } = require('./resolver-nombre');

const RE_FORMA = new RegExp(
  '^(?:(?:ya|hoy|ayer|tambien|y|oe|bueno|listo) )*'
  + '(?:ahorre|separe|junte|guarde) '
  + '(?:s )?\\d+(?: \\d+){0,2}(?: ?(?:k|mil))?(?: (?:soles|sol|lucas|luca))? '
  + '(?:para|pa|pal) \\S',
);
const RE_DOLARES = /\$|d[oó]lar|\busd\b|\bverdes\b/i;
// Lo que delata OTRO movimiento detrás del nombre ("…para el viaje pero gasté 30 en taxi", "… + 30 de
// taxi", "…. Me pagaron 300"). Solo cuenta si después viene una cifra: "Viaje a Cusco y Machu Picchu"
// es un nombre y "Viaje 2027" también.
const RE_OTRO_MOVIMIENTO = /(?:\s(?:y|e|pero|mas|más|ademas|además|aparte)\s|[.,;+&/]|\s-\s).*\d/i;

/**
 * El monto escrito en la cifra que sigue al verbo. Solo las formas que no se adivinan: "200",
 * "200.50" / "200,5" (decimal de 1-2 dígitos), "1,500" / "1.500" / "1,500.50" (miles de a tres) y
 * "2k" / "2 mil". Cualquier otra ("1 500", "1.5000") devuelve null y el handler pregunta cuánto.
 * No se toma el monto del clasificador: la guarda de datos dichos acepta cualquier lectura cuyos
 * dígitos estén en el texto, así que "2k" leído como 2 o "1,500" como 1.5 pasaban (revisión del 15-dic).
 */
function montoDeLaCifra(texto, conector = /^(?:\s+(?:soles|sol|lucas|luca))?\s+(?:para|pa|pal)\s/i) {
  const i = texto.search(/\d/);
  const m = /^(\d[\d.,]*)(\s?(?:k|mil)(?![a-záéíóúñ]))?(\s+\d)?/i.exec(texto.slice(i));
  if (!m || m[3]) return null;
  const tok = m[1].replace(/[.,]$/, '');
  let v = null;
  if (/^\d+$/.test(tok)) v = Number(tok);
  else if (/^\d+[.,]\d{1,2}$/.test(tok)) v = Number(tok.replace(',', '.'));
  else if (/^\d{1,3}([.,])\d{3}(?:\1\d{3})*$/.test(tok)) v = Number(tok.replace(/[.,]/g, ''));
  else if (/^\d{1,3}(?:,\d{3})+\.\d{1,2}$/.test(tok)) v = Number(tok.replace(/,/g, ''));
  else if (/^\d{1,3}(?:\.\d{3})+,\d{1,2}$/.test(tok)) v = Number(tok.replace(/\./g, '').replace(',', '.'));
  if (v === null || !Number.isFinite(v)) return null;
  // Después de la cifra solo puede venir la moneda y el conector. La forma se verifica sobre el texto
  // normalizado, que cambia "+ - * / = :" por espacio, así que "ahorré 100+50 para el viaje" pasaba
  // y se grababa 100 (segunda revisión del 15-dic). Con algo en medio, el handler pregunta cuánto.
  if (!conector.test(texto.slice(i + m[0].length))) return null;
  return m[2] ? v * 1000 : v;
}

/**
 * Si el mensaje es "ahorré <monto> para <nombre>": el monto leído de la cifra (null si la cifra no
 * se puede leer sin adivinar) y el nombre tal como lo escribió (con tildes y mayúsculas: es lo que
 * se muestra si no se encuentra la meta). Si no tiene esa forma, null.
 * @returns {{ monto: number|null, nombre_meta: string } | null}
 */
function abonoAMetaDicho(msg) {
  const texto = String(msg == null ? '' : msg).trim();
  if (!texto || RE_DOLARES.test(texto)) return null;
  // Una línea sola: con un salto, el nombre se tomaba del ÚLTIMO "para" y "ahorré 200 para el viaje\n50
  // para la laptop" abonaba 200 a Laptop (revisión del 15-dic). Y sin pregunta: "¿ya ahorré 200 para el
  // viaje?" es una consulta y no puede escribir.
  if (/[\r\n?¿]/.test(texto)) return null;
  if (!RE_FORMA.test(normalizar(texto))) return null;
  if (detectarMultiGasto(texto) || detectarIngresoMasGastos(texto)) return null;
  // El nombre sale del original: lo que sigue al PRIMER "para/pa/pal" después de la cifra (sin `.+$`
  // en el patrón, que con backtracking elegía el último). La forma ya está verificada, así que existe.
  const cifra = texto.search(/\d/);
  const resto = texto.slice(cifra);
  const m = /\s(?:para|pa|pal)\s+/i.exec(resto);
  if (!m) return null;
  const nombre = resto.slice(m.index + m[0].length).replace(/[^\p{L}\p{N}]+$/u, '').trim();
  if (!nombre || RE_OTRO_MOVIMIENTO.test(nombre)) return null;
  // Un nombre sin ninguna palabra que nombre CUÁL ("para mí", "para mis ahorros", "para el plan") no es
  // una meta: con una sola meta, `abonarMeta` abonaría a esa sin que la persona la haya nombrado.
  const claves = normalizar(nombre).split(' ').filter((p) => p && !VACIAS.has(p) && !PALABRAS_DEL_DOMINIO.meta.has(p) && p !== 'mi');
  if (claves.length === 0) return null;
  return { monto: montoDeLaCifra(texto.slice(cifra)), nombre_meta: nombre };
}

// "Aboné 200 a mi meta del viaje" (15-dic-2026, fila 560 de docs/DEFECTOS.md): la otra forma cerrada en
// que la persona nombra la meta. Exige la palabra "meta" justo antes del nombre: "aboné 200 a la laptop,
// el viaje lo dejo para después" no la tiene y no entra.
const RE_FORMA_META = new RegExp(
  '^(?:(?:ya|hoy|ayer|tambien|y|oe|bueno|listo) )*'
  + '(?:abone|abono|ahorre|separe|junte|guarde|deposite) '
  + '(?:s )?\\d+(?: \\d+){0,2}(?: ?(?:k|mil))?(?: (?:soles|sol|lucas|luca))? '
  + '(?:a|al|en|para|pa|pal) (?:(?:mi|la|tu) )?meta \\S',
);

/** ¿Tiene el nombre una palabra de letras que diga CUÁL? ("2027" o "mi meta" no dicen cuál). */
function nombraCual(nombre) {
  return normalizar(nombre).split(' ')
    .some((p) => p.length >= 3 && /[a-z]/.test(p) && !VACIAS.has(p) && !PALABRAS_DEL_DOMINIO.meta.has(p));
}

/**
 * El nombre de la meta y el monto tal como los escribe el mensaje, en una de las dos formas cerradas:
 * "ahorré <monto> para <nombre>" (`abonoAMetaDicho`) o "aboné <monto> a mi meta (del|de) <nombre>".
 * Null si el mensaje no tiene ninguna de las dos formas. `monto` es null si la cifra no se lee sin
 * adivinar ("2k" sí, "100+50", "10%", "200 €" no): el del clasificador no sirve ("2k" leído como 2
 * pasa la guarda de datos dichos; segunda revisión adversarial del 15-dic).
 * @returns {{ nombre: string, monto: number|null } | null}
 *
 * Lo usa `lib/datos-dichos.js` para `abonar_meta` cuando el clasificador nombró MÁS que la persona
 * (copió "viaje_a_cusco" de la respuesta que creó la meta): el nombre que va al resolutor es este, el
 * del TEXTO, no lo que queda del valor del modelo. Recortar el valor del modelo dejaba que una palabra
 * suelta de cualquier lugar del mensaje eligiera la meta ("aboné 200 a la laptop, el viaje lo dejo
 * para después" abonaba al viaje; revisión adversarial del 15-dic).
 */
function nombreDeMetaEnElTexto(msg) {
  const texto = String(msg == null ? '' : msg).trim();
  if (!texto || RE_DOLARES.test(texto) || /[\r\n?¿€]|euro/i.test(texto)) return null;
  const ahorro = abonoAMetaDicho(texto);
  if (ahorro) return nombraCual(ahorro.nombre_meta) ? { nombre: ahorro.nombre_meta, monto: ahorro.monto } : null;
  const norm = normalizar(texto);
  if (!RE_FORMA_META.test(norm)) return null;
  // Un solo "meta": con dos, la extracción (sobre el original, donde "meta:" no es " meta ") tomaba la
  // segunda ("aboné 200 a mi meta: el viaje, no la meta laptop" abonaba a Laptop; segunda revisión).
  if (norm.split(' ').filter((p) => p === 'meta' || p === 'metas').length !== 1) return null;
  if (detectarMultiGasto(texto) || detectarIngresoMasGastos(texto)) return null;
  const resto = texto.slice(texto.search(/\d/));
  const m = /\smeta\s+/i.exec(resto);
  if (!m) return null;
  const nombre = resto.slice(m.index + m[0].length)
    .replace(/^(?:de\s+la|del|de|para\s+el|para\s+la|para)\s+/i, '')
    .replace(/[^\p{L}\p{N}]+$/u, '').trim();
  if (!nombre || RE_OTRO_MOVIMIENTO.test(nombre) || !nombraCual(nombre)) return null;
  return { nombre, monto: montoDeLaCifra(resto, /^(?:\s+(?:soles|sol|lucas|luca))?\s+(?:a|al|en|para|pa|pal)\s/i) };
}

// El RETIRO de una meta (15-dic-2026, docs/DEFECTOS.md). Hasta ese día el handler decidía con
// `/\b(saqu[eé]|retir[eé]|…)\b/i` sobre el mensaje crudo, y fallaba en las dos direcciones:
//   - `\b` en JS es ASCII aunque lleve la bandera `u`: después de la "é" no hay límite de palabra, así
//     que "saqué 50 de la meta" SUMABA 50 y solo "saque" sin tilde restaba;
//   - una palabra suelta en cualquier lugar decidía: "use mi gratificacion para abonar 1000 a mi meta"
//     RESTABA 1000, y el tope en cero de `abonarMeta` puede borrar el progreso entero. Arreglar solo la
//     tilde extendía eso a la ortografía del autocorrector (revisión adversarial del mismo día).
// Y el clasificador manda el retiro con monto NEGATIVO ("saqué 300 de la meta viaje a cusco" llegó con
// `monto: -300`, medido en los logs de producción), que la guarda de datos dichos descartaba: el retiro
// por chat nunca escribió, contestaba "Dime cuánto quieres abonar".
// Por eso el retiro es una forma CERRADA, como el aporte, y su monto sale de la cifra escrita:
//   [ya|hoy|…]* [quiero|voy a|he|…] <saqué|saca|retiré|retira|quité|usé|tomé|descuenta|resta|…> [S/] <cifra>
//   [mil|k] [soles] <de|del> [mi|la|tu] meta …
// Fuera de esa forma, una SEÑAL de retiro es 'duda': se pregunta y no se escribe nada. La señal es ancha a
// propósito, porque del otro lado está sumar lo que salió: la raíz de un verbo de retiro (con la lista de
// cinco verbos, "retira 300 de mi meta", "saca 300…", "quiero sacar 300…" y "descuenta 300…" llegaban con
// monto POSITIVO del clasificador real y SUMABAN; segunda revisión adversarial del 15-dic), o "de/del/desde
// [mi|la] meta" sin un verbo de aporte ("bájale 300 de la meta"), o un verbo de retiro junto a uno de aporte.
// Medido el 15-dic: 0 mensajes reales con un verbo de retiro y "meta", "ahorr" o "abon".
const VERBOS_RETIRO = '(?:saque|saca|sacale|sacar|sacado|retire|retira|retirar|retirado|quite|quita|quitale|quitar|quitado'
  + '|use|usar|usado|tome|tomar|tomado|agarre|agarra|agarrar|desconte|descuenta|descuentale|descontar|descontado'
  + '|reste|resta|restale|restar|restado)';
const RE_FORMA_RETIRO = new RegExp(
  '^(?:(?:ya|hoy|ayer|tambien|y|oe|bueno|listo) )*'
  + '(?:(?:quiero|quisiera|voy a|vamos a|puedes|podrias|necesito|he) )?'
  + VERBOS_RETIRO + ' '
  + '(?:s )?\\d+(?: \\d+){0,2}(?: ?(?:k|mil))?(?: (?:soles|sol|lucas|luca))? '
  + '(?:de|del) (?:(?:mi|la|tu) )?meta(?: |$)',
);
// Raíces, y sin fin de palabra después de una cifra pegada ("saqué50 de la meta").
// Jerga y traspasos entran también (tercera revisión del 15-dic: "me presté 300 del viaje" con monto
// positivo SUMABA).
const RE_SENAL_RETIRO = /(?:^| )(?:sac[a-z]*|saq[a-z]*|retir[a-z]*|quit[a-z]*|descont[a-z]*|descuent[a-z]*|agarr[a-z]*|rest(?:a|ale|ar|e|ado|aste)|use|usar|usado|tome|tomar|tomado|jal[a-z]*|baj[a-z]*|prest[a-z]*|ocup[a-z]*|gast[a-z]*|menos|pase|pasa|pasar|pasado|movi|mueve|mover|movido|transf[a-z]*)(?=\d| |$)/;
const RE_DESDE_LA_META = /(?:^| )(?:de|del|desde) (?:(?:mi|la|tu) )?meta(?: |$)/;
// Un verbo de aporte junto a una señal de retiro es 'duda'.
const RE_VERBO_APORTE = /(?:^| )(?:abone|abono|abona|abonar|ahorre|ahorra|ahorrar|separe|junte|guarde|deposite|deposita|puse|pon|ponle|meti|mete|agregue|agrega|aporte|aporta|sume|suma|sumale)(?: |$)/;

/**
 * Hacia dónde va la plata de un `abonar_meta`, leído del TEXTO:
 *   - `{ tipo: 'aporte' }` si no hay ninguna señal de retiro;
 *   - `{ tipo: 'retiro', monto, nombre }` si es la forma cerrada del retiro (monto null si la cifra no se
 *     lee sin adivinar: el handler pregunta cuánto; nombre null si no dice CUÁL meta);
 *   - `{ tipo: 'duda' }` si hay una señal de retiro fuera de esa forma: se pregunta y no se escribe.
 * @returns {{ tipo: 'aporte' } | { tipo: 'retiro', monto: number|null, nombre: string|null } | { tipo: 'duda' }}
 */
function direccionDelAbono(msg) {
  const texto = String(msg == null ? '' : msg).trim();
  const norm = normalizar(texto);
  const aporte = RE_VERBO_APORTE.test(norm);
  if (!RE_SENAL_RETIRO.test(norm) && !(RE_DESDE_LA_META.test(norm) && !aporte)) return { tipo: 'aporte' };
  if (aporte || RE_DOLARES.test(texto) || /[\r\n?¿€]|euro/i.test(texto)) return { tipo: 'duda' };
  if (!RE_FORMA_RETIRO.test(norm)) return { tipo: 'duda' };
  if (detectarMultiGasto(texto) || detectarIngresoMasGastos(texto)) return { tipo: 'duda' };
  const resto = texto.slice(texto.search(/\d/));
  // El nombre, como en "aboné X a mi meta del <nombre>": lo que sigue al "meta". Sin uno que diga CUÁL
  // ("saqué 100 de la meta") queda null y decide el resolutor, igual que "aboné 100 a mi meta". Un
  // traspaso ("…de la meta viaje a la laptop") deja un nombre que no calza con ninguna meta, porque
  // `resolverNombre` exige todas las palabras, y `lib/datos-dichos.js` lo manda en vez del del modelo.
  const m = /\smeta(?:\s+|$)/i.exec(resto);
  const nombre = m ? resto.slice(m.index + m[0].length)
    .replace(/^(?:de\s+la|del|de|para\s+el|para\s+la|para)\s+/i, '')
    .replace(/[^\p{L}\p{N}]+$/u, '').trim() : '';
  if (nombre && RE_OTRO_MOVIMIENTO.test(nombre)) return { tipo: 'duda' };
  return {
    tipo: 'retiro',
    monto: montoDeLaCifra(resto, /^(?:\s+(?:soles|sol|lucas|luca))?\s+(?:de|del)\s/i),
    nombre: nombre && nombraCual(nombre) ? nombre : null,
  };
}

module.exports = { abonoAMetaDicho, nombreDeMetaEnElTexto, direccionDelAbono };
