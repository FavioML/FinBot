// La línea base del borrado de cuenta, en UN lugar. La leen dos instrumentos que preguntan cosas
// distintas sobre la misma lista:
//
//   · `qa-e2e/qa-borrado-estructura.mjs` (canary diario): ¿la BASE tiene exactamente estas FK, con
//     este ON DELETE, y las funciones con este cuerpo? Vigila lo que cambia SIN un commit.
//   · `tests/services/borrado-inventario-cuerpo.test.js` (CI): ¿el CUERPO vigente de
//     `borrar_cuenta_total` hace lo que esta lista dice? Cada 'borra' tiene su DELETE (o su SET
//     NULL) por la columna correcta, y cada 'conserva' está en la allowlist del `residual`.
//
// Hasta el 14-dic-2026 la lista vivía dentro del harness y nadie hacía la segunda pregunta: una FK
// clasificada 'borra' cuyo DELETE nunca se escribió pasaba el canary en verde (la FK existe y está
// clasificada) y la suite también. Lo delataba recién el `residual` de un borrado REAL, cuando el
// texto de esa persona ya había sobrevivido a su baja.
//
// Sin efectos al importar: este módulo no toca la red ni el disco.

// Cada FK que cuelga de `usuarios`, con su `ON DELETE` y con lo que el borrado HACE con ella.
// `c` = CASCADE, `n` = SET NULL, `a` = NO ACTION.
//
//   'borra'    → tras el borrado esa columna queda en 0 filas para el usuario.
//   'conserva' → la fila SOBREVIVE apuntando a la lápida, y eso es una DECISIÓN: o es
//                obligación contable (`pagos`), o es el hash que protege el cupo de Google
//                (`gmail_cuentas`), o es plata que vive dentro de un contenedor compartido con
//                otra persona (espacios, metas, gastos) y no es nuestra para borrarla.
//
// Las entradas 'conserva' son EXACTAMENTE la allowlist del `residual` en la migración vigente.
// Si agregás una tabla, clasificala acá Y en el SQL, o el borrado la va a dejar viva en
// silencio — el `residual` solo mira las que NO están en su allowlist.
export const INVENTARIO = {
  'agente_sombra.usuario_id':         ['c', 'borra'],
  'categorias_usuario.usuario_id':    ['c', 'borra'],
  'conversaciones.usuario_id':        ['c', 'borra'],
  'deudas.usuario_id':                ['c', 'borra'],
  'errores.usuario_id':               ['c', 'borra'],
  'gasto_participantes.usuario_id':   ['c', 'conserva'],
  'gastos_compartidos.creador_id':    ['c', 'conserva'],
  'gmail_cuentas.usuario_id':         ['c', 'conserva'],
  'gmail_excluidos.usuario_id':       ['c', 'borra'],
  'logros.usuario_id':                ['c', 'borra'],
  'meta_aportes.usuario_id':          ['c', 'conserva'],
  'meta_participantes.usuario_id':    ['c', 'borra'],
  'metas_ahorro.usuario_id':          ['c', 'conserva'],
  'neto_scores.user_id':              ['c', 'borra'],
  'nlp_errors.usuario_id':            ['n', 'borra'],
  'notificaciones.usuario_id':        ['c', 'borra'],
  'notification_deliveries.usuario_id': ['c', 'borra'],
  'pagos.usuario_id':                 ['c', 'conserva'],
  'presupuestos.usuario_id':          ['c', 'borra'],
  'recurrentes_overrides.usuario_id': ['c', 'borra'],
  'referidos.referido_id':            ['n', 'borra'],
  'referidos.referrer_id':            ['c', 'borra'],
  'reglas_comercio.usuario_id':       ['c', 'borra'],
  'shared_spaces.created_by':         ['c', 'conserva'],
  'space_expenses.paid_by':           ['c', 'conserva'],
  'space_members.user_id':            ['c', 'borra'],
  'space_settlements.from_user':      ['c', 'conserva'],
  'space_settlements.to_user':        ['c', 'conserva'],
  'spending_alerts.user_id':          ['c', 'borra'],
  'survey_events.user_id':            ['c', 'borra'],
  'tickets_soporte.usuario_id':       ['c', 'borra'],
  'transacciones.usuario_id':         ['c', 'borra'],
  'transacciones_eliminadas.usuario_id': ['c', 'borra'],
};

