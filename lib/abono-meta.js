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

module.exports = { abonoAMetaDicho, nombreDeMetaEnElTexto };
