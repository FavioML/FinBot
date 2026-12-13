# Neto QA E2E — autonomous authenticated harness

Drives a real Chromium session against **app.neto.pe** as the QA test user, with
**no email / magic link** involved. It logs in via the Supabase password grant,
forges the `@supabase/ssr` session cookie, and runs the authenticated dashboard
checks end to end.

## Why this exists

Magic-link verification is unreliable for automation: Gmail's link scanner
consumes the single-use `verify?token` link before it can be used (every fresh
link arrives `otp_expired`), and Supabase rate-limits OTP email (~3-4/hour on the
built-in SMTP). This harness sidesteps all of that.

## La barrera de datos (leer antes de escribir un harness nuevo)

Estos harness corren contra la Supabase de **producción** con la service key, que
ignora RLS. El 01-ago-2026 un usuario que paga apareció sin sus transacciones ni
sus deudas, y reconstruir qué había pasado costó un día entero de trabajo.

Por eso todo harness que toque la DB pasa por `lib/qa-guard.mjs`:

```js
// cliente compartido del backend (el que usan también los services que importes)
import { instalarGuard } from './lib/qa-guard.mjs';
const supabase = instalarGuard(require, path.join(appRoot, 'lib/db.js'));

// o, si el harness arma su propio cliente
import { clienteGuardado } from './lib/qa-guard.mjs';
const db = clienteGuardado(SUPA, SERVICE);
```

Las lecturas pasan libres. Un UPDATE o un DELETE tiene que estar fijado a un
usuario de la allowlist (los `NETO_QA_*_USUARIO_ID` de `qa.env`) o a una fila que
esta corrida creó o leyó bajo un filtro de usuario QA. Cualquier otra cosa aborta
con el detalle de lo que intentó tocar.

Casos que vas a necesitar:

- **Throwaway**: si lo creás con `insert` en `usuarios` con `is_test_user: true`,
  la barrera lo adopta sola y su limpieza funciona sin más.
- **Filas creadas por fuera del cliente** (por la API HTTP, típico en los harness
  de Espacios): registralas con `permitirFila(id)`.
- **Un usuario que ya existía**: `await permitirUsuarioDePrueba(id)`, que
  verifica `is_test_user` contra la DB antes de aceptarlo.

**No hay interruptor para apagarla**, y `tests/qa-guard.test.js` rompe el build si
un harness nuevo crea su propio cliente sin pasar por acá.

Lo que la barrera **no** cubre: Storage, el Admin API de Auth, y sobre todo el SQL
ad-hoc (editor del dashboard, MCP de Supabase), que no pasa por Node. Para eso
está el trigger de la migración 055, que deja en `borrados_auditoria` cada DELETE
sobre `transacciones`, `deudas` y `deuda_abonos` con la fila completa y de dónde
vino (`app_name=mgmt-api` es SQL a mano; `app_name=postgrest` con `req_path` es la
API). Si algo vuelve a desaparecer, empezá por ahí:

```sql
select borrado_at, tabla, usuario_id, contexto, fila
  from borrados_auditoria
 where usuario_id = '...'
 order by borrado_at desc;
```

## Setup (one time)

```bash
cd app/qa-e2e
npm install
npx playwright install chromium
```

Credentials are read from `~/.config/neto/qa.env` (see the
`reference_neto_qa_test_user` memory). Nothing secret is printed.

## Run

```bash
npm run dashboard      # or: node qa-login.mjs
```

Prints a JSON report and exits 0 when all critical checks pass, 1 otherwise.

## What it verifies

- Authenticated dashboard renders user data with **no `/onboarding` bounce**
  (regression guard for the `isRestoring`/`isPending` fix).
- **W4 persistence**: `localStorage['neto-rq']` is written and its `buster`
  equals the current auth user id (per-user cache isolation).
- **Logout privacy**: signing out fully removes `neto-rq` from localStorage
  (non-vacuous — it must have been present first) and clears the session cookie.
- Warm navigation timing (TTFB / domInteractive / load) for the static shell.
- Console error count.

## Focused harnesses

Same login pattern (password grant + forged cookie + Playwright), scoped to one page:

- `node qa-config-verify.mjs` — página **Configuración**: valida que "Ver planes
  y precios" enlace a `/dashboard/pro` (no a `/dashboard/planes`, que es metas),
  que el scroll-spy del índice resalte la sección clicada, y que
  `/api/categories` no devuelva raíces duplicadas. Deja `config-verify-shot.png`.

## Known limitation