// El cuerpo VIVO de las dos funciones. Cambia con cualquier edición, incluido un comentario, y
// eso es a propósito: para la función que borra cuentas de forma irreversible, un cambio tiene
// que costar una línea de reconocimiento explícito acá. Si vos aplicaste la migración, actualizá
// el hash en el mismo commit. (097, 14-dic-2026: DELETE de `agente_sombra`; antes a2d74e70….)
export const FUNCIONES_ESPERADAS = {
  borrar_cuenta_total:      { md5: '9bbb8ceceeed11290f4aa1a00795c3d8', ejecutaServiceRole: true },
  purgar_auditoria_usuario: { md5: 'b65994ad17ffbd25ce7b6c713f3ff961', ejecutaServiceRole: false },
};

export const TRIGGERS_ESPERADOS = ['deuda_abonos', 'deudas', 'transacciones'];

/**
 * La cabecera de una definición de `nombre`, en cualquiera de las formas que Postgres acepta y que
 * este repo usa: mayúsculas o minúsculas (16 migraciones escriben `create or replace function` en
 * minúsculas), con o sin `OR REPLACE` (un `DROP` + `CREATE` también redefine), con o sin `public.`,
 * con comillas dobles y con saltos de línea en el medio. La primera versión buscaba la cadena exacta
 * `CREATE OR REPLACE FUNCTION public.<nombre>(` y un `098` en minúsculas sin el DELETE quedaba
 * invisible: el guard seguía mirando la 097 y daba verde (revisión adversarial del 14-dic-2026).
 */
export function cabeceraDe(nombre) {
  return new RegExp('\\bcreate\\s+(?:or\\s+replace\\s+)?function\\s+(?:"?public"?\\s*\\.\\s*)?"?' + nombre + '"?\\s*\\(', 'gi');
}

/**
 * El cuerpo (entre dólar-quotes) de la definición VIGENTE de una función en una lista de
 * migraciones: la ÚLTIMA definición del archivo de nombre más alto que la define. Pura: recibe
 * `[{ archivo, src }]` ya leídos. Normaliza CRLF a LF, que es como lo guarda Postgres.
 * @returns {{ archivo: string|null, cuerpo: string|null, error?: string }}
 */
export function cuerpoVigente(migraciones, nombre) {
  const orden = [...migraciones].sort((a, b) => (a.archivo < b.archivo ? -1 : a.archivo > b.archivo ? 1 : 0));
  for (let i = orden.length - 1; i >= 0; i--) {
    const src = orden[i].src.replace(/\r\n/g, '\n');
    // La cabecera, no `FUNCTION public.<nombre>(` a secas: esa forma también aparece en el
    // `REVOKE`/`GRANT` del final del archivo, donde no hay ningún dólar-quote después.
    const todas = [...src.matchAll(cabeceraDe(nombre))];
    if (!todas.length) continue;
    const desde = todas[todas.length - 1].index;
    const m = src.slice(desde).match(/\bAS\s+(\$[A-Za-z_]*\$)/i);
    if (!m) return { archivo: orden[i].archivo, cuerpo: null, error: 'no encontré el dólar-quote' };
    const ini = desde + src.slice(desde).indexOf(m[1]) + m[1].length;
    const fin = src.indexOf(m[1], ini);
    if (fin === -1) return { archivo: orden[i].archivo, cuerpo: null, error: 'dólar-quote sin cierre' };
    return { archivo: orden[i].archivo, cuerpo: src.slice(ini, fin) };
  }
  return { archivo: null, cuerpo: null };
}

// ─── ¿El cuerpo hace lo que el inventario dice? ─────────────────────────────────────────────

/**
 * Un pase de lexer sobre el SQL: saca los comentarios y, con `vaciarTextos`, deja vacío el
 * contenido de todo literal de texto ('…' con '' doblada, E'…' con escape \', y $tag$…$tag$).
 * Hace falta entender los literales porque todo lo de abajo cuenta palabras: un `'paso END IF'`
 * cerraba un IF que seguía abierto, y un `PERFORM $q$ … DELETE … $q$` contaba como DELETE algo
 * que es texto. Y un `--` dentro de una comilla no es un comentario.
 */
