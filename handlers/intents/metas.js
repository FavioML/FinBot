const log = require('../../lib/logger');
const { generarCodigoInvitacion, ALFABETO_META } = require('../../lib/codigos-seguros');
// `parseFloat` + `> 0` no ve Infinity ni tiene techo, y `monto_objetivo` es el
// denominador de la barra de progreso y de la cuota mensual.
const { validarMonto } = require('../../lib/validators');
const { verificarEscritura, entro } = require('../../helpers/escritura-verificada');
const { hoyPeru } = require('../../lib/dates');
const { WEBAPP_URL } = require('../../lib/constants');
const { calcularCuotaDiaria, diasHastaInclusive } = require('../../services/metas');
const { resolverNombre, mensajeNoResuelto, mensajeHomonimas, PALABRAS_DEL_DOMINIO } = require('../../lib/resolver-nombre');
const { direccionDelAbono } = require('../../lib/abono-meta');

// El schema del tool pide YYYY-MM-DD, pero nadie lo normalizaba: "2026-10-31T00:00:00" o
// "2026-9-30" daban NaN en las cuotas, "31/10/2026" reventaba el insert en la columna date, y
// "01/12/2026" (DD/MM) se leía como fecha pasada al compararla como string. Devuelve la fecha
// ISO o null si no se puede leer sin adivinar (incluye fechas imposibles como 31/02).
function normalizarFechaLimite(f) {
  const s = String(f || '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/);
  let y, mo, d;
  if (m) [, y, mo, d] = m;
  else if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) [, d, mo, y] = m;
  else return null;
  const iso = y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  const dt = new Date(iso + 'T12:00:00Z');
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

// La cuota mensual sola no contesta lo que la gente pregunta después ("¿y por día?").
function lineaCuotas(objetivo, actual, fechaLimite, cuotaMensual) {
  if (!cuotaMensual) return '';
  const diaria = calcularCuotaDiaria(objetivo, actual, fechaLimite);
  // A menos de un mes, la mensual sale del piso de medio mes de `calcularCuotaMensual` y puede
  // ser el DOBLE del objetivo, con la diaria al lado diciendo otra cosa ("S/2000/mes (≈ S/91 por
  // día)" para 1000 en 10 días). Ahí la única cifra verdadera es la diaria. "Un mes" es hasta
  // 31 días de calendario Lima: con `< 30` y el redondeo hacia arriba, una meta a 29 días salía
  // "S/3092/mes" para un objetivo de S/3000.
  if (fechaLimite && diaria && diasHastaInclusive(fechaLimite) <= 31) return '\n💰 Cuota: S/ ' + diaria + ' por día';
  return '\n💰 Cuota mensual: S/ ' + cuotaMensual.toFixed(0) + '/mes' + (diaria ? ' (≈ S/ ' + diaria + ' por día)' : '');
}

// `viable: null` = sin historial para opinar, y no es ni un ✅ ni un ⚠️.
function iconoViabilidad(v) {
  return v.viable === null ? 'ℹ️' : v.viable ? '✅' : '⚠️';
}

// Qué meta nombra la persona (lib/resolver-nombre.js, 02-oct-2026). Antes cada caso caía a
// `metas[0]` cuando el nombre no coincidía: "elimina la meta moto", con Laptop y Viaje Cusco,
// borraba Laptop. Ahora un nombre que no coincide no escribe, varios que coinciden preguntan, y sin
// nombre con varias metas se pregunta. Devuelve `{ meta }` o `{ respuesta }` (lo que se le contesta).
function elegirMeta(metas, nombre) {
  const res = resolverNombre(nombre, metas, { nombreDe: (m) => m.nombre, ignorar: PALABRAS_DEL_DOMINIO.meta });
  if (res.estado === 'uno' && res.filas.length > 1) return { respuesta: mensajeHomonimas(res) };
  if (res.estado === 'uno') return { meta: res.filas[0] };
  if (res.estado === 'sin_nombre' && metas.length === 1) return { meta: metas[0] };
  return { respuesta: mensajeNoResuelto(res, { ninguna: 'ninguna meta', cosas: 'metas', dicho: nombre, nombreDe: (m) => m.nombre }) };
}

module.exports = {
  intents: ['ver_metas', 'crear_meta', 'editar_meta', 'eliminar_meta', 'abonar_meta', 'compartir_meta', 'viabilidad_plan', 'abandonar_plan', 'sugerir_recortes'],
  async handle({ intencion, msg, datos, usuario, from, ctx }) {
    const {
      supabase, barraProgreso, formatFecha, calcularRitmoAhorro,
      abonarMetaService, registrarLogro, verificarRachaAportes
    } = ctx;

    switch (intencion) {

      case 'ver_metas': {
        try {
          const { data: metas, error: errMetasVer } = await supabase.from('metas_ahorro').select('*').eq('usuario_id', usuario.id).order('created_at', { ascending: false });
          if (errMetasVer) {
            log.warn({ tag: 'LECTURA_CAIDA', intencion, usuarioId: usuario.id, err: errMetasVer.message }, 'ver_metas: no se pudo leer metas_ahorro');
            throw errMetasVer;
          }
          if (!metas || metas.length === 0) return '🎯 No tienes planes de ahorro.\n\n_Crea uno: "quiero ahorrar S/5000 para julio"_';
          let msgMetas = '🎯 *Tus planes de ahorro*\n\n';
          metas.forEach(m => {
            const status = m.status || (m.completada ? 'completed' : 'active');
            const statusIcon = status === 'completed' ? '✅ ' : status === 'abandoned' ? '🚫 ' : '';
            const pctM = m.monto_objetivo > 0 ? ((m.monto_actual / m.monto_objetivo) * 100).toFixed(0) : 0;
            const barra = barraProgreso(parseFloat(pctM));
            msgMetas += statusIcon + '*' + m.nombre + '*' + (m.icono ? ' ' + m.icono : '') + '\n' + barra + '\nS/ ' + parseFloat(m.monto_actual || 0).toFixed(2) + ' / S/ ' + parseFloat(m.monto_objetivo).toFixed(2);
            if (m.fecha_limite) {
              msgMetas += ' · Meta: ' + formatFecha(m.fecha_limite);
              if (status === 'active') {
                if (m.monthly_quota) {
                  msgMetas += '\n💰 Cuota: S/ ' + parseFloat(m.monthly_quota).toFixed(0) + '/mes';
                }
                const ritmo = calcularRitmoAhorro(m);
                if (ritmo.montoMensual !== null && ritmo.montoMensual > 0) {
                  msgMetas += '\n📊 Ritmo: S/ ' + ritmo.montoMensual.toFixed(0) + '/mes ' + (ritmo.enRitmo ? '✅' : '⚠️');
                }
              }
            }
            msgMetas += '\n\n';
          });
          msgMetas += '_Abona: "ahorré 200 para [nombre]"_\n_Dashboard: ' + WEBAPP_URL + '/dashboard/planes_';
          return msgMetas;
        } catch(e) {
          log.error({ tag: 'METAS', err: e.message }, 'Error consultando metas');
          return 'No pude consultar tus metas. Intenta de nuevo.';
        }
      }

      case 'crear_meta': {
        try {
          const { checkProLimit } = require('../../helpers/pro-wall');
          const { calcularCuotaMensual, analizarViabilidad } = require('../../services/metas');

          const nombreMeta = datos.nombre || 'Mi meta';
          const montoMeta = validarMonto(datos.monto);
          if (montoMeta === null) return 'Dime cuánto quieres ahorrar. Ej: _"quiero ahorrar S/5000 para julio"_.';
          const fechaCruda = datos.fecha_limite || null;
          const fechaLimMeta = fechaCruda ? normalizarFechaLimite(fechaCruda) : null;
          if (fechaCruda && !fechaLimMeta) {
            return 'No entendí la fecha. ¿Para cuándo quieres juntar los S/ ' + montoMeta.toFixed(0) + '? Ej: _"para el 31 de diciembre"_.';
          }
          // Con una fecha pasada `calcularCuotaMensual` cae en su piso de medio mes y la cuota
          // sale al doble del objetivo. No hay plan que armar ahí: se pide la fecha. Se compara
          // YA normalizada: como string, "01/12/2026" < "2026-09-14" daba true.
          if (fechaLimMeta && fechaLimMeta < hoyPeru()) {
            return 'Esa fecha ya pasó. ¿Para cuándo quieres juntar los S/ ' + montoMeta.toFixed(0) + '? Ej: _"para diciembre"_.';
          }

          // Enforce maxMetas for free users (only on new creation)
          // `head: true` devuelve `data: null` POR CONTRATO y el conteo en `count`, así que el
          // `metasActivas.length` que había acá daba 0 SIEMPRE. No abría el muro —`maxMetas` es 0
          // en free (bloquea con cualquier conteo) e `Infinity` en premium (no bloquea nunca)—
          // pero el mensaje del muro RECITA el número, así que a un free con tres planes le decía
          // "Ya tienes 0 plan de ahorro activo". Anotado en docs/DEFECTOS.md.
          const { count: countActivasDb, error: errMetasActivas } = await supabase.from('metas_ahorro')
            .select('id', { count: 'exact', head: true })
            .eq('usuario_id', usuario.id).eq('completada', false);
          // **Esta lectura INFORMA, no ramifica, así que NO corta** — y la primera versión de
          // 9B-quater la hacía cortar. Lo encontró la revisión adversarial: con `maxMetas` en 0
          // (el muro bloquea con cualquier conteo) o `Infinity` (Pro no se bloquea nunca), el
          // veredicto es el MISMO se haya podido contar o no. Un `throw` acá le costaba el plan
          // a un Pro por una consulta que no cambiaba nada, y encima era una regresión: antes
          // del arreglo ese fallo dejaba crear el plan.
          if (errMetasActivas) {
            log.warn({ tag: 'LECTURA_CAIDA', intencion, usuarioId: usuario.id, err: errMetasActivas.message }, 'crear_meta: no se pudo contar los planes activos');
          }
          const countActivas = countActivasDb || 0;
          const limitCheck = checkProLimit(usuario, 'maxMetas', countActivas);
          // La única forma en que este conteo SÍ decidiría es una cuota finita mayor que cero, y
          // ahí un 0 por defecto abre el muro. No es hipotético de adorno: es la línea que
          // separa "no ramifica" de "ramifica", y se ejercita poniéndole una cuota al plan.
          if (errMetasActivas && Number.isFinite(limitCheck.limit) && limitCheck.limit > 0) {
            return 'No pude crear el plan. Intenta de nuevo.';
          }
          if (limitCheck.blocked) {
            // El número sólo es el MOTIVO si hay cuota. Con `maxMetas: 0` el motivo es el plan, y
            // "Ya tienes 0 plan de ahorro activo" no explicaba nada — era lo que salía siempre,
            // porque `head: true` deja `data` en null y el `.length` de antes daba 0 SIEMPRE.
            if (!Number.isFinite(limitCheck.limit) || limitCheck.limit === 0) {
              return '🎯 Los planes de ahorro son de *Neto Pro*.\n\n_Escribe "ver premium" para más info._';
            }
            return '🎯 Ya tienes ' + countActivas + (countActivas === 1 ? ' plan de ahorro activo' : ' planes de ahorro activos') + ' (máximo ' + limitCheck.limit + ').\n\n_Con *Neto Pro* puedes crear planes ilimitados._\nEscribe "ver premium" para más info.';
          }

          // Idempotencia. La pregunta que sigue a crear un plan ("¿y cuánto necesitaría ahorrar
          // por día?") vuelve al clasificador con el plan en el historial, y gpt-4o-mini la
          // mandaba otra vez a `crear_meta` con los mismos datos: DOS filas idénticas en
          // `metas_ahorro` y el mismo mensaje repetido (2a917ac4, 27-ago-2026, 76 s entre una y
          // otra). El mismo plan pedido hace minutos no es un plan nuevo: se contesta sobre el
          // que ya existe, con la cuota por día, que era lo que se había preguntado.
          //
          // Esta lectura INFORMA: si cae, se sigue creando como antes (log y adelante). Un plan
          // duplicado es menos malo que negarle el plan a alguien por una consulta accesoria.
          const desdeDup = new Date(Date.now() - 10 * 60 * 1000).toISOString();
          let qDup = supabase.from('metas_ahorro')
            .select('nombre, monto_objetivo, monto_actual, fecha_limite, monthly_quota')
            .eq('usuario_id', usuario.id).eq('nombre', nombreMeta).eq('monto_objetivo', montoMeta)
            // Solo un plan VIVO es el duplicado: quien abandona uno y lo vuelve a crear igual a
            // los cinco minutos recibía "Ese plan ya lo tienes" sobre el abandonado.
            .eq('status', 'active')
            .gte('created_at', desdeDup);
          qDup = fechaLimMeta ? qDup.eq('fecha_limite', fechaLimMeta) : qDup.is('fecha_limite', null);
          const { data: metaDup, error: errDup } = await qDup.limit(1);
          if (errDup) {
            log.warn({ tag: 'LECTURA_CAIDA', intencion, usuarioId: usuario.id, err: errDup.message }, 'crear_meta: no se pudo buscar el mismo plan recién creado; se crea igual');
          } else if (metaDup && metaDup.length > 0) {
            const m = metaDup[0];
            const objetivoM = parseFloat(m.monto_objetivo);
            const actualM = parseFloat(m.monto_actual || 0);
            const cuotaM = m.monthly_quota ? parseFloat(m.monthly_quota) : calcularCuotaMensual(objetivoM, actualM, m.fecha_limite);
            return '🎯 Ese plan ya lo tienes: *' + m.nombre + '*, S/ ' + objetivoM.toFixed(2)
              + (m.fecha_limite ? ' para el ' + formatFecha(m.fecha_limite) : '') + '.'
              + lineaCuotas(objetivoM, actualM, m.fecha_limite, cuotaM)
              + '\n\n_Actualiza tu progreso en ' + WEBAPP_URL + '/dashboard/planes_';
          }

          // Calculate monthly quota if deadline exists
          const monthlyQuota = fechaLimMeta ? calcularCuotaMensual(montoMeta, 0, fechaLimMeta) : null;

          // Sin fila no hay plan, y todo lo que sigue —la cuota, el análisis de viabilidad, el
          // link al dashboard— describe algo que no existe. Se corta ANTES de armar nada: el
          // análisis de viabilidad es una consulta más sobre las transacciones del mes, y
          // gastarla para adornar un plan que no entró es puro costo.
          const vCrear = await verificarEscritura(
            supabase.from('metas_ahorro').insert({
              usuario_id: usuario.id, nombre: nombreMeta, monto_objetivo: montoMeta,
              monto_actual: 0, fecha_limite: fechaLimMeta, status: 'active',
              monthly_quota: monthlyQuota,
            }).select('id'),
            { sitio: 'crear_meta', userId: usuario.id, campos: ['nombre', 'monto_objetivo'] });
          if (!entro(vCrear)) {
            return 'No pude crear el plan. Intenta de nuevo.';
          }

          let resp = '✅ Plan de ahorro creado!\n\n🎯 *' + nombreMeta + '*\nObjetivo: S/ ' + montoMeta.toFixed(2);
          if (fechaLimMeta) resp += '\nFecha: ' + formatFecha(fechaLimMeta);
          resp += lineaCuotas(montoMeta, 0, fechaLimMeta, monthlyQuota);

          // Viability analysis for Pro users
          if (monthlyQuota && usuario.plan === 'premium') {
            try {
              const viability = await analizarViabilidad(usuario.id, monthlyQuota, { restante: montoMeta });
              resp += '\n\n' + iconoViabilidad(viability) + ' ' + viability.mensaje;
            } catch (e) { /* silent — non-critical */ }
          }

          resp += '\n\n_Actualiza tu progreso en ' + WEBAPP_URL + '/dashboard/planes_';
          return resp;
        } catch(e) {
          log.error({ tag: 'CREAR_META', err: e.message }, 'Error creando meta');
          return 'No pude crear el plan. Intenta de nuevo.';
        }
      }

      case 'editar_meta': {
        try {
          const { data: metasEdit, error: errMetasEdit } = await supabase.from('metas_ahorro').select('*')
            .eq('usuario_id', usuario.id).order('created_at', { ascending: false });
          if (errMetasEdit) {
            log.warn({ tag: 'LECTURA_CAIDA', intencion, usuarioId: usuario.id, err: errMetasEdit.message }, 'editar_meta: no se pudo leer metas_ahorro');
            throw errMetasEdit;
          }
          if (!metasEdit || !metasEdit.length) return 'No tienes metas de ahorro. Crea una con _"quiero ahorrar S/2000 para julio"_.';
          const elegidaEdit = elegirMeta(metasEdit, datos.nombre);
          if (elegidaEdit.respuesta) return elegidaEdit.respuesta;
          const metaTarget = elegidaEdit.meta;
          const updates = {};
          // Era `parseFloat` crudo: "sube mi meta a muchísimo" escribía NaN en
          // `monto_objetivo` (→ null en la columna) y la barra de progreso quedaba
          // dividiendo por eso. Es el gemelo por WhatsApp del `goals PUT` que la
          // webapp ya cerró y que qa-money-edge vigila.
          if (datos.monto_nuevo) {
            const nuevoObjetivo = validarMonto(datos.monto_nuevo);
            if (nuevoObjetivo === null) return 'Ese monto no me cuadra. Dime algo como _"sube mi meta a 3000"_.';
            updates.monto_objetivo = nuevoObjetivo;
          }
          if (datos.fecha_nueva) updates.fecha_limite = datos.fecha_nueva;
          if (Object.keys(updates).length === 0) return 'Dime qué quieres cambiar. Ej: _"sube mi meta a 3000"_ o _"cambia la fecha al 30 de junio"_.';
          // Los DOS desenlaces malos se separan acá, y no es cosmético: el mensaje que sigue
          // RECITA los valores nuevos (`updates.monto_objetivo`, `updates.fecha_limite`), o sea
          // que sobre un update que no entró le lee a la persona un estado inventado desde el
          // objeto en memoria. "Se cayó" invita a reintentar y funciona; "esa meta ya no está"
          // (0 filas: alguien la borró entre la lectura de arriba y este update) no, y mandar a
          // reintentar ahí es mandar a chocar contra la misma pared.
          const vEdit = await verificarEscritura(
            supabase.from('metas_ahorro').update(updates).eq('id', metaTarget.id).select('id'),
            { sitio: 'editar_meta', userId: usuario.id, campos: Object.keys(updates) });
          if (vEdit === 'sin_fila') {
            return 'La meta *' + metaTarget.nombre + '* ya no está, así que no hay nada que cambiarle.\n\n_Mira las que tienes con "mis metas"._';
          }
          if (!entro(vEdit)) {
            return 'No pude editar la meta. Intenta de nuevo.';
          }
          const montoObj = updates.monto_objetivo || metaTarget.monto_objetivo;
          return '✅ Meta *' + metaTarget.nombre + '* actualizada.\n\n🎯 Objetivo: S/ ' + parseFloat(montoObj).toFixed(0) + '\n📅 Fecha límite: ' + (updates.fecha_limite || metaTarget.fecha_limite || 'Sin fecha') + '\n💰 Ahorrado: S/ ' + parseFloat(metaTarget.monto_actual || 0).toFixed(0);
        } catch(e) {
          log.error({ tag: 'EDIT_META', err: e.message }, 'Error editar meta');
          return 'No pude editar la meta. Intenta de nuevo.';
        }
      }

      case 'eliminar_meta': {
        try {
          const { data: metasDel, error: errMetasDel } = await supabase.from('metas_ahorro').select('*')
            .eq('usuario_id', usuario.id).order('created_at', { ascending: false });
          if (errMetasDel) {
            log.warn({ tag: 'LECTURA_CAIDA', intencion, usuarioId: usuario.id, err: errMetasDel.message }, 'eliminar_meta: no se pudo leer metas_ahorro');
            throw errMetasDel;
          }
          if (!metasDel || !metasDel.length) return 'No tienes metas de ahorro para eliminar.';
          const elegidaDel = elegirMeta(metasDel, datos.nombre);
          if (elegidaDel.respuesta) return elegidaDel.respuesta;
          const metaDel = elegidaDel.meta;
          // Mismo criterio que los dos DELETE que cerró 9A: `intento(tabla, verbo)` dice que
          // hubo un delete, nunca sobre QUÉ, así que el `.select('id')` es lo que convierte
          // "afectó 0 filas" en un desenlace propio. Acá cero filas es benigno —la meta ya no
          // está, que es lo que la persona pidió— pero el mensaje de éxito recita el ahorrado y
          // el objetivo desde la fila en memoria, y afirmar esas cifras sobre algo que otro
          // borró es inventar un recibo.
          const vDel = await verificarEscritura(
            supabase.from('metas_ahorro').delete().eq('id', metaDel.id).select('id'),
            { sitio: 'eliminar_meta', userId: usuario.id, campos: ['id'] });
          if (vDel === 'sin_fila') {
            return 'La meta *' + metaDel.nombre + '* ya no está.\n\n_Mira las que te quedan con "mis metas"._';
          }
          if (!entro(vDel)) {
            return 'No pude eliminar la meta. Intenta de nuevo.';
          }
          return '✅ Eliminé la meta *' + metaDel.nombre + '* (S/ ' + parseFloat(metaDel.monto_actual || 0).toFixed(0) + ' de S/ ' + parseFloat(metaDel.monto_objetivo).toFixed(0) + ').\n\n_Puedes crear otra cuando quieras._';
        } catch(e) {
          log.error({ tag: 'DEL_META', err: e.message }, 'Error eliminar meta');
          return 'No pude eliminar la meta. Intenta de nuevo.';
        }
      }

      case 'abonar_meta': {
        try {
          // Aporte o retiro lo dice el TEXTO, en forma cerrada; con un verbo de retiro fuera de ella se
          // pregunta y no se escribe (`direccionDelAbono`, lib/abono-meta.js, 15-dic-2026). Va antes del
          // monto: el clasificador manda el retiro en negativo y la guarda lo borra.
          const direccion = direccionDelAbono(msg);
          if (direccion.tipo === 'duda') {
            return '¿Sacaste plata de la meta o le abonaste? Escríbemelo así, para no equivocarme:\n_"saqué 100 de la meta viaje"_\n_"aboné 100 a la meta viaje"_';
          }
          const esRetiro = direccion.tipo === 'retiro';
          // `parseFloat` + `> 0` dejaba entrar Infinity y todo lo que supere el techo.
          const montoAbono = validarMonto(datos.monto);
          if (montoAbono === null) {
            return esRetiro ? 'Dime cuánto sacaste. Ej: _"saqué 100 de la meta viaje"_.' : 'Dime cuánto quieres abonar. Ej: _"aboné 500 a mi meta"_.';
          }
          const nombreMeta = datos.nombre_meta || datos.nombre || null;
          const resultado = await abonarMetaService(usuario.id, nombreMeta, montoAbono, esRetiro ? 'retiro' : 'aporte', datos.nota || null);
          if (!resultado) return 'No tienes metas de ahorro activas. Crea una con _"quiero ahorrar S/2000 para julio"_.';
          // `{error:'invalid_amount'}` es un objeto TRUTHY: el `if (!resultado)` de
          // arriba no lo atrapa, así que sin esta línea el flujo seguía y reventaba en
          // `parseFloat(meta.monto_actual)` con `meta === undefined` — TypeError, catch
          // genérico y un "no pude registrar el abono" que no dice cuál es el problema.
          // La rama existía antes; validar en el servicio la volvió alcanzable.
          if (resultado.error === 'invalid_amount') return 'Ese monto no me cuadra. Dime algo como _"aboné 500 a mi meta"_.';
          if (resultado.error === 'meta_no_resuelta') return resultado.mensaje;
          const { meta, completada, porcentaje, milestone } = resultado;
          const nuevoActual = parseFloat(meta.monto_actual || 0);
          const objetivo = parseFloat(meta.monto_objetivo);
          const faltante = Math.max(0, objetivo - nuevoActual);

          let respMeta = '';
          if (esRetiro) {
            respMeta = '📤 *Retiro registrado*\n\n🎯 ' + meta.nombre + '\n💰 S/ ' + nuevoActual.toFixed(0) + ' de S/ ' + objetivo.toFixed(0) + ' (' + porcentaje + '%)';
          } else if (completada) {
            respMeta = '🎉 *¡META CUMPLIDA!*\n\n🎯 ' + meta.nombre + '\n💰 S/ ' + nuevoActual.toFixed(0) + ' de S/ ' + objetivo.toFixed(0) + ' (100%)\n\n¡Felicitaciones! Lograste tu meta. 🏆';
            try { await registrarLogro(usuario.id, 'meta_cumplida', meta.id); } catch(e) { /* silent */ }
          } else {
            respMeta = '✅ *Abono registrado*\n\n🎯 ' + meta.nombre + '\n💰 S/ ' + nuevoActual.toFixed(0) + ' de S/ ' + objetivo.toFixed(0) + ' (' + porcentaje + '%)\n_Te falta S/ ' + faltante.toFixed(0) + '._';
          }

          // Ritmo de ahorro si hay fecha límite
          if (meta.fecha_limite && !completada && !esRetiro) {
            const ritmo = calcularRitmoAhorro(meta);
            if (ritmo.montoMensual !== null && ritmo.montoMensual > 0) {
              respMeta += '\n📊 Necesitas S/ ' + ritmo.montoMensual.toFixed(0) + '/mes para llegar a tiempo ' + (ritmo.enRitmo ? '✅' : '⚠️');
            }
          }

          // Milestones (gamificación)
          if (milestone && milestone !== 100) {
            respMeta += '\n\n🏅 *¡Llegaste al ' + milestone + '%!* Sigue así.';
            try { await registrarLogro(usuario.id, 'milestone_' + milestone, meta.id); } catch(e) { /* silent */ }
          }

          // Racha
          try {
            const racha = await verificarRachaAportes(usuario.id, meta.id);
            if (racha >= 3) {
              respMeta += '\n🔥 Racha: ' + racha + ' semanas seguidas ahorrando!';
              if (racha % 3 === 0) { try { await registrarLogro(usuario.id, 'racha_' + racha, meta.id, { semanas: racha }); } catch(e) { /* silent */ } }
            }
          } catch(e) { /* silent */ }

          return respMeta;
        } catch(e) {
          log.error({ tag: 'ABONAR_META', err: e.message }, 'Error abonar meta');
          return 'No pude registrar el abono. Intenta de nuevo.';
        }
      }

      case 'compartir_meta': {
        try {
          // Find an active goal to share
          const { data: metasComp, error: errMetasComp } = await supabase
            .from('metas_ahorro')
            .select('id, nombre, icono, monto_objetivo, monto_actual, invite_code, colaborativa')
            .eq('usuario_id', usuario.id)
            .eq('completada', false)
            .order('created_at', { ascending: false });
          if (errMetasComp) {
            log.warn({ tag: 'LECTURA_CAIDA', intencion, usuarioId: usuario.id, err: errMetasComp.message }, 'compartir_meta: no se pudo leer metas_ahorro');
            throw errMetasComp;
          }
          if (!metasComp || metasComp.length === 0) return 'No tienes metas activas. Crea una primero: _"quiero ahorrar 3000 para un viaje"_';
          // El nombre sale del mensaje ("comparte mi meta viaje con Ana" → "viaje"): lo que sigue a
          // "con", "para" o "a" es a quién, no qué. Antes se buscaba "viaje con ana" entero, no
          // coincidía con nada y se compartía la más reciente.
          const mNombre = msg.match(/(?:meta|ahorro)\s+(?:de\s+)?(?:mi\s+)?(.+)/i);
          const nombreComp = mNombre ? mNombre[1].split(/(?:^|\s+)(?:con|para|a|y)\s+/i)[0].trim() : null;
          const elegidaComp = elegirMeta(metasComp, nombreComp || null);
          if (elegidaComp.respuesta) return elegidaComp.respuesta;
          const targetMeta = elegidaComp.meta;
          // Generate invite code if not exists
          let inviteCode = targetMeta.invite_code;
          if (!inviteCode) {
            // Fuente criptografica: el codigo ES la credencial para entrar a la meta de
            // otro. Salia de Math.random(), igual que el espejo de la webapp antes de S4.
            inviteCode = generarCodigoInvitacion(ALFABETO_META, 8);
            // El error del update NO se puede descartar: si falla, el `invite_code` no
            // queda en la base y `colaborativa` sigue en false, pero abajo igual se arma
            // el link — o sea que el usuario reparte una URL permanentemente muerta y
            // nadie se entera. Es la clase `error-no-leido` de docs/DEFECTOS.md.
            const { error: errCodigo } = await supabase.from('metas_ahorro')
              .update({ invite_code: inviteCode, colaborativa: true }).eq('id', targetMeta.id);
            if (errCodigo) throw new Error('No se pudo guardar el código de invitación: ' + errCodigo.message);
            // Ensure creator is in meta_participantes
            const { error: errParticipante } = await supabase.from('meta_participantes')
              .upsert({ meta_id: targetMeta.id, usuario_id: usuario.id, rol: 'creador' }, { onConflict: 'meta_id,usuario_id' });
            if (errParticipante) throw new Error('No se pudo registrar al creador en la meta: ' + errParticipante.message);
          }
          const link = 'https://app.neto.pe/join/meta/' + inviteCode;
          const pct = targetMeta.monto_objetivo > 0 ? Math.round((targetMeta.monto_actual / targetMeta.monto_objetivo) * 100) : 0;
          return '👥 *Meta colaborativa activada*\n\n' + (targetMeta.icono || '🎯') + ' ' + targetMeta.nombre + '\n📊 Progreso: ' + pct + '%\n\n🔗 *Link de invitación:*\n' + link + '\n\n_Comparte este link con quien quieras que aporte a tu meta._';
        } catch(e) {
          log.error({ tag: 'COMPARTIR_META', err: e.message }, 'Error compartir meta');
          return 'No pude generar el link. Intenta de nuevo.';
        }
      }

      case 'viabilidad_plan': {
        try {
          const { checkProWall } = require('../../helpers/pro-wall');
          const wall = checkProWall(usuario, 'metasViability');
          if (wall.blocked) return '🔒 El análisis de viabilidad está disponible con *Neto Pro*.\n\n_Escribe "ver premium" para más info._';

          const { analizarViabilidad, calcularCuotaMensual } = require('../../services/metas');
          const { data: metas, error: errMetasViab } = await supabase.from('metas_ahorro').select('*')
            .eq('usuario_id', usuario.id).eq('completada', false).order('created_at', { ascending: false });
          if (errMetasViab) {
            log.warn({ tag: 'LECTURA_CAIDA', intencion, usuarioId: usuario.id, err: errMetasViab.message }, 'viabilidad_plan: no se pudo leer metas_ahorro');
            throw errMetasViab;
          }
          if (!metas || metas.length === 0) return 'No tienes planes de ahorro activos.';

          const elegida = elegirMeta(metas, datos.nombre);
          if (elegida.respuesta) return elegida.respuesta;
          const meta = elegida.meta;

          const cuota = meta.monthly_quota ? parseFloat(meta.monthly_quota)
            : calcularCuotaMensual(parseFloat(meta.monto_objetivo), parseFloat(meta.monto_actual || 0), meta.fecha_limite);
          if (!cuota) return '📊 *' + meta.nombre + '* no tiene fecha límite. Agrega una para analizar viabilidad.';

          const restanteVp = Math.max(0, parseFloat(meta.monto_objetivo) - parseFloat(meta.monto_actual || 0));
          const viability = await analizarViabilidad(usuario.id, cuota, { restante: restanteVp });
          // Sin historial no hay margen que mostrar: "Margen libre: S/ null" o un S/0 inventado
          // serían justo la afirmación que `analizarViabilidad` se niega a hacer.
          return '📊 *Viabilidad: ' + meta.nombre + '*\n\n' +
            '💰 Cuota mensual: S/ ' + cuota.toFixed(0) + '\n' +
            (viability.sinHistorial ? '' : '📈 Margen libre del mes pasado: S/ ' + viability.margenLibre + '\n') + '\n' +
            iconoViabilidad(viability) + ' ' + viability.mensaje;
        } catch (e) {
          log.error({ tag: 'VIABILIDAD', err: e.message }, 'Error análisis viabilidad');
          return 'No pude analizar la viabilidad. Intenta de nuevo.';
        }
      }

      case 'abandonar_plan': {
        try {
          const { abandonarPlan } = require('../../services/metas');
          const { data: metas, error: errMetasAband } = await supabase.from('metas_ahorro').select('*')
            .eq('usuario_id', usuario.id).eq('completada', false).order('created_at', { ascending: false });
          if (errMetasAband) {
            log.warn({ tag: 'LECTURA_CAIDA', intencion, usuarioId: usuario.id, err: errMetasAband.message }, 'abandonar_plan: no se pudo leer metas_ahorro');
            throw errMetasAband;
          }
          if (!metas || metas.length === 0) return 'No tienes planes de ahorro activos.';

          const elegida = elegirMeta(metas, datos.nombre);
          if (elegida.respuesta) return elegida.respuesta;
          const meta = elegida.meta;

          const result = await abandonarPlan(usuario.id, meta.id);
          if (!result) return 'No pude abandonar el plan. Intenta de nuevo.';

          const ahorrado = parseFloat(meta.monto_actual || 0);
          return '🚫 Plan *' + meta.nombre + '* marcado como abandonado.\n\n' +
            (ahorrado > 0 ? '💰 Habías ahorrado S/ ' + ahorrado.toFixed(0) + '. Ese dinero sigue siendo tuyo.\n\n' : '') +
            '_Puedes crear un nuevo plan cuando quieras._';
        } catch (e) {
          log.error({ tag: 'ABANDONAR', err: e.message }, 'Error abandonar plan');
          return 'No pude procesar tu solicitud. Intenta de nuevo.';
        }
      }

      case 'sugerir_recortes': {
        try {
          const { checkProWall } = require('../../helpers/pro-wall');
          const wall = checkProWall(usuario, 'metasCuts');
          if (wall.blocked) return '🔒 Las sugerencias de recorte están disponibles con *Neto Pro*.\n\n_Escribe "ver premium" para más info._';

          const { sugerirRecortes, calcularCuotaMensual } = require('../../services/metas');
          const { data: metas, error: errMetasRec } = await supabase.from('metas_ahorro').select('*')
            .eq('usuario_id', usuario.id).eq('completada', false).order('created_at', { ascending: false });
          if (errMetasRec) {
            log.warn({ tag: 'LECTURA_CAIDA', intencion, usuarioId: usuario.id, err: errMetasRec.message }, 'sugerir_recortes: no se pudo leer metas_ahorro');
            throw errMetasRec;
          }
          if (!metas || metas.length === 0) return 'No tienes planes de ahorro activos.';

          const elegida = elegirMeta(metas, datos.nombre);
          if (elegida.respuesta) return elegida.respuesta;
          const meta = elegida.meta;

          const cuota = meta.monthly_quota ? parseFloat(meta.monthly_quota)
            : calcularCuotaMensual(parseFloat(meta.monto_objetivo), parseFloat(meta.monto_actual || 0), meta.fecha_limite);
          if (!cuota) return 'Tu plan no tiene cuota mensual definida. Agrega una fecha límite para obtener sugerencias.';

          const recortes = await sugerirRecortes(usuario.id, cuota);
          if (!recortes || recortes.length === 0) return 'No encontré categorías donde sugerir recortes. ¡Parece que ya eres bastante eficiente! 💪';

          let resp = '✂️ *Sugerencias de recorte para ' + meta.nombre + '*\n(Cuota: S/ ' + cuota.toFixed(0) + '/mes)\n\n';
          recortes.forEach((r, i) => {
            resp += (i + 1) + '. *' + r.categoria + '*: gastas S/ ' + r.gastoActual.toFixed(0) + '/mes\n' +
              '   → Podrías reducir ~S/ ' + r.reduccionSugerida.toFixed(0) + '\n';
          });
          resp += '\n_Estas sugerencias son orientativas. Tú decides qué ajustar._';
          return resp;
        } catch (e) {
          log.error({ tag: 'RECORTES', err: e.message }, 'Error sugerir recortes');
          return 'No pude generar sugerencias. Intenta de nuevo.';
        }
      }

    }
  }
};