The forged-cookie session hydrates the client's data queries only partially
(the `@supabase/ssr` client's token-refresh timing differs from a real login),
so the number of persisted queries varies (1–11) and the score KPI may not render
in every run. Full-data rendering (e.g. the score value) is verified separately
against a real magic-link session. The auth / persistence / logout-purge checks
above are reliable.

## Harnesses que NO corren en el canary (se corren a mano)

Los `.mjs` de esta carpeta no son todos iguales (no se escribe cuántos: ese número
envejece en cada sesión, que es justo lo que la ola 4 sacó de los CLAUDE.md). Los que corren solos están
declarados en `canary.harnesses` del `deploy-config.json` del webapp, y esa lista
es la fuente de verdad. El resto vive acá sin cablear a nada — no porque sobren,
sino porque su costo o su alcance no justifica correrlos todos los días.

El problema que esta tabla resuelve (Q6, auditoría CTO ola 4) es que estaban
**indocumentados**: un harness que nadie sabe que existe ni qué afirma es un
archivo muerto que igual hay que mantener, y la siguiente auditoría vuelve a
descubrirlo desde cero. Si agregás uno que no va al canary, agregá su fila.

> **La tabla cubría 7 de los ~50 que había (barrido del 09-ago-2026).** El resto
> estaba exactamente en el estado que este párrafo describe. Para recontar en vez de
> creerle a un número escrito acá:
>
> ```bash
> node -e "const fs=require('fs'),c=require('./webapp/.claude/deploy-config.json'),r=fs.readFileSync('qa-e2e/README.md','utf8'),k=new Set(c.canary.harnesses.map(h=>h.cmd.replace(/^node qa-e2e\//,'')));const f=fs.readdirSync('qa-e2e').filter(x=>x.endsWith('.mjs'));console.log('total',f.length,'canary',k.size,'huerfanos',f.filter(x=>!k.has(x)&&!r.includes(x)).length)"
> ```
>
> Si eso devuelve huérfanos > 0, alguien agregó un `.mjs` sin decidir dónde vive.

### El criterio: qué gana un lugar en el canary DIARIO

No es "el harness es bueno". Los de abajo son buenos y se quedan afuera. La pregunta
es **¿esto se puede romper sin que nadie haga un commit?** Un harness que solo falla
cuando tocás su código ya está cubierto por correrlo post-deploy, y el hook de
`git push` lo recuerda. Lo que justifica el costo diario es la deriva que ningún
diff muestra: una env var rotada en una sola plataforma, un dato que cruza un borde
de mes, un cron que deja de disparar.

Y lo descalifica: quemar cuota de OpenAI o un cupo de Google, escribir sobre
usuarios reales, o correr un cron **bulk** cuyo radio de daño dependa de qué haya en
producción esa mañana. Ese último es el motivo de que `qa-trial-gate.mjs` siga acá
abajo pese a cubrir el muro, que es de lo que se cobra: corre `checkTrialExpiry`, que
barre a todos los usuarios con el trial por vencer.

**Su pre-vuelo ya no es un reporte, es un gate (09-ago-2026).** Antes medía a cuánta
gente real alcanzaba el cron y solo lo imprimía (`check(..., true, ...)`, o sea que
pasaba siempre): la corrida seguía igual y le pasaba el cron por encima a quien
estuviera en la ventana. Un número medido y no accionado no es un control. Hoy, con
un solo usuario real ahí, el harness **no corre el cron** y sale exit 2 nombrando los
vencimientos. La seguridad pasó a ser estructural en vez de descansar en que la
barrera `qa-guard` abortara la escritura dentro del `try/catch` por usuario del cron,
que nunca se midió. El spy y la barrera siguen puestos como defensa en profundidad.

La ventana del pre-vuelo (`trial_vence <= hoy + AVISO_DIAS_ANTES`) es **superconjunto**
de las tres queries que el cron ejecuta de verdad (`= hoy+3`, `= hoy`, `< hoy`), así
que sobre-reporta y nunca sub-reporta. Sobre-reportar cuesta un exit 2 de más;
sub-reportar dejaría que el cron toque a alguien que el gate no contó.

**Y sin embargo sigue sin ir al canary, que es lo contrario de lo que decía acá.**
Esta sección afirmaba que arreglar el pre-vuelo era "el cambio que lo habilita". Se
midió al hacerlo y es falso: proyectando los vencimientos de los trials **activos de
hoy**, la ventana estaría ocupada **14 de los próximos 30 días**, y eso es cota
inferior porque no cuenta los trials que empiecen mañana. Un harness que sale exit 2
la mitad de las mañanas no es un canary, es ruido — y el propio SKILL.md del canary
dice que un exit 2 repetido hay que reportarlo como "lleva días sin poder opinar".
El gate lo volvió **seguro**, no diario. Para recontarlo cuando cambie la base:

```bash
node -e "require('dotenv/config');const{supabase}=require('./lib/db');const t=require('./lib/trial');const{hoyPeru,sumarDias}=require('./lib/dates');supabase.from('usuarios').select('is_test_user,trial_vence').eq('trial_estado','activo').then(({data})=>{const v=(data||[]).filter(u=>u.is_test_user!==true&&u.trial_vence).map(u=>u.trial_vence.slice(0,10));let o=0;for(let d=0;d<30;d++){const dia=sumarDias(hoyPeru(),d);if(v.filter(x=>x<=sumarDias(dia,t.AVISO_DIAS_ANTES)&&x>=dia).length)o++}console.log('ventana ocupada '+o+'/30 dias')})"
```

Lo que sí lo habilitaría es otra cosa: que `checkTrialExpiry` acepte un scope opcional
de usuario, como `obtenerDeudasProximasVencer` permite acotar en `qa-cron-deudas`. Eso
es tocar producción para hacer testeable el cron, y es una decisión aparte.

| Harness | Qué afirma | Cuándo correrlo |
|---|---|---|
| `qa-parity-allroutes.mjs free\|pro` | Barrido Free-vs-Pro sobre todas las rutas del dashboard: que el MURO esté donde tiene que estar, errores de consola, 4xx/5xx y a dónde redirige cada una. **Hasta el 23-ago-2026 solo imprimía** (terminaba en un `JSON.stringify` sin exit code, y un React #310 que mandaba `/dashboard/presupuestos` al error boundary estuvo **once días** en su salida sin que nadie lo viera), y **hasta el 26-ago sus dos únicas afirmaciones eran de AUSENCIA**: si el muro desaparecía para un free —la API deja de dar 402, el Paywall deja de renderizar— la página tenía MENOS errores y el barrido salía **más verde**, o sea que fallaba hacia la calma justo en la regresión que está parado para ver. Hoy afirma el muro POR RUTA y en las dos direcciones (presente en las de muro bajo free, ausente en las exentas y bajo pro) sobre dos señales del DOM: `[data-muro]`, que sale de la misma expresión que elige el render, y `[data-testid="paywall"]`, que dice que se pintó. Más: que nada quede renderizado DESPUÉS del muro (si no, `{estado === 'muro' && <Paywall />}{children}` pasaría verde con la página montada debajo) y que el 402 EXISTA, no solo que esté excusado. **El argumento es obligatorio y hay que correr los dos**: la dirección de presencia solo la ejercita `free`. El `ProGate` se afirma bajo `pro` (a un Pro pagado no se le cierra ninguna feature) y por testid, no por el copy. Piso de cobertura contra el **árbol** de `src/app/dashboard`, no contra su propia tabla: una ruta nueva sin clasificar es INCONCLUSO (exit 2), y `/dashboard/espacios/[id]` está declarada en `SIN_BARRER` con su motivo. Comprueba además que el fixture QA esté del lado que dice —el "QA Free" se auto-destruye con el trial— y que el usuario validado sea el mismo que se loguea. | Después de tocar gating, el muro, rutas nuevas, o el layout del dashboard |
| `qa-pro-features.mjs` | Importar un CSV por `/api/transactions/import` deja al heatmap "Actividad de gastos" renderizando para el Pro. Limpia sus filas (`E2E-IMPORT-TEST`) | Al tocar import o el heatmap |
| `qa-paginacion-transacciones.mjs` | Que las rutas que le ENTREGAN al usuario un archivo o un número no se corten en las 1000 filas de PostgREST: `/api/export` trae todas las transacciones, sin repetidas, con `totalTransacciones` igual al conteo exacto de la base, y `/api/pro/muro` suma todos los gastos del mes. Siembra 1100 gastos de S/1 con fecha de hoy en el usuario QA Pro (`dedup_hash` `qa-pag-NNNN`) porque con menos de 1000 el bug y el arreglo dan lo mismo; el universo se lee de la base. **Deja ~1100 filas en `borrados_auditoria` por ciclo** (el trigger de la 055 copia cada fila al limpiar), así que `--conservar` deja la siembra puesta entre el control y la verificación y `--limpiar` la saca al final: un solo ciclo. Control contra `13dd25a` (01-oct-2026): 3/7, el export traía 1000 de 1165 y el muro decía S/1000 de S/1100. Fuera del canary: escribe 1100 filas y sólo se rompe con un commit (lo de todos los días lo cubre `webapp/src/lib/transacciones-paginacion-callsites.test.ts`) | Al tocar el export, el muro o `lib/supabase/todas-las-filas.ts` |
| `qa-tx-nuevas.mjs` | Movimientos nuevos en Transacciones (migración 091, `transacciones.vista_at`). Afirma que lo que se inserta sin nombrar la columna (como el bot y el barrido de Gmail) nace `NULL`, y que `POST /api/transactions/vistas` marca solo la fila pedida y no toca la de otro usuario aunque se le pase su id (siembra una fila en el QA Free para eso). También que lo creado con `POST /api/transactions` nace visto, y en un Chromium de verdad, que el banner cuenta lo mismo que la base, que sale la pastilla "Nuevo" y que "Ya los vi" deja la base en cero. Siembra 3 filas (`dedup_hash` `qa-nuevas-*`) y limpia al final: deja ~4 filas en `borrados_auditoria` por corrida. Salta el tour con su marca de localStorage. `NETO_APP_URL=http://localhost:3005` lo corre contra un build local (sin `NEXT_PUBLIC_DEMO_MODE`). Control contra `2e8a0cf` (16-oct-2026): 3/8, el endpoint daba 404 y no había banner; con el cambio, 11/11 | Al tocar `vista_at`, el endpoint de vistas o las escrituras de transacciones de la webapp |
| `qa-paginacion-backend.mjs` | El hermano del de arriba para el BACKEND, y por el webhook real en proceso: "¿cuánto gasté hoy?" y "¿cuánto llevo gastado este mes?" (después de dos turnos de historial adverso) tienen que contestar con el conteo y la suma EXACTOS de la base, no con 1000 / S/1000, y ninguna pregunta puede quedar registrada como gasto. Siembra 1100 gastos de S/1 de hoy en el usuario QA (`dedup_hash` `qa-pagb-NNNN`), lee la verdad paginada por REST y afirma sobre el texto que recibiría el usuario. Mismo costo y mismo `--conservar`/`--limpiar` que el de arriba (~1100 filas en `borrados_auditoria` por ciclo). Control contra `f56c25d` (01-oct-2026): 3/7, "S/ 1000.00 (1000 movimientos)" sobre 1100; con el barrido, 7/7. Fuera del canary por lo mismo; lo de todos los días lo cubre `tests/transacciones-paginacion-callsites.test.js` | Al tocar `lib/todas-las-filas.js` o una lectura de transacciones que suma |
| `qa-corregir-gasto-especifico.mjs` | Que una corrección y un borrado escriban sobre EL gasto que la persona describe aunque no esté entre los más recientes, contra la base real y con el parser real. Siembra 22 Cabify en el usuario QA (el de S/ 8.37 el más viejo, fuera de los 10 que leía `corregirTransaccionEspecifica` y de los 20 de `qElim`), deja historial adverso con un alta por el webhook, y afirma sobre la respuesta Y sobre la tabla: "el cabify de 8.37 era salud y el de 99.91 era educación" corrige ese, dice "no encontré" del otro y no arma regla; "borra el cabify de 8.37" (por el webhook) borra ese; con céntimos gana el exacto ("15.03" no puede tocar el 15.01); y las 65 filas previas del QA no cambian de categoría. **Las correcciones entran por el intent, no por el webhook**: medido el 02-oct-2026, el clasificador manda esas frases a `corregir_categoria` (backlog, ítem 45); el docblock dice qué pasar a `enviar()` cuando eso cambie. Limpia transacciones, copias, reglas, turnos y el árbol de categorías que nace en la corrida. Control contra `ae1e046`: 8/17. Fuera del canary: escribe, cuesta OpenAI y sólo se rompe con un commit | Al tocar `corregirTransaccionEspecifica`, `corregir_multiple`, `eliminar_transaccion` o el ruteo de las correcciones |
| `qa-deshacer-restaura.mjs` | El contrato de `deshacer_ultimo` → `restaurar_eliminado`: el snapshot en `transacciones_eliminadas` se escribe ANTES del borrado, que es lo único que hace verdadera la promesa "escribe *restaura* y lo devuelvo" | Al tocar borrado o restauración de transacciones |
| `qa-borrado-confirmacion.mjs` | La guarda de borrado SIN SUJETO, por las **dos** puertas que la comparten (`deshacer_ultimo` y `eliminar_transaccion` sin comercio/monto/fecha, que salen del mismo tool y las reparte gpt-4o-mini): una frase ambigua ("Quiero reiniciar", "quiero eliminar mi cuenta") no borra y pide la orden explícita, y "borra el último" sí borra. Asevera por el **estado de la fila**, que es lo que los tests unitarios no pueden ver: ellos afirman que el handler no llama a `.delete()` sobre un mock. Va afuera del canary a propósito — solo se rompe con un commit | Al tocar `pideBorrarUnGasto`, `PIDE_BORRAR`/`HABLA_DE_LA_CUENTA` o cualquiera de las dos ramas de borrado sin sujeto |
| `qa-menu-borrado-frase.mjs` | Que el menú de desconexión/borrado (paso -1) **no borre la cuenta por un número** (ítem 39): por el webhook real, con el clasificador real y el usuario QA, el NLP abre el menú con "desconectar cuenta" (la frase que nombra la pista), el paso -1 queda escrito, "1.50 pan", un "1" solo y el "2" del menú viejo no despachan el borrado, y la frase fija sí. `borrarCuenta` y `revocarAccesoGmail` son espías: borrar de verdad la cuenta QA rompería los demás harness y dejaría filas imposibles de limpiar en `borrados_auditoria`. Visto rojo contra el código anterior (13 fallas; "1.50 pan" despachaba el borrado). Afuera del canary a propósito — solo se rompe con un commit | Al tocar el paso -1 de `handlers/onboarding.js`, el menú de `desconectar_cuenta` en `handlers/intents/moderacion.js` o `FRASE_BORRAR_CUENTA` |
| `qa-borrado-cuenta.mjs` | Que el borrado de cuenta **borre**. Siembra DOS usuarios QA —no uno— porque el caso interesante es la persona que compartía cosas con otra: una deuda espejo (`deuda_vinculada_id`, NO ACTION, hace abortar el borrado entero con 23503) y un espacio compartido cuyos gastos son de la OTRA persona. Verifica las 24 tablas que se borran, las 6 que se anonimizan, `pagos` sin comprobante, la purga de `borrados_auditoria` con su registro en `purgas_auditoria`, y las superficies que no son tablas: Storage y `auth.users`. El barrido ancho lo hace el `residual` que devuelve el propio RPC recorriendo `pg_constraint`, así que una tabla nueva sin clasificar sale sola. **Es lo único que puede probar esto**: el doble de Supabase de la suite no ejecuta FKs ni triggers, y `qa-guard` no ve las cascadas. Afuera del canary a propósito — solo se rompe con un commit | Al tocar `services/account-deletion.js`, `borrar_cuenta_total`, el menú del paso -1, `DELETE /api/cuenta` o cualquier tabla nueva que cuelgue de `usuarios` |
| `qa-join-check.mjs` | Los links de invitación colaborativa (`/join/meta/[code]`, `/join/deuda/[code]`) renderizan **los datos de la invitación** para un invitado SIN sesión (contexto sin cookies): la meta muestra su nombre, y la deuda muestra el nombre del acreedor y el monto. Exigir el CONTENIDO y no solo el 200 es lo que separa "renderiza" de "devolvió la pantalla de invitación inválida". **Hasta el 22-ago-2026 afirmaba esto sin ejercitar la mitad de deudas**: creaba la deuda con `tipo: 'debo'` y `POST /api/debts/invite` rechaza con 400 todo lo que no sea `me_deben`, así que no había código, el `if` se saltaba la pantalla y `R.joinDeudaPage` no aparecía en la salida — un campo ausente se lee igual que uno que pasó, y el harness salía exit 0. Hoy cada invite exige 200 + `invite_code`, y la corrida sale exit 1 nombrando el fallo. Complementa a `join/contenido-en-el-html.test.ts`, que mira la FORMA del componente y no el render real | Al tocar metas/deudas compartidas o las páginas públicas de join |
| `qa-invitaciones-equivalencia.mjs` | Que cambiar CÓMO se resuelve una invitación no cambie QUÉ devuelve. Corre en dos tiempos contra el mismo endpoint público (`capturar` antes de desplegar, `comparar` después) y diffea campo por campo sobre **todos** los códigos vivos de la base, no sobre fixtures: así entran los casos que un fixture nuevo no tendría (una deuda saldada, una ya confirmada por el otro lado, un código legacy que devuelve 404). Compara contra lo que estaba SIRVIENDO, no contra una copia de la consulta vieja escrita por el mismo que la reemplazó. Falla con exit 2 si no hay ni un código vivo: una corrida sin casos no es una corrida verde. Fuera del canary por construcción — su lado "antes" es un snapshot de un deploy concreto | Al tocar `webapp/src/lib/invitaciones.ts` o cualquiera de los cuatro `GET /api/*/invite` |
| `qa-toggles.mjs` | Round-trip de `/api/notifications` por plan: `recordatorios_activos` y `alertas_transaccion` persisten lo que se les manda, y si el gating de Pro existe también del lado del servidor y no solo en la UI | Al tocar preferencias de notificación |
| `probe-reporte-gmail.mjs` | Con el webhook y el NLP REALES: el copy del modo de reporte respeta la regla de UNA cuenta de Gmail por usuario, aun con historial adverso sembrado que empuja a "agregar otra cuenta" | Al tocar el copy de Gmail o el ruteo de ese intent |
| `qa-unlink-overlap.mjs` | El botón "Cambiar" de Cuentas conectadas no queda tapado por los FAB flotantes en 390px. Mide intersección de rects, y antes scrollea a propósito para llevar el botón a la banda del FAB: en la posición natural no se tocan, así que probarlo ahí no prueba nada. Read-only (el único POST es el grant de auth) | Al tocar los FAB, el shell del dashboard o la sección Cuentas conectadas |

#### Canal WhatsApp por el webhook real — queman cuota de OpenAI

Todos bootean el Express real en proceso y firman el webhook como Meta, así que cada
corrida pasa por el clasificador NLP de verdad. Es lo que los hace valiosos y lo que
los deja fuera del diario. `qa-muro-whatsapp.mjs` sí está en el canary porque es el
único que vigila de qué se cobra; el resto se corre post-deploy.

| Harness | Qué afirma | Cuándo correrlo |
|---|---|---|
| `qa-e2e-registro-gasto.mjs` | El loop núcleo: registrar un gasto por lenguaje natural, del webhook firmado a la fila en Postgres, sin mockear nada | Al tocar el pipeline de registro, el NLP o los parsers |
| `qa-e2e-registro-gasto-foto.mjs` | El mismo loop por el branch `image` con Vision REAL (captura de Yape/Plin) | Al tocar Vision, el branch de imagen o los parsers de captura |
| `qa-e2e-yape-titular-ingreso.mjs` | El "¡Yapeaste!" hacia el PROPIO usuario (el comprobante que le reenvía quien le pagó) sale ingreso, con Vision REAL. Control negativo: el harness de arriba | Al tocar Vision, `lib/titular.js` o el volteo de `extraerPagoDeImagen` |
| `qa-e2e-gmail-constancia-titular.mjs` | La constancia de transferencia de BCP a nombre del PROPIO usuario no entra como gasto, con el barrido de Gmail real en proceso, Supabase y OpenAI reales (buzón stubeado). Control en la misma corrida: la transferencia a un tercero sí entra como gasto. Escribe y borra hasta 2 filas del usuario QA | Al tocar `parsearCorreoBancario`, su prompt, `beneficiarioEsElTitular` o `nombresDelTitular` del barrido |
| `qa-e2e-pago-pro.mjs` | El flujo Pro por el branch `image`: la captura de pago deja al usuario en "solicitud pendiente" | Al tocar `lib/pro-payment.js` o la detección de comprobante |
| `qa-e2e-aprobacion-pro.mjs` | La otra mitad: la APROBACIÓN Free → premium, que es donde se mueve la plata. Complementa al anterior, no lo repite | Al tocar aprobación de pagos, `activarPro` o el panel admin |
| `qa-e2e-onboarding.mjs` | El alta por WhatsApp punta a punta, con el reordenamiento que pone el valor antes que la identidad | Al tocar `handlers/onboarding.js` o el orden del alta |
| `qa-atribucion-alta.mjs` | **El eslabón que convierte "sesiones por canal" en "altas por canal"**: que el `[hero|ig]` del texto prellenado de un CTA de la landing termine en `usuarios.origen`. Hasta el 2026-09-09 esa etiqueta se escribía y se descartaba, y ninguna de las 48 altas de agosto tenía canal. Cinco casos, y los tres últimos son los que le dan valor al primero: el link VIEJO sin `|origen` (queda `'directo'`, no NULL — NULL significa "alta anterior a la medición" y son dos cosas distintas), el alta YA CERRADA que no se reetiqueta (sin esa guarda, el primer clic de cualquiera de las 100+ filas viejas contamina la serie con la fecha de hoy) y el control negativo de un primer mensaje que no es un CTA (sin él, todo lo demás es compatible con un código que escribe `'directo'` en toda alta nueva). Lo que `tests/lib/atribucion.test.js` NO puede ver: que las columnas de la migración 084 existan, que su CHECK de largo acepte lo que el parser produce, y que el UPDATE pase por RLS. Siembra 4 usuarios throwaway y los borra comprobando. Fuera del canary: ESCRIBE, y sólo se rompe con un commit | Al tocar `lib/atribucion.js`, el bloque de atribución de `handlers/webhook.js`, o el formato de la etiqueta en `landing/src/lib/atribucion.ts` (son las dos mitades de un contrato entre repos) |
| `qa-onboarding-paso2-pro.mjs` | Quien elige Pro durante el alta queda en `onboarding_paso=2`, y las cuatro vías que lo devuelven a 0 (no solo `/pago`) | Al tocar el alta con Pro o `esperaComprobante()` |
| `qa-instrumentacion-funnel.mjs` | La instrumentación del funnel (migración 050): que los turnos del alta se registren, que era el punto ciego del barrido de churn | Al tocar el logging del funnel o las métricas de alta |
| `qa-bsuid-username.mjs` | El camino por BSUID contra producción: un usuario con username de WhatsApp llega sin `from`, se le registra el gasto y **se le contesta a su BSUID** (desde el 12-sep-2026). Lo prueba la fila `respuesta_bsuid / skipped_test` del fixture, que dice a la vez que la respuesta salió por BSUID y que no llegó a Meta. Más el mapeo pasivo por callback de status. El BSUID desconocido NO corre acá: da de alta una fila real. Lo cubre `qa-bsuid-alta.mjs`, en proceso | Al tocar `persistirBsuid`, el alta, el webhook o `lib/whatsapp.js`. Correr DESPUÉS del deploy |
| `qa-bsuid-alta.mjs` | **La mitad que el de arriba no puede correr contra producción**: alguien que oculta su número le escribe a Neto por PRIMERA vez. Webhook en proceso, Supabase real, `enviarWhatsapp` stubeado (sin `is_test_user`, el stub es la única barrera contra Meta). Tres mensajes (`hola`, el nombre, un gasto) y afirma que nace UNA fila con `whatsapp` NULL y ese BSUID —la barrera cuenta los INSERT que hace el código, así que "la creó esta corrida" es una observación y no una inferencia—, que toda respuesta va a ESE BSUID y a nadie más (el destino se resuelve con `opts`, porque `enviarWhatsapp(null, …, { usuarioId })` también entrega), que los mensajes siguientes no duplican a la persona, que el copy no pide ni muestra un número, y que no queda nada en `errores`. **Es el único harness cuya fila nace SIN la marca**, porque la escribe `altaPorBsuid` y esa forma es lo que se prueba: `qa-guard` la admite solo declarada con `esperarAltaPorBsuid`, con la forma exacta `{ whatsapp: null, bsuid }`, y la marca `is_test_user` en el mismo instante en que nace (el cuerpo sin marca queda registrado como evidencia). La borra comprobando y barre al arrancar las de corridas muertas. El copy lo juzga `lib/copy-sin-numero.mjs`, con sus evasiones fijadas en `tests/qa-e2e-copy-sin-numero.test.js`. Hasta este harness ese camino solo lo cubría un test con `resolverUsuarioEntrante` mockeado. Fuera del canary: escribe una fila sin marca y quema OpenAI | Al tocar `altaPorBsuid`, `resolverUsuarioEntrante`, el onboarding, el bloque de identidad del webhook o `enviarWhatsapp` |
| `qa-otp-intento-instrumentado.mjs` | Que el intento de vincular WhatsApp desde la webapp QUEDE MEDIDO en producción (migración 083). De esas dos columnas depende decidir si el arreglo es la pantalla de vinculación o pedir el teléfono en el alta, y una instrumentación muda es peor que ninguna: dentro de tres semanas "0 intentaron" se lee igual que "la columna no se escribe". Dos casos, y el segundo es el que un test de "escribió algo" no ve: el segundo POST **sube el contador y NO mueve la fecha** — `otp_solicitado_at` es un hecho, no un estado, y sin ese caso cambiarlo por un `new Date()` pelado pasa en verde. Pone en NULL el `whatsapp` centinela del usuario QA, mide, y RESTAURA comprobando (aborta si esa fila tuviera lo que parece un número real) | Al tocar `POST /api/onboarding` o las dos columnas de la 083 |
| `probe-envio-por-username.mjs` | **La otra mitad de la misma premisa, y la única que no depende de conseguir un teléfono ajeno**: ¿sirve el WhatsApp **username** como destinatario? Meta lo manda en `contacts[0].profile.username` de todos los mensajes sin `from` y el código lo descarta. Es un test **diferencial**: manda cada forma candidata (`to`, `recipient_type`, `username`, `recipient:{username}`, `wa_username`) contra v19 y v25, junto a un campo inventado, y compara los errores con el eco del valor borrado — porque Meta **ignora** lo que no conoce, así que un intento suelto no concluye nada. Lleva **control positivo** (`recipient_type: "individual"`, que Meta sí acepta): si ese no distingue, el probe se descarta entero en vez de reportar "no sirve". **No le llega a nadie**: el destinatario no tiene un solo dígito y Meta sanitiza `to` a dígitos; aborta si alguien le mete uno. Correr con `railway run` (el `.env` local no tiene las `META_*`). Veredicto del 03-sep-2026: **NO es direccionable** — el enum de `recipient_type` es literalmente `["group","individual",null]`. Fuera del canary: 22 POSTs por corrida y solo puede cambiar si cambia Meta | Cuando Meta anuncie envío por username, o antes de volver a asumir que a esta gente no se le puede escribir |
| `qa-otp-sin-numero.mjs` | Que el OTP inverso CIERRE sin numero: un BSUID desconocido manda `NETO-XXXXXX` y su cuenta web queda vinculada y el codigo quemado, que es la unica señal que destraba "Esperando tu confirmacion...". Tres casos, y los dos ultimos son los que le dan valor al primero: codigo inexistente (si no, el primero pasaria por "vincula siempre") y el codigo de OTRA cuenta sembrada, que tiene que vincular a ESA y no pisar la primera — el desenlace que ataria el WhatsApp de alguien a la cuenta Google de otro. Los tests unitarios no pueden verlo: afirman sobre un doble de Supabase, y lo que estuvo roto cinco semanas fue el ORDEN de dos bloques del webhook real. Verifica ademas el backfill de la migracion 081: una fila de `errores` sembrada con ese BSUID y SIN `usuario_id` queda enganchada al usuario al vincular, que es lo que la vuelve borrable por `borrar_cuenta_total`. Siembra 2 usuarios + 2 OTP + 1 error y los borra comprobando que se borraron. Afuera del canary a proposito — solo se rompe con un commit | Al tocar `services/otp-sin-numero.js`, el bloque `if (!from)` del webhook, o el OTP con numero (las ramas son espejo) |
| `qa-handler-directo.mjs` | Despacha intents contra el intent-registry SALTEANDO el NLP, que es lo único que permite verificar la respuesta de un intent concreto sin que el clasificador elija por vos | Al tocar un handler de intent puntual |
| `qa-respuestas-finales.mjs` | El pipeline completo (NLP incluido) y el tiempo de cada intent: la respuesta exacta que recibiría el usuario | Al tocar redacción con IA o el registry |
| `qa-categoria-encierro.mjs` | **B26**: el árbol propio del usuario no puede encerrar al clasificador. Reproduce el caso real de prod (árbol de 2 raíces sin `Transporte` → `"Gasté S/. 10.5 taxi"`) y exige que la fila quede en `Transporte` **y** que la categoría aparezca en su árbol. Con **control negativo**: al usuario sin árbol propio no se le crea ninguna, que es lo que protege el menú de `/categorias`. Contra el código viejo da `Finanzas` | Al tocar `detectarCategoriaIA`, `asegurarCategoriaUsuario` o la creación de categorías desde un gasto |
| `probe-categorias-encerradas.mjs` | **Mide** (no asevera) cuánto histórico quedó mal por B26 — el árbol de categorías que se auto-encerraba. Criterio determinístico, reusando el diccionario de `categorizer-keywords`: cuántos gastos tienen un keyword inequívoco que contradice la categoría guardada, en los usuarios encerrados **contra un control** de usuarios con árbol amplio. Solo lee | Antes de decidir si vale reclasificar histórico, o para ver si el fix redujo la brecha con el tiempo |
| `probe-categorias-divergencia.mjs` | **Mide** (no asevera) la divergencia de **B31/B32**: cuántos usuarios tienen una raíz activa cuyo nombre es una clave de **colapso con pérdida** de `CATEGORIA_MAP` (`Viajes`→Otros, `Hogar`→Vivienda…), cuántas filas quedaron del lado crudo contra el destino del colapso, y cuántas filas en `'Otros'` movería un backfill. Deriva los colapsos del mapa (no los hardcodea) y desglosa el control por raíz, porque una raíz que es **nombre propio** infla la tasa sola. Cuenta también las `reglas_comercio` por forma de categoría, que es la puerta de B30. Solo lee | Antes de reabrir B31 (¿apareció un usuario que no sea Favio?), y antes de tocar `CATEGORIA_MAP` o `regla.categoria` |
| `probe-latencia-gasto.mjs` | **Mide** (no asevera) la latencia de registrar un gasto con el pipeline real, N veces, para poder comparar dos versiones del código el mismo día. Los percentiles de `conversaciones` tardan días en moverse: ~3 gastos reales por día. Corre en esta máquina, así que los absolutos NO son comparables contra prod — el veredicto es el delta contra otra corrida | Al tocar el camino del gasto por latencia (P′2/P′3/P′4 y sucesores) |
| `probe-system-prompt.mjs` | Que el system prompt maestro llegue REALMENTE al modelo. Cierra el ENOENT silencioso que dejó a producción respondiendo con un fallback de una línea | Al mover o renombrar los archivos de prompt |
| `probe-ratelimit-ipv6.mjs` | Rate limiting real sobre el Express montado: las IPv6 de un mismo /56 comparten clave (el bypass `ERR_ERL_KEY_GEN_IPV6`) | Al tocar los limiters de `index.js` |
| `probe-bancos.mjs` | Que WhatsApp NO emita el enlace de OAuth ni el menú de bancos: la capability es web-only y el paso 30 murió | Al tocar `/conectar`, `/bancos` o los intents de Gmail |
| `probe-parser-montos.mjs` | **Mide** (no asevera) por dónde sale cada uno de los 20 rebotes reales de *"No pude extraer el monto"*: separa las tres capas (clasificador / pre-check / `parsearRegistroManual`) contra el código de hoy, con el historial real de cada usuario. **Captura** el system prompt del clasificador de una corrida por el webhook en vez de transcribirlo, y lee el regex `tienePatronGasto` del archivo, así que no envejece cuando alguien los edita. Lleva CONTROLES (mensajes de los mismos usuarios que sí entraron): sin ellos un rojo no distingue "este mensaje" de "el pipeline". Solo lee | Al tocar `registrar_manual`, `detectarQuerySinMonto` o el prompt del parser |
| `probe-parser-montos-tasa.mjs` | **Mide** (no asevera) la TASA de fallo de `parsearRegistroManual`, N corridas por mensaje. Existe porque `temperature: 0` en gpt-4o-mini no es determinista: 3 de los 20 rebotes "pasaron" en una corrida sola y no estaban arreglados. Una corrida no separa "este mensaje rompe el parser" de "está en el borde" | Antes de declarar arreglado cualquier caso del parser |
| `probe-parser-montos-barrido.mjs` | **Mide** (no asevera) monto × plantilla para separar magnitud de fraseo. Es el que descartó "fallan los decimales" y "fallan los montos chicos": `Gasté X en Movilidad` falla con 0.5 y con 20 | Si alguien vuelve a proponer una regla sobre el monto |
| `probe-parser-montos-aislar.mjs` | **Mide** (no asevera) qué token rompe el parser, cambiando uno por variante con el monto fijo. Descartó mayúsculas, tildes y categoría-vs-comercio. Conclusión: no hay gramática del fallo | Si alguien propone arreglar esto por prompt o por regex |
| `qa-dia0-cierre.mjs` | La promesa del cierre del día contra prod, por el webhook firmado: el primer gasto que estrena la prueba avisa "esta noche a las 9 te mando el cierre" antes de las 21h. El envío del cierre lo cubren el dry-run y `notification_deliveries`. Pasa por OpenAI y escribe en prod (usuario efímero `is_test_user`) | Al tocar la promesa de `colaConfirmacionGasto` o `prometerCierreHoy`. Contra el commit anterior es el control |
| `probe-email-no-verificado.mjs` | **Mide** (solo lectura) si queda en `usuarios` algún correo que nadie probó: ni el de su usuario de auth ni el de su propio `gmail_cuentas`. Es el predicado de la migración 086. Sale exit 1 y lista las filas enmascaradas. No va al canary: sólo cambia con un commit que vuelva a guardar un correo dictado, y eso lo cortan los tests del canal (`correoVerificado`) | Antes y después de aplicar la 086, y si algún alta vuelve a pedir el correo fuera de una sesión |
| `probe-retencion-dia0.mjs` | **Mide** (solo lectura) la retención del día 0→1 por franja horaria, las pruebas terminadas y la salud del cierre del día (entregas, `131047`, bajas, `quality_rating`). Sale exit 1 si salta el freno del cierre. No es un guard: sus números dependen de tráfico real | Las lecturas del plan día 0→1 (~23-sep canal, ~6-oct retención, ~28-oct pagos), con `--desde` para la cohorte posterior al deploy |
| `probe-ayuda-temas.mjs` | **Acepta** el clasificador con `tema` en `social_response` action=help (chip 2 de las respuestas malas del día 0, 30-sep-2026). Llama al modelo REAL con el system prompt y las tools extraídos del fuente de cada versión, en frío, con tres configuraciones: `--contra <ref>` con `tool_choice: 'auto'` (producción), el árbol con `auto` y el árbol con `required`. Baterías: las preguntas reales (N de N en su tema), paráfrasis que el prompt NO cita, controles que no pueden caer en `ayuda`, y los 510 casos de `tests/nlp/pool.js` (regresión = la referencia acierta la etiqueta y la nueva no). Solo lee, exit 1 con una pregunta fuera de su tema o si en el pool empeoran más casos de los que mejoran (con N=1 el pool se mueve solo ±7 entre corridas) | Al tocar el prompt del clasificador, `NETO_TOOLS` o `tool_choice` |
| `qa-soporte-sin-barra.mjs` | "soporte" escrito sin la barra abre el ticket (09-dic-2026, `7820a62`). Corre en proceso con `webhook-harness.mjs` el pipeline entero del webhook con la fila real del usuario QA y el fallback recién contestado como historial; control: "¿tienen soporte?" la contesta el bot sin ticket. WhatsApp y Telegram capturados, nada sale. Contra el código anterior a `7820a62` el caso principal sale FAIL. Manual: lo que vigila se rompe con un commit, no solo | Al tocar los intercepts del webhook, la cascada de comandos o el modo soporte |
| `probe-consulta-categoria.mjs` | Qué `categoria` manda el clasificador REAL en las consultas por categoría y cómo la resuelve `resolverCategoriaPersistida` (D-categoria, 13-dic-2026). El prompt lista las categorías sin tilde, así que llega `Alimentacion` y, con `month`/`week`, junto con la categoría. Incluye controles (en frío y con historial de una consulta de comida) que no pueden traer categoría: si traen, reenrutar por categoría achicaría resúmenes que nadie pidió achicar. Cero DB, exit 1 con una categoría colada en un control | Al tocar el prompt del clasificador, `query_expenses` o el reenvío por categoría de `gastos.js` |
| `qa-consulta-categoria-prod.mjs` | Las consultas por categoría y el mes de las recomendaciones contra PRODUCCIÓN, por el webhook firmado y con el clasificador real (13-dic-2026, `c1c8f76`). Usuario efímero `is_test_user` en prueba Pro con tres gastos de hoy y uno de S/ 400 del mes anterior: "comida este mes", "comida esta semana" y "educación este mes" tienen que contestar SU categoría y no el total; "cuanto gaste este mes?" (control) sí el total; "dame recomendaciones" no puede nombrar un mes que no sea el actual o el anterior ni afirmar una bajada. Control contra `642efa7`: los tres casos de categoría FAIL (contestaban el mes o la semana entera); con el arreglo, todo PASS. **El caso de recomendaciones no discriminó en el control** (el modelo no inventó meses en dos corridas contra el código viejo): lo que mide ese defecto es `probe-recomendaciones-periodo.mjs`. Deja 4 filas en `borrados_auditoria`. Fuera del canary: escribe, cuesta OpenAI y sólo se rompe con un commit | Después de desplegar un cambio a las lecturas por categoría de `gastos.js`, a `detectarQuerySinMonto` o a las recomendaciones |
| `qa-gasto-mayor-presupuestos-prod.mjs` | "¿En qué gasté más?" y los presupuestos por subcategoría contra PRODUCCIÓN, por el webhook firmado y con el clasificador real (13-dic-2026). Usuario efímero `is_test_user` en prueba Pro con ganadores distintos por categoría y por transacción en este mes y en el anterior, y presupuestos de Alimentación, Alimentación › Delivery y Transporte; registra un gasto antes de preguntar para que el historial no esté vacío. Afirma el ranking del mes y del mes pasado, la transacción más grande del mes anterior, el control de la de este mes, el render de "como voy con mis presupuestos" (Delivery en su línea con solo lo suyo) y que "elimina mi presupuesto de delivery" borre esa fila y no la raíz. Control contra `c1c8f76` (prod antes del arreglo): 15 FAIL, el control de la transacción en verde. Deja las filas sembradas en `borrados_auditoria`. Fuera del canary: escribe, cuesta OpenAI y sólo se rompe con un commit | Después de desplegar un cambio a `ver_gasto_mayor`, al render o al borrado de presupuestos |
| `probe-recomendaciones-periodo.mjs` | Corre `generarRecomendaciones` REAL (prompt + gpt-4o-mini) sobre una base falsa con el reloj fijo (D-recomendaciones, 13-dic-2026): on-demand el 13-dic (mes en curso por encima del mismo tramo de noviembre) y el resumen mensual del 1-dic (tiene que hablar de noviembre). Antes del arreglo, 3 de 7 tomas nombraban febrero o marzo y 3 de 7 afirmaban una reducción falsa. Cero DB, exit 1 si una toma nombra un mes ajeno o afirma una reducción on-demand | Al tocar `prompts/NETO_recomendaciones_prompt.md` o `construirDatosUsuario` |
| `probe-editar-fecha.mjs` | Qué `fecha_nueva` le da el clasificador REAL a una edición de fecha y qué ESCRIBE el case `editar_fecha` (24-nov-2026). Extrae el system prompt del fuente de `handlers/message-processor.js` (como `probe-ayuda-temas`), clasifica en frío y detrás de la confirmación de un gasto, y pasa la salida por el handler real en proceso, con una base falsa que sólo captura el UPDATE. `--extra` suma formas explícitas con día > 12 y con el mes en letras: en frío "cámbialo al 15/10" traía 2023-10-15. `--duplicar` mide la fecha de `duplicar_gasto` y hoy FALLA a sabiendas (el modelo casi nunca la manda; la copia sale con la de hoy, declarado en `docs/DEFECTOS.md`). Verifica por la cabecera `openai-project` que gasta de Neto Pruebas y aborta si no. Cero DB, exit 1 si alguna fecha escrita no es la esperada | Al tocar el prompt del clasificador, `editar_fecha` o `anclarAnioDeEdicion` |
| `probe-parser-decision.mjs` | **Acepta** el prompt de `parsearRegistroManual` con el campo `decision` (30-sep-2026). Llama al modelo REAL N veces por mensaje y compara el EFECTO en `registrar_manual` (parser + rescate con sus guardas), no la salida cruda. Tres baterías: los `registrar_manual` de `tests/nlp/pool.js` (con `--contra <ref>`, esperado = lo que registraba esa versión: 0 regresiones es la condición), los mensajes reales de las clases 1 y 4 más las filas que el rescate registró en prod, y los ejemplos que enseñan los copys de rebote. Lista todo `tipo_dudoso` para revisarlo a mano. Desde el 01-oct cuenta además los registros que salen SIN NOMBRE (comercio vacío o la etiqueta fija): el chip 1 pasó esta sonda con 0 regresiones guardando `comercio: ''` en 37 de 42 registros, porque el efecto sólo mira monto y tipo. Solo lee, exit 1 con regresiones o con registros sin nombre | Al tocar el prompt o el esquema del parser, o los copys de rebote de `registrar_manual` |
| `probe-parser-montos-rescate.mjs` | Que el rescate determinístico de `registrar_manual` sea SEGURO: mide el riesgo real contra la cota. Sobre `tests/nlp/pool.js`, `extraerGastoSinIA` responde en 20 mensajes que no son registro (la cota), pero el clasificador manda los 20 a su intent correcto, así que ninguno llega al rescate | Al tocar `extraerGastoSinIA`, el rescate de `registrar_manual`, o al agregar casos al pool |
| `qa-respuestas-malas-preguntas.mjs` | Las preguntas sobre Neto contra PRODUCCIÓN, por el webhook firmado y con el clasificador real (chip 2 de las respuestas malas del día 0, 30-sep-2026). Afirma el TEXTO de cada tema (app, conexiones, cierre, precio, perder el registro, Gmail, reiniciar, "¿se registró?") con una marca que solo dice ese texto, que ninguna pregunta toque la plata, que "No deseo el pro" CIERRE la espera del comprobante que abrió "cuánto cuesta pro", y que el menú de borrado sin Gmail se titule "Eliminar tu cuenta" (va último: deja el paso -1 abierto y nada manda la frase que borra). Usuario efímero `is_test_user` `510000…` en el MURO, limpieza comprobada. Deja 1 fila en `borrados_auditoria`. Contra el commit anterior es el CONTROL. NO va al canary | Después de desplegar un cambio al clasificador, a los temas de ayuda o al menú de borrado |
| `qa-quiere-pagar.mjs` | "Quiero pagarle a Neto" contra PRODUCCIÓN, por el webhook firmado y con el clasificador real (24-nov-2026). Repite en orden la secuencia real de una pagadora del 11-nov ("quiero pagar mi mensualidad", "quiero pagar por tu aplicacion", más "deseo pagar la suscripción"), así cada mensaje se clasifica con el historial del anterior, y afirma que cada uno recibe cómo pagar y que renovar antes no pierde días, nunca el fallback de recordatorios ni "no tienes que pagar nada", y que no anota plata ni deudas. Controles: "quiero pagar la luz el 15" sigue en recordatorios y "no quiero pagar pro" sigue en su texto. Usuario efímero `is_test_user` `510000…` como pagador mensual vigente, sin fila en `pagos`, limpieza comprobada. Contra el commit anterior es el CONTROL (el 24-nov fallaron 8 aserciones en los tres pedidos). NO va al canary | Después de desplegar un cambio a `quierePagarNeto`, a `INTENTS_PEDIDO_DE_PAGO` o a `mensajeVerPremium` |
| `qa-respuestas-malas-muro.mjs` | El muro de quien todavía no anotó nada, contra PRODUCCIÓN y por el webhook firmado (chip 3 de las respuestas malas del día 0, 30-sep-2026). Usuario `plan='free'` con `trial_estado` NULL y sin movimientos: los comandos `/mes` y `/presupuesto` (cascada de `webhook.js`, deterministas) y cuatro pedidos reales por el clasificador tienen que recibir el texto que no nombra los gráficos, dice que no hay movimientos y pide el primero ("almuerzo 15"); un pedido que el clasificador manda a otro tema no se juzga, y hace falta al menos uno ejercitado. Después prueba la PROMESA del texto: "almuerzo 15" registra S/15 y abre la prueba (`trial_estado='activo'`, `trial_vence` = hoy Lima + 14), y `/mes` deja de responder con el muro y muestra el S/15. Usuario efímero `is_test_user` `510000…`, limpieza comprobada. Deja 1 fila en `borrados_auditoria`. Contra el commit anterior es el CONTROL. NO va al canary | Después de desplegar un cambio a `mensajeMuro`, al gate del muro o a lo que arranca la prueba |
| `qa-respuestas-malas-nombre.mjs` | El nombre y la tendencia del score contra PRODUCCIÓN, por el webhook firmado (chip 4 de las respuestas malas del día 0, 30-sep-2026). Alta A: "hola" → "Como funciona?" (real) no se guarda, repregunta, y "Ana María" se guarda saludando a Ana. Alta B: "Quisiera registrarme" y "Debe estar en apuros económicos." (reales) cierran el alta SIN nombre. Usuario C ya dado de alta: los dos mensajes reales que terminaron en "ahora te llamo Nvf" y "hola, puedes cambiarme de nombre?" dejan el nombre igual (se afirma vaya a donde vaya el clasificador), "llámame Ana" sí renombra, y con una sola fila de `neto_scores` de AYER el score no dice "vs semana pasada". Los pasos del clasificador que van a otro lado no se juzgan (exit 2 si no se ejercitan). Tres usuarios efímeros `is_test_user` `510000…`, limpieza comprobada; no deja nada en `borrados_auditoria`. Contra el commit anterior es el CONTROL. NO va al canary | Después de desplegar un cambio al paso 100 del alta, a `cambiar_nombre`, a `lib/nombres.js` o a `obtenerTendenciaScore` |
| `qa-respuestas-malas-parser.mjs` | El parser con `decision` contra PRODUCCIÓN, por el webhook firmado y con el clasificador real (chip 1 de las respuestas malas del día 0, 30-sep-2026). Afirma la PLATA: la fila de `transacciones` (tipo y monto) o que no nazca ninguna, y que ningún turno edite un movimiento existente. Casos reales: la forma corta ("Almuerzo 10"), números sueltos que entraban como ingreso ("35.00"), pago futuro y cupo de tarjeta, euros, y "presté 100 a Juan" como `me_deben`. Los números sueltos van ANTES de que exista un movimiento, para que el clasificador no los lea como corrección. Usuario efímero `is_test_user` `510000…`, limpieza comprobada (`deuda_abonos` va por `deuda_id`: la primera corrida lo borraba por una columna que no existe y dejó vivo al usuario). Deja hasta 4 filas en `borrados_auditoria`. Contra el commit anterior es el CONTROL. NO va al canary | Después de desplegar un cambio al prompt o esquema del parser, a `registrar_manual` o a `registrar_deuda` |
| `qa-respuestas-malas-edicion.mjs` | Las ediciones que nadie pidió, contra PRODUCCIÓN y por el webhook firmado (chip 5 de las respuestas malas del día 0, 01-oct-2026). Repite las tres conversaciones reales en su orden: "25 para traer tronco" y después "aby 143", "Aby 143" y "“145 Aby”" (la fila de traer tronco tiene que quedar igual, y "gasté 143 en Aby" registra el nuevo); un ingreso y después "Manos libres" (no renombra, prende el modo, y un segundo "Manos libres" no lo apaga); "12.00 cigarros" y "lo pagué con la tarjeta de crédito BCP" (el comercio no cambia). CONTROL de lo legítimo: "300 para ser exacto" y "Cambiar fecha 29 septiembre" editan (si el clasificador no los lleva a la edición, exit 2). Afirma la BASE, vaya donde vaya el clasificador. Cuatro usuarios efímeros `is_test_user` `510000…`, limpieza comprobada. Contra el commit anterior es el CONTROL, y ojo: el modelo no siempre reproduce las ediciones de A y C (en el control del 01-oct solo B salió rojo). NO va al canary | Después de desplegar un cambio a `lib/orden-edicion.js`, a los handlers de edición o a `pideActivarManosLibres` |
| `qa-datos-no-dichos.mjs` | Las escrituras con datos que el mensaje no nombra, contra PRODUCCIÓN y por el webhook firmado (chip 6 de las respuestas malas del día 0, 02-oct-2026). A: "Debo 20 a bidon de agua" deja una deuda y "No aparece en mi dashboard" (dos veces, como en prod) no agrega ninguna: se afirma vaya a donde vaya el clasificador. B: con dos pagos a "Ricardo arauco v", "Cambiar Plin de ricardo como taxi" no reescribe el pago viejo ni crea una regla permanente (si el clasificador no mueve nada, exit 2). C: "Ya pague pro y no se activa", en el muro y con `pago_pendiente`, recibe el estado del pago y no el texto de venta. Tres usuarios efímeros `is_test_user` `510000…`, limpieza comprobada. Contra el commit anterior es el CONTROL (02-oct: A reprodujo las dos deudas inventadas, C dio el pitch, B creó "Plin → Transporte (siempre)"). NO va al canary | Después de desplegar un cambio a `lib/datos-dichos.js`, a `dispatchIntent`, a la regla de comercio o a `ver_premium` |
| `qa-corregir-categoria-fila.mjs` | Una corrección de categoría mueve la fila que se nombra y una pregunta no escribe nada, contra PRODUCCIÓN y por el webhook firmado (08-oct-2026, `lib/pedido-de-categoria.js`). Las tres frases reales de 90ba3e37 con su historial real sembrado: "si pero 11.40 a Salud" mueve SOLO la fila de 11.40 (o pregunta), y "y lo de IKF 38 SANTA ANITA 1 ?" y "a que te refieres con los 15 soles en boticas y salud?" no tocan ninguna fila ni `reglas_comercio`. Siembra BOTICAS 15, IKF 11.40 y un centinela IKF 23.00 más viejo (el que mueve una regla retroaplicada). `--sin-historial` quita el historial. Un usuario efímero `is_test_user` `510000…` por caso y corrida (`--n`, default 3), limpieza comprobada. Contra `7b7d5a5` es el CONTROL (08-oct: 30 fallos, 9 de 9 casos rojos con historial; 1 de 9 sin él). NO va al canary | Después de desplegar un cambio a `corregir_categoria`, a `lib/pedido-de-categoria.js` o a `pideAlcanceRetroactivo`, confirmado con `backend-deploy-fresh.mjs` |
| `qa-prestamos-direccion.mjs` | La dirección de un préstamo y el abono a una deuda existente, contra PRODUCCIÓN y por el webhook firmado (07-oct-2026, `lib/prestamos.js`). Las frases reales de d21c11e0 ("Y preste 118 soles" y "Me preste 50 soles" no escriben nada y preguntan; "No no, yo le preste 118 soles a mi madre" deja UNA deuda `me_deben`), "Mi mamá me prestó 200" (`debo`), y "Me pagó mi tío 150 que me debía" con la deuda sembrada (abona: `monto_pendiente` 150 y un `deuda_abonos`), con una `debo` más reciente del mismo tío (no se toca) y sin deuda (pregunta). En todos, ninguna transacción. Un usuario efímero `is_test_user` `510000…` por caso y corrida (`--n`, default 3), limpieza comprobada. Contra `c21f8fb` es el CONTROL (07-oct: 17 fallos, `debo` 3/3 en "le preste" y gasto 3/3 en "me preste"). NO va al canary | Después de desplegar un cambio a `lib/prestamos.js`, a `registrar_deuda`/`abonar_deuda` o a `dispatchIntent`, confirmado con `backend-deploy-fresh.mjs` |
| `qa-correccion-tipo.mjs` | Cambiar el tipo (gasto ↔ ingreso) del último movimiento por WhatsApp, contra PRODUCCIÓN y por el webhook firmado (24-nov-2026, `lib/orden-edicion.js`: `esOrdenDeTipo`, `tipoDicho`, `selectorDeTipo`). Siembra el último movimiento (un ingreso de S/9.60) y manda las frases reales de ec843051 ("Corregir como gasto", "Cambiar los 9.60 de estacionamiento como gasto", "Cambia 9.60 de ingreso como gasto", "Corregir es gasto" con una deuda anotada antes) más "márcalo como gasto/ingreso" y "Es un gasto" detrás de la confirmación de una captura; afirma el tipo en la BASE. Negativos: ya es gasto, monto ajeno, captura de otro monto, elíptica sin confirmación, nombre+monto sin palabra de deuda, y un gasto nuevo que no toca el ingreso. Un usuario efímero por caso y corrida (`--n`, default 3), limpieza comprobada. Contra `863cae7` es el CONTROL (24-nov: 9 fallos, los 7 casos que cambian el tipo). NO va al canary | Después de desplegar un cambio a `lib/orden-edicion.js`, a `marcar_como_ingreso` o a `dispatchIntent`, con `/version` en el commit |
| `qa-registro-ingreso.mjs` | Un ingreso dicho con la palabra "ingreso" o "entró" no se anota como gasto, contra PRODUCCIÓN y por el webhook firmado (24-nov-2026, `tipoContradiceElMensaje` en `lib/nlp-guards.js`). Manda las dos frases reales de 770ad4dd ("150.00 ingreso de cita en estilista 03/10", "150.00 entró a mi cuenta 03/10 de cita estilista") y afirma en la BASE que no queda ningún gasto: o se pregunta sin escribir, o queda una fila de ingreso. Después, la respuesta con verbo que enseña la pregunta ("Me pagaron 150.00…") tiene que dejar UNA fila de ingreso. Controles: "Ingreso 480" entra como ingreso, "pagué 20 de ingreso al museo" y "gasté 20 en taxi" como gasto. Un usuario efímero por caso y corrida (`--n`, default 3), limpieza comprobada. Contra `b341043` es el CONTROL (24-nov: 5 fallos, los dos casos de producción y la respuesta). NO va al canary | Después de desplegar un cambio a `tipoContradiceElMensaje`, al prompt de `parsearRegistroManual` o a `registrar_manual`, con `/version` en el commit |
| `qa-resolucion-de-filas.mjs` | Un nombre DICHO escribe solo sobre la fila que nombra (02-oct-2026, `lib/resolver-nombre.js`), contra PRODUCCIÓN y por el webhook firmado. A: con metas Laptop (la más reciente) y Viaje Cusco, "elimina la meta moto" no borra ninguna y "elimina la meta viaje" no borra Laptop (si el remapeo `meta_id` → `nombre` se cae, falla acá). B: con deudas con Luis y Luisa, "salda todo con Luis" no salda a Luisa. C: con Cine (último) y KFC borrados, "recupera el gasto de la pizza" no restaura nada. D: con Uber Eats (último) y Uber, "el uber era transporte" no mueve el Uber Eats (pregunta) y "el uber eats era salud" mueve solo ese. E: con Lina y Gasolina, "el de lina era salud, siempre" no mueve la Gasolina ("todo lo de Lina siempre va en Salud" no le saca el comercio al clasificador). Cada caso afirma SIEMPRE que la fila no nombrada no se toca, y su control (la fila nombrada sí se escribe) solo si el clasificador llega al intent; si no, exit 2. Cinco usuarios efímeros `is_test_user` `510000…`, limpieza comprobada; los borrados dejan su copia en `borrados_auditoria`, que no se puede limpiar. Contra el commit anterior es el CONTROL (02-oct: borró Laptop, saldó 2 deudas, restauró el Cine, movió el Uber Eats). Sobre `8151454`: exit 0. NO va al canary | Después de desplegar un cambio a `lib/resolver-nombre.js`, a la resolución de un handler que elige por nombre, o a los selectores de `lib/datos-dichos.js` |
| `qa-respuestas-malas-comercio.mjs` | El nombre de un registro manual contra PRODUCCIÓN, por el webhook firmado (regresión del chip 1, 01-oct-2026: desde `6aac09d` el parser guardaba `comercio = ''`, 16 filas reales en un día). Un usuario efímero manda seis mensajes reales de ese día; cada uno tiene que dejar UNA fila con el monto y el tipo esperados y un comercio que no esté vacío ni sea "Sin comercio". Control contra `922d7b5`: 6 rojos. Limpieza comprobada | Después de desplegar un cambio a `parsearRegistroManual` o a `nombrarMovimiento` (`services/parsers.js`) |
| `qa-dia0-respuestas.mjs` | Las respuestas malas del día 0 contra PRODUCCIÓN, por el webhook firmado y con el clasificador real: "Por categoría", "empecemos de cero, cancela todo" y la meta ("¿cuánto por día?", viabilidad sin un mes cerrado). Usuario efímero `is_test_user` con número no asignable (`510000…`), limpieza verificada también ante Ctrl+C. Contra el commit anterior es el CONTROL. Deja como máximo 1 fila en `borrados_auditoria`. NO va al canary: pasa por OpenAI y escribe en prod | Después de desplegar un cambio al clasificador, a `crear_meta`/viabilidad o a las guardas de borrado |
| `qa-varios-movimientos.mjs` | Un mensaje con VARIOS movimientos contra PRODUCCIÓN, por el webhook firmado: las cuatro frases reales que dejaron una sola fila (o ninguna), "pan 3 leche 5", "gasté $20 en taxi y $5 en café" y dos controles de un solo movimiento (uno con fecha "el 06/10"). Afirma sobre `transacciones` (cantidad de filas, monto, tipo, moneda), no sobre el texto; 3 corridas por frase, un usuario efímero `is_test_user` (`510000…`) por corrida, limpieza verificada. Contra el commit anterior es el CONTROL (el 07-oct salió 18/18 FAIL, controles 6/6 PASS). Deja 1 fila en `borrados_auditoria` por transacción creada. NO va al canary: pasa por OpenAI y escribe en prod | Después de desplegar un cambio a `registrar_manual`, al contador `montosDeMovimiento`, a `separarMovimientos` o a `handlers/registro-multiple.js` |

#### Gmail — cada corrida puede costar un cupo de Google, irrecuperable

Los cupos son 100 para todo el ciclo de vida del proyecto y no se recuperan (ver
CLAUDE.md). Ninguno de estos va al canary aunque hoy no gasten: el que un harness
gaste o no depende de por qué rama caiga, y esa es exactamente la clase de apuesta
que no se hace todas las mañanas sin mirar.

| Harness | Qué afirma | Cuándo correrlo |
|---|---|---|
| `qa-gmail-pro-pagado.mjs` | Solo un Pro PAGADO consume un cupo: durante el trial `plan` vale `premium`, así que los gates viejos dejaban conectar a quien probaba | Al tocar los gates de Gmail o `esProPagado()` |
| `qa-gmail-segundo-correo.mjs` | La rama 409 de `routes/public.js`: autorizar con un correo distinto al ya vinculado se rechaza y suelta el grant sobrante. Sin gastar cupo | Al tocar `guardarTokens` o el callback OAuth |
| `qa-gmail-webonly.mjs` | El state lleva `uid` y el callback resuelve por identidad, así que un usuario sin `whatsapp` ya no cae en 404 tras el consent | Al tocar `/pro/gmail-auth-url` o el callback |
| `qa-gmail-estado-reconexion.mjs` | `auth_error_at` separa "conectada" de "sana": la tarjeta ya no dice "Gmail conectado ✓" con el token muerto. Siembra y limpia sin gastar cupo | Al tocar `gmail-estado.ts`, el banner o `configurarClienteParaCuenta` |

#### Trial y muro

| Harness | Qué afirma | Cuándo correrlo |
|---|---|---|
| `qa-trial-gate.mjs` | El muro BLOQUEA: las tres cosas que comparten `plan='premium'` (paga / prueba / ya no tiene nada) no se confunden entre sí. Corre `checkTrialExpiry`, un cron **bulk** — ver el criterio de arriba | Al tocar `lib/trial.js`, los gates o `cron/checks.js` |
| `qa-trial-integridad.mjs` | El complemento: el trial ENTREGA y nadie se lo quita por accidente. Los seis huecos de la auditoría del 01-ago | Al tocar el trial, referidos o el descuento |
| `qa-trial-flujo.mjs` | Las tres cadenas que `qa-trial-gate` no toca: los avisos de día 11 y 14, y el downgrade visto desde el flujo | Al tocar los avisos de fin de trial |

#### Espacios compartidos

| Harness | Qué afirma | Cuándo correrlo |
|---|---|---|
| `qa-espacios-split-parity.mjs` | Paridad webapp ↔ backend con 3 miembros en porcentajes DESIGUALES y una regla Pro por categoría. Con 50/50 los dos motores coincidían de casualidad | Al tocar `lib/spaces-split.ts` o su espejo CJS |
| `qa-espacios-join-split.mjs` | Qué le pasa al reparto de los que ya estaban cuando entra un tercero, por los dos caminos de join | Al tocar `joinSplitWeight` o `/api/spaces/join` |
| `qa-espacios-reglas-aviso.mjs` | Los avisos de reparto tras extraer `avisarAMiembros`, incluido el de reglas por categoría que antes movía plata futura en silencio | Al tocar los avisos de espacios |
| `qa-invite-codes.mjs` | **S′10**: cuántos bits tiene de verdad el `invite_code` que emiten `/api/debts/invite` y `/api/split/invite` (contra el código del 13-ago da 8 chars hex = 32 bits), que el preview es público sin sesión, y que una deuda no admite un SEGUNDO confirmante — con el chequeo filtrado por `usuario_id` entraban N, y cada uno se llevaba una fila espejo desde la que `marcar_pagada` propaga a la deuda del acreedor. Eso último lo **mide** (`obs_marcar_pagada`), no lo asevera. Es el único harness que ejercita gastos compartidos, que tienen 0 filas en prod. El acreedor es el usuario Free a propósito: al revés, `PUT /api/debts` choca con el muro y la propagación no se ve | Al tocar `codigos-seguros`, `/api/debts/{invite,join}` o `/api/split/{invite,join}` |

#### Webapp y datos

| Harness | Qué afirma | Cuándo correrlo |
|---|---|---|
| `qa-money-edge.mjs` | Montos límite en las rutas de EDICIÓN, que los harness felices no tocan. Encontró 4 bugs, uno P0 (`Infinity` por sobrepago en abonos de deuda). Desde el 13-ago cubre también el JSONB de presupuestos de Espacios (S′6), que era la última escritura de plata fuera del validador | Al tocar cualquier ruta que acepte un monto |
| `qa-budgets-recurrence.mjs` | `POST /api/budgets/apply-forward`: la recurrencia espeja una categoría hacia TODOS los meses posteriores, altas y bajas | Al tocar presupuestos o la recurrencia |
| `qa-raiz-borrada-render.mjs` | Que borrar una raíz con movimientos no tumbe la webapp: crea raíz y gasto por la API, borra la raíz y abre dashboard, transacciones, reportes y presupuestos en un navegador real buscando el error boundary. Nació del ticket del 30-oct (toda la app en "Algo se rompió de nuestro lado" por `categoria = null`). Manual y no canary: desde la migración 094 un null no puede volver sin un commit | Al tocar el borrado de categorías, `category-cascade.ts` o cualquier lector de `transacciones.categoria` |
| `qa-categorias-crud.mjs` | El CRUD completo de categorías desde el panel, incluidos los bordes del rework (crear raíz y sub sin registrar gasto, reactivar inactivas, tombstones). Ojo: rate-limit de 30/min | Al tocar `/api/categories` o `services/categories.js` |
| `qa-categorias-cascade-e2e.mjs` | Que un rename (o un borrado) de categoría alcance a **todas** las tablas que guardan el nombre, medido por el endpoint real: siembra una fila en cada una y las lee después. Es el único de los tres guards del cascade que ve un `ilike` mal escapado, una columna que no existe en esa tabla o una policy que bloquea — los otros dos pasan en verde con todo eso. Contra el código del 12-ago da 6 rojos. El paso 4 es aparte: siembra una categoría llamada `*` y un TESTIGO, y exige que el testigo sobreviva — PostgREST traduce `*` a `%` en `ilike`, así que ahí el borrado barría todo. Sin la fila de control ese caso es estructuralmente invisible. Ojo: prod normaliza `transacciones.subcategoria` a "Primera-mayúscula resto-minúscula", así que las aserciones de sub son case-insensitive a propósito | Al tocar `webapp/src/lib/category-cascade.ts`, `category-refs.ts` o el PUT/DELETE de `/api/categories` |
| `qa-monto-nulo.mjs` | Una transacción con `monto_pen = NULL` no tira el dashboard al error boundary y se pinta honesta, no como "S/ 0.00" | Al tocar el render de montos o la conversión multimoneda |
| `qa-por-revisar.mjs` | El badge y filtro "Por revisar" + el toggle `alertas_transaccion` | Al tocar la vista de transacciones o esas preferencias |
| `qa-regla-lote.mjs` | La edición masiva (`PATCH /api/transactions`) hace que Neto APRENDA la regla comercio → categoría, igual que la individual | Al tocar edición en lote o el aprendizaje por comercio |
| `qa-regla-categoria-resuelta.mjs` | La regla por comercio guarda la categoría CANÓNICA y no la grafía que escribió el usuario (B30), y la retroaplicación escribe el mismo nombre que la regla. Cubre las dos puertas de WhatsApp: `/cambiar` (sin LLM) y "todo lo de X va en Y". ~1 llamada a gpt-4o-mini | Al tocar reglas de comercio, `resolverCategoriaPersistida` o `CATEGORIA_MAP` |
| `qa-tour-gate.mjs` | El gate del tour de onboarding es SERVER-side (1 vez por cuenta, no por navegador) | Al tocar el tour o `usuarios.tour_visto` |
| `qa-gate.mjs` | Verificación visual del gating por plan con sesión real: `pro` ve todo abierto, `free` (el muro) ve el paywall | Al tocar el paywall o el `ProGate` |
| `qa-referido-web.mjs` | El alta web con `?ref=CODE`: el middleware guarda la cookie `neto_ref` y `/auth/callback` la canjea | Al tocar referidos por la puerta web |
| `qa-atribucion-web.mjs` | El alta web guarda su canal, por HTTP contra prod y encadenado: la entrada con `?utm_source` devuelve la cookie `neto_origen` saneada, el callback (magic link generado por la admin API, sin correo) crea la fila con ese `origen` + `origen_cta='web'`, y un alta sin cookie sale `'directo'`, no null. Desde el 10-sep (Acción 5) también: una invitación `/join/*` sin UTM deja la cookie `'invitacion'` y el alta nace con ese origen, y `/login` hornea `[login]` en su link de WhatsApp (4 rojos contra el deploy anterior). El pie de WhatsApp de `/join` sale NO MEDIDO: sólo existe con una invitación válida y el harness no lee las de nadie. Crea 3 usuarios de Auth y los borra, comprobando que no quede nada. Fuera del canary: se rompe CON commit | Al tocar `webapp/src/lib/atribucion.ts`, el middleware o la rama web-first de `/auth/callback` |
| `qa-login-sin-vinculo-email.mjs` | El login con Google/magic link NO adopta una fila existente por su correo (DEFECTOS 14 y 15-sep): siembra una fila "de WhatsApp" (BSUID `PE.qa…`, sin número, `is_test_user`) con el correo X, entra como X y exige que esa fila siga sin auth y que nazca un alta web SIN correo; lo mismo con X en otras mayúsculas (antes caía a `/onboarding` sin fila), y un control con correo libre que nace CON su correo. Antes del deploy de `19c5a49` dio 8 rojos: la fila adoptada y el `/onboarding`. Borra lo suyo y comprueba que no quede nada. Fuera del canary: se rompe CON commit | Al tocar `/auth/callback`, `createWebUser` o cualquier camino que vincule una sesión con una fila existente |
| `qa-atribucion-wa.mjs` | La otra mitad: que el backend DESPLEGADO convierta en `usuarios.origen` los textos de WhatsApp que se reparten hoy (`referido`, `invitacion`, `login`, `blog`) más un control sin corchete que tiene que quedar NULL. Webhook firmado a `api.neto.pe`, usuario sembrado con `is_test_user` (no le escribe a Meta) y borrado verificado. Código de referido inventado: no vincula a nadie | Al tocar el formato del corchete, una posición, o cualquier texto prellenado de WhatsApp en la landing o la webapp |
| `qa-web-signup-merge.mjs` | El corazón del onboarding web-first: `merge_and_link` (migración 046) fusiona dos filas en una, atómico, sin duplicar ni perder | Al tocar la vinculación de identidades |
| `qa-whatsapp-unlink.mjs` | El invariante del "cambiar número" self-serve: `POST /api/whatsapp/unlink` deja `whatsapp = null` sin romper el ciclo | Al tocar el desvinculado de número |

#### Herramientas de decisión, ya usadas

No afirman una regresión: imprimen material para tomar una decisión que **ya se
tomó** (`docs/SESION-ia-vs-texto-fijo.md`). Se conservan porque la decisión se puede
querer revisitar con datos nuevos, no porque haya algo que vigilar. Queman OpenAI.

| Harness | Para qué |
|---|---|
| `qa-lado-a-lado.mjs` | Imprime, para cada camino que pasa por `redactarConNETO`, la respuesta de la IA y el texto fijo exacto del `\|\| '...'`, lado a lado |
| `qa-ia-vs-fijo.mjs` | Mide si revivir la redacción con IA hizo a NETO más verboso, más lento o menos exacto |

#### Los nueve que no tenían exit code — arreglados el 09-ago-2026

Hasta ese día estos calculaban su veredicto (`noDuplicates`, `pastRowVisible`,
`secondSpaceAllowed`) y lo volcaban a stdout **saliendo 0 pase lo que pase**, así que
cablearlos a cualquier automatismo habría dado verde siempre. Hoy los nueve cierran con
`lib/veredicto.mjs`, que es el único lugar donde vive el convenio: **1** = afirmación
roja, **2** = no se pudo opinar, **0** = verde con al menos una afirmación evaluada.

Cada archivo declara sus propias afirmaciones (difieren de verdad entre un barrido de UI
y un round-trip de API, y esconderlas tras una abstracción común las volvería
irrevisables). Lo compartido es solo la precedencia, la antivacuidad y el `exitCode`.

**La antivacuidad es la mitad del valor, y no es teórica.** Cero afirmaciones evaluadas
sale **2**, no 0: sin ella, romper un barrido lo dejaba *más* verde. Dos casos medidos el
mismo día que se escribió: `qa-cat-dedup` corría con **una sola categoría** en el donut,
donde "no hay duplicados por mayúsculas" es cierto por construcción y no puede fallar; y
`qa-filter-effect` da 2 si ningún filtro trajo filas, porque "todo coincide" sobre cero
filas es verdad por vacío. Un verde ahí no dice nada, y decirlo es peor que callarse.

**Dos de estos dependen de un fixture que se auto-destruye.** `qa-espacios-config` y
`qa-espacios-gating-verify` afirman que a un Free le CIERRAN las features Pro, y el
usuario "QA Free" arranca su trial de 14 días con el primer gasto que cualquier otro
harness le registre. Durante el trial `plan` vale `premium`, así que abrirle todo pasa a
ser correcto y las aserciones se vuelven falsos positivos: la primera corrida con exit
code reportó **cinco** rojas, ninguna real. Los dos comprueban el plan contra la DB antes
de afirmar nada y salen 2 con el `UPDATE` exacto para restaurar el fixture.

| Harness | Qué afirma ahora | Cuándo correrlo |
|---|---|---|
| `qa-sweep.mjs` | Las dos mitades por separado: el dashboard (pestaña Anual, donut, diálogo de categoría, recurrentes) y transacciones. Cero errores de consola y cero 4xx/5xx en cada una. Los widgets de Pro solo se afirman fuera de `free` —en el muro no están porque el muro anda, y que el paywall se vea bien es `qa-gate.mjs free`, no se duplica— y los flags de búsqueda y edición en lote solo si la tabla trajo filas | Al tocar overview o transacciones |
| `qa-analysis-sweep.mjs` | Que las cuatro rutas de análisis rendericen (`len > 0`), sin errores de consola ni 4xx/5xx. Los 402/403 del plan `free` NO cuentan: ahí el gate está funcionando | Al tocar score, reportes, suscripciones o alertas |
| `qa-planning-sweep.mjs` | Consola y 4xx/5xx **por ruta** (saber cuál se rompió vale más que un contador global), más el invariante de metas: una meta completada no puede seguir contándose como activa (be62837) | Al tocar presupuestos, planes o deudas |
| `qa-espacios-config.mjs` | Los tres `*Allowed` que ya llevaban `// BUG if true` escrito al lado, más que la UI no ofrezca "Agregar regla" a un Free. Con precondición de fixture | Al tocar el gating de Espacios |
| `qa-espacios-gating-verify.mjs` | Las expectativas que los NOMBRES de campo ya declaraban (`create2_expect403`, `detIsPro_expectFalse`, `proBalance_expect80`). Un campo `_expect*` nuevo queda asertado solo, sin lista paralela que desincronizar. Con precondición de fixture | Al tocar "host paga" o el motor de reparto |
| `qa-filter-effect.mjs` | Que el filtro por método filtre de verdad, que Ingresos solo muestre ingresos, y que ordenar por monto ordene. Cada uno solo si su filtro trajo filas | Al tocar filtros u ordenamiento de transacciones |
| `qa-cat-dedup.mjs` | Que el donut no parta la misma categoría por mayúsculas. Exige 2+ categorías para poder afirmarlo | Al tocar la agrupación del donut |
| `qa-porrevisar-escape.mjs` | Que expandir el escape hatch traiga el backlog de meses previos y agregue filas. Si el hatch no está, sale 2: **no puede separar "se rompió" de "faltan las filas semilla"**, y esas las siembra `qa-por-revisar.mjs` | Al tocar "Por revisar" |
| `qa-susc-override.mjs` | El round-trip completo del override (renombrar, persistir tras reload, restablecer, volver al nombre original). Su cuarta afirmación es operativa: si restablecer no revierte, **queda basura en producción** y lo dice | Al tocar suscripciones u overrides |
| `qa-campana-total-exacto.mjs` | Que el `total` y los `tipos` de la campana sean los EXACTOS y no los de la lista capada en 20. **Siembra 5 filas viejas** en el usuario QA y las borra: sin eso no afirma nada, porque el QA tiene justo 20 avisos y con 20 el bug y el arreglo dan el mismo número. Corrido contra el prod anterior al fix dio 4/8; contra el posterior, 8/8 | Al tocar la campana, el listado de `notificaciones` o el fast-path de `/api/dashboard`. **NO va al canary**: escribe en producción y no puede romperse sin un commit — eso ya lo cubren `notificaciones-resumen.test.ts` y `route.test.ts` en el CI |
| `qa-soporte-feedback.mjs` | Que la QUEJA entre de verdad en `nlp_errors` (re-leida de la base, que es la unica asercion que el copy no puede fingir) y que ni ella ni el feedback repartan el celular personal de Favio. Trae sus DOS controles del detector: que VE el numero donde si esta, y que no lo inventa donde no — sin eso un detector roto pone todo en verde, que es el defecto registrado el 28-ago en docs/DEFECTOS.md. Limpia sus filas por ID (un DELETE con `like` sobre `nlp_errors` alcanzaria filas reales y el qa-guard lo rechaza); verificado que el conteo por tipo queda identico. Corrido contra prod: 11/11 | Al tocar la superficie de soporte (`social.js`, `moderacion.js`, `lib/support-tickets.js`) o el copy de contacto. **NO va al canary**: solo se rompe CON un commit, y un harness que nadie puede romper sin querer fabrica falsas alarmas |
| `qa-soporte-sin-respuesta.mjs` | Que un ticket sin contestar sobreviva al `/salir` de la persona (migración 095): por el webhook real con el usuario QA, `/soporte` → mensaje → `/salir` deja `sin_respuesta` y le dice que su pregunta sigue con el equipo; el mensaje siguiente lo contesta el bot y no el equipo (con una consulta, no "hola", que el webhook intercepta antes del ruteo); el aviso diario lo lista pasadas 2h; `/cerrar` del admin lo descarta sin escribirle a la persona. Telegram y WhatsApp capturados. Control: contra el CHECK viejo (sin la 095) sale 7 rojas de 16 | Al tocar `cerrarSesion`, los estados de `tickets_soporte` o el aviso diario. **NO va al canary**: solo se rompe CON un commit |

**Los que toman el plan por argumento hay que correrlos con LOS DOS.** `qa-sweep`,
`qa-analysis-sweep`, `qa-planning-sweep` y `qa-filter-effect` aceptan `pro|free`, y las
dos mitades afirman cosas distintas: en `free` el muro devuelve 402 y el navegador lo
registra tanto en la respuesta como en una línea de consola, así que el filtro que excusa
esas dos formas solo se ejercita ahí. Se pagó el mismo día: los bloques de veredicto se
verificaron corriendo solo `pro` y en `free` daban 11 de 12 rojas, todas falsas.

**Y tres que NO recibieron exit code, a propósito, porque no son harness:**

| Archivo | Qué es |
|---|---|
| `diag-load.mjs` | **Diagnóstico, y su nombre lo dice**: mide qué requests hacen lento el dashboard autenticado. No afirma nada porque no está para afirmar. Darle un exit code sería mentir sobre qué es |
| `diag-arranque.mjs` | El hermano de `diag-load`: ese reporta las 20 peticiones más LENTAS de una carga, este CUENTA cuántas de cada clase, sobre varias cargas y con A/B interleaved entre dos URLs. Es la pregunta "¿cuántas llamadas dispara el arranque?", que es distinta de "¿cuál tardó más". La primera corrida, el 30-ago-2026, encontró **24 prefetch RSC por carga** donde la nota del backlog decía 5. Tampoco afirma: los números que produce hay que leerlos con la dispersión al lado. **Ojo con los previews**: el entorno Preview de Vercel corre con `NEXT_PUBLIC_DEMO_MODE=true`, así que un preview sirve datos falsos y ni siquiera llama a `/api/dashboard` — comparar prod contra un preview con este harness mide dos productos distintos |
| `webhook-harness.mjs` | **La librería** que los E2E de WhatsApp importan (bootea el Express real, stubea `enviarWhatsapp`, firma como Meta). No se corre solo |

**`shot-*.mjs` / `*-shot.mjs` son one-offs, y no se commitean.** Capturan una
pantalla para un sprint concreto (un rediseño, un banner nuevo, una tarjeta
bloqueada) y su valor se agota cuando ese trabajo cierra. No afirman nada: no
tienen aserciones ni exit code útil. Dejarlos en el repo los convierte en
mantenimiento perpetuo de código que nadie va a volver a correr. Si necesitás
capturar algo, copiá el forjado de cookie de `qa-login.mjs` y borrá el archivo al
terminar. Por eso se eliminó `shot-gmail-bloqueado.mjs` en la ola 4.