function lexear(sql, vaciarTextos) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i], d = sql[i + 1];
    if (c === '-' && d === '-') { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { const f = sql.indexOf('*/', i + 2); i = f === -1 ? sql.length : f + 2; out += ' '; continue; }
    if (c === '$') {
      const m = sql.slice(i).match(/^\$[A-Za-z_]*\$/);
      if (m) {
        const f = sql.indexOf(m[0], i + m[0].length);
        const hasta = f === -1 ? sql.length : f + m[0].length;
        out += vaciarTextos ? "''" : sql.slice(i, hasta);
        i = hasta; continue;
      }
    }
    if (c === "'") {
      const escapes = /[eE]/.test(sql[i - 1] || '') && !/[A-Za-z0-9_]/.test(sql[i - 2] || '');
      let j = i + 1;
      while (j < sql.length) {
        if (escapes && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === "'") { if (sql[j + 1] === "'") { j += 2; continue; } break; }
        j++;
      }
      out += vaciarTextos ? "''" : sql.slice(i, j + 1);
      i = j + 1; continue;
    }
    out += c; i++;
  }
  return out;
}

/** Parte por un separador SOLO a profundidad de paréntesis 0. Espera texto ya pasado por `lexear(…, true)`. */
function partirTopLevel(s, re) {
  const partes = [];
  let prof = 0, enComilla = false, ini = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") enComilla = !enComilla;
    if (enComilla) continue;
    if (c === '(') prof++;
    else if (c === ')') prof--;
    else if (prof === 0) {
      const m = s.slice(i).match(re);
      if (m && m.index === 0 && !(/^\w/.test(m[0]) && /\w/.test(s[i - 1] || ''))) { partes.push(s.slice(ini, i)); i += m[0].length - 1; ini = i + 1; }
    }
  }
  partes.push(s.slice(ini));
  return partes.map((p) => p.trim());
}

/**
 * Las sentencias del cuerpo que corren SIEMPRE en un borrado: fuera de todo bloque condicional o
 * que pueda tragarse un error, y antes del primer RETURN de nivel superior. Abren profundidad IF,
 * LOOP, CASE de sentencia y todo BEGIN anidado (un `BEGIN … EXCEPTION WHEN … END` se traga el
 * fallo del DELETE y la función devuelve éxito). El `IF v_ya … RETURN … END IF` del principio está
 * dentro de un IF, así que no corta.
 *
 * Falla cerrado: un `CASE` de EXPRESIÓN (`SELECT CASE … END`) abre y no cierra con `END CASE`, así
 * que deja todo lo que sigue fuera de lo incondicional y el chequeo del RETURN final se pone rojo.
 *
 * Límites declarados, medidos en la segunda revisión adversarial del 14-dic-2026 y NO cubiertos:
 * (a) "solo de ella" se mira en el DELETE que satisface el chequeo, no en todos: un segundo
 * `DELETE FROM public.x WHERE created_at < now()` aparte, o uno sobre una tabla "conserva", pasa;
 * (b) una variable `v_` leída de la fila de OTRA persona pasa por acotada; (c) un INSERT con el
 * identificador entre comillas o por `EXECUTE` dinámico no se ve. Los tres requieren escribir a
 * propósito algo que borra o resucita datos, y los cubre la revisión obligatoria de toda migración
 * que toque esta función (app/CLAUDE.md), no este parser.
 *
 * Límite declarado: no evalúa condiciones. `IF v_ya IS NOT NULL OR true THEN RETURN …` hace que la
 * función no borre nada y este análisis no lo ve. Lo cubren el md5 del cuerpo vivo contra el del
 * repo (canary) y la revisión de toda migración que toque esta función.
 */
function sentenciasIncondicionales(cuerpo) {
  const sql = lexear(cuerpo, true);
  const ini = sql.search(/\bBEGIN\b/i);
  const fin = sql.search(/\bEND\s*;\s*$/i);
  const bloque = sql.slice(ini === -1 ? 0 : ini + 5, fin === -1 ? sql.length : fin);
  const out = [];
  const anomalias = [];
  let prof = 0;
  // Pila de lo que está abierto, para saber si un RETURN está dentro de un BEGIN anidado.
  const pila = [];
  let cortado = false;
  for (const cruda of partirTopLevel(bloque, /^;/)) {
    let s = cruda.replace(/\s+/g, ' ').trim();
    if (!s) continue;
    // Un EXCEPTION del bloque EXTERIOR de la función deshace todos los DELETE ante cualquier
    // error y puede devolver algo con forma de éxito: es el mismo defecto que el BEGIN … EXCEPTION
    // anidado, un nivel más arriba.
    if (prof === 0 && /^EXCEPTION\b/i.test(s)) anomalias.push('la función tiene un EXCEPTION en su bloque exterior: un error deshace el borrado entero y la función puede contestar como si hubiera borrado');
    // Un RETURN dentro de un BEGIN anidado corta la función, y lo que sigue no corre aunque
    // esté a profundidad 0. El del principio (`IF v_ya … RETURN`) está dentro de un IF, no de un BEGIN.

    // Un BEGIN anidado no termina en `;`: se pega a la sentencia que lo sigue. Lo mismo un
    // `EXCEPTION WHEN x THEN` con su primera sentencia. Se cuentan y se separan.
    const abiertos = [...s.matchAll(/(?<!END )\b(IF|LOOP|CASE|BEGIN)\b/gi)].map((m) => m[1].toUpperCase());
    const abre = abiertos.length;
    // `END` solo (o con etiqueta) cierra un BEGIN; `END IF|LOOP|CASE` ya lo cuenta la otra regex.
    // La primera versión aceptaba también `END IF` acá: cada END IF restaba 2, el recorte a 0
    // lo escondía, y un IF anidado dejaba lo de adentro del IF exterior como incondicional
    // (segunda revisión adversarial, 14-dic-2026).
    const cierraBegin = /^END(?! (?:IF|LOOP|CASE)\b)(?: [A-Za-z_]\w*)?$/i.test(s) ? 1 : 0;
    const cierra = (s.match(/\bEND (IF|LOOP|CASE)\b/gi) || []).length + cierraBegin;
    // Después del RETURN final no se junta nada más, pero se sigue recorriendo: el EXCEPTION del
    // bloque exterior vive justo ahí.
    if (!cortado && prof === 0 && abre === 0 && cierra === 0 && !/\bEXCEPTION\b/i.test(s.replace(/^RAISE EXCEPTION\b.*/i, ''))) {
      out.push(s);
      if (/^RETURN\b/i.test(s)) cortado = true;
    }
    for (let k = 0; k < cierra; k++) pila.pop();
    pila.push(...abiertos);
    // Un RETURN dentro de un BEGIN anidado corta la función, y lo que sigue no corre aunque esté
    // a profundidad 0. Se mira con la pila YA actualizada porque `BEGIN` no termina en `;` y llega
    // pegado a su primera sentencia. El del principio (`IF v_ya … RETURN`) está dentro de un IF.
    if (/\bRETURN\b/i.test(s) && pila.includes('BEGIN')) anomalias.push('hay un RETURN dentro de un BEGIN anidado: lo que sigue puede no correr nunca');
    prof += abre - cierra;
    if (prof < 0) {
      // Más cierres que aperturas: el parser perdió la cuenta. Antes se recortaba a 0 en silencio
      // y eso es lo que escondió la cuenta doble de END IF.
      anomalias.push('la profundidad de bloques quedó negativa: el parser dejó de entender el cuerpo');
      prof = 0;
    }
  }
  out.anomalias = anomalias;
  return out;
}

const COL_IGUAL_VAR = /^(?:\w+\.)?(?!(?:p|v)_)\w+\s*=\s*(?:p_usuario_id|v_\w+)$/i;
const sinParens = (t) => { let x = t.trim(); while (/^\(.*\)$/s.test(x) && partirTopLevel(x.slice(1, -1), /^\)/).length === 1) x = x.slice(1, -1).trim(); return x; };

/**
 * ¿Este término del WHERE ACOTA las filas a algo de esta persona? Un OR es acotado si TODAS sus
 * ramas lo son; un AND, si alguna de sus partes es `columna = p_usuario_id` o `= v_<variable>`
 * (lo que la función leyó de la fila de esta persona). `OR true` y `OR usuario_id IS NOT NULL`
 * no lo son: amplían el borrado a otras personas, y el residual no lo ve porque solo mira lo que
 * SOBREVIVE.
 */
function terminoAcotado(t) {
  const x = sinParens(t);
  const ors = partirTopLevel(x, /^OR\b/i);
  if (ors.length > 1) return ors.every(terminoAcotado);
  const ands = partirTopLevel(x, /^AND\b/i);
  if (ands.length > 1) return ands.some(terminoAcotado);
  return COL_IGUAL_VAR.test(x.replace(/\s+/g, ' '));
}

/**
 * ¿El WHERE CUBRE todas las filas de la persona y SOLO de ella? Cubre: sin AND de nivel superior
 * (un `AND false` deja todo vivo) y con un término `col = p_usuario_id`. Solo de ella: todos los
 * términos acotados.
 */
function whereApuntaAlUsuario(where, col) {
  if (partirTopLevel(where, /^AND\b/i).length > 1) return false;
  const terminos = partirTopLevel(where, /^OR\b/i);
  const re = new RegExp('^' + col + '\\s*=\\s*p_usuario_id$', 'i');
  return terminos.some((t) => re.test(t.replace(/\s+/g, ' ').trim())) && terminos.every(terminoAcotado);
}

/**
 * Compara el cuerpo de `borrar_cuenta_total` contra el inventario. Pura.
 * @returns {string[]} los problemas; vacío = el cuerpo hace lo que la lista dice.
 */
export function verificarCuerpoBorrado(cuerpo, inventario = INVENTARIO) {
  const problemas = [];
  if (!cuerpo) return ['no hay cuerpo que verificar'];
  const sents = sentenciasIncondicionales(cuerpo);
  problemas.push(...sents.anomalias);
  if (!sents.some((s) => /^RETURN\b/i.test(s))) problemas.push('no encontré el RETURN final a nivel superior: el parser dejó de entender el cuerpo');
  for (const [ref, [, clase]] of Object.entries(inventario)) {
    if (clase !== 'borra') continue;
    const [tabla, col] = ref.split('.');
    const del = new RegExp('^DELETE FROM public\\.' + tabla + ' WHERE (.+)$', 'i');
    const setNull = new RegExp('^UPDATE public\\.' + tabla + ' SET ' + col + ' = NULL WHERE (.+)$', 'i');
    const ok = sents.some((s) => {
      const m = s.match(del) || s.match(setNull);
      return m && whereApuntaAlUsuario(m[1], col);
    });
    if (!ok) problemas.push(ref + ' está clasificada "borra" y ninguna sentencia incondicional la vacía por ' + col + ' = p_usuario_id');
  }
  const sinTextos = lexear(cuerpo, true);
  for (const [ref, [, clase]] of Object.entries(inventario)) {
    if (clase !== 'borra') continue;
    const tabla = ref.split('.')[0];
    if (new RegExp('\\bINSERT\\s+INTO\\s+(?:public\\.)?' + tabla + '\\b', 'i').test(sinTextos)) {
      problemas.push(ref + ' está clasificada "borra" y el cuerpo le INSERTA filas: lo que se borró vuelve a nacer');
    }
  }
  const sqlLimpio = lexear(cuerpo, false);
  const m = sqlLimpio.match(/CONTINUE WHEN \(r\.tabla \|\| '\.' \|\| r\.col\) IN \(([^)]*)\)/i);
  if (!m) problemas.push('no encontré la allowlist del residual');
  else {
    const allow = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
    const conserva = Object.entries(inventario).filter(([, [, k]]) => k === 'conserva').map(([r]) => r);
    for (const r of conserva) if (!allow.includes(r)) problemas.push(r + ' está clasificada "conserva" y no está en la allowlist del residual');
    for (const r of allow) if (!conserva.includes(r)) problemas.push(r + ' está en la allowlist del residual y no está clasificada "conserva": el residual no la vería');
  }
  return problemas;
}
