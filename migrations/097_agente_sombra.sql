-- 097 · `agente_sombra`: las dos respuestas de cada turno del agente en sombra, cubiertas por el
-- borrado de cuenta.
--
-- Etapa 2 del agente de Neto (`memory/reports/neto-agente-2026-12-13.md`, "Recomendación por
-- etapas"). Con `NETO_AGENTE=sombra` la persona recibe la respuesta del router y el agente corre en
-- paralelo sin escribir nada; para comparar las dos con datos reales hay que guardarlas. El texto
-- lleva cifras de la persona, así que no puede ir al log (los logs no pasan por el borrado): va a
-- esta tabla, que `borrar_cuenta_total` vacía por `usuario_id` como a `conversaciones`.
--
-- Qué guarda: el mensaje, el intent que eligió el router, la respuesta del router (la que se
-- envió), la del agente, las herramientas con sus argumentos, si saltó la guarda de cifras y con
-- qué cifras, latencia y tokens. Lo escribe solo `handlers/agente/sombra.js`.
--
-- Sin trigger de auditoría a propósito: `trg_audit_borrado` copia filas borradas a
-- `borrados_auditoria`, y esta tabla es telemetría de un experimento, no plata. Con el trigger el
-- borrado de cuenta MOVERÍA el texto en vez de borrarlo (la lección de la 073).
--
-- Vida útil: la de la etapa 2. Cuando se lea el resultado (nota de `memory/reports/`), se decide
-- si sigue; si no, `DROP TABLE` en una migración nueva junto con su línea en `borrar_cuenta_total`.
--
-- `borrar_cuenta_total`: el cuerpo de abajo es el de `082_espejo_funciones_borrado.sql` (el que
-- corre) con UNA línea nueva, el DELETE de `agente_sombra` después del de `conversaciones`. El md5
-- vivo cambia y `qa-e2e/lib/inventario-borrado.mjs` lleva el nuevo en el mismo commit.

CREATE TABLE IF NOT EXISTS public.agente_sombra (
  id                 bigserial PRIMARY KEY,
  created_at         timestamptz NOT NULL DEFAULT now(),
  usuario_id         uuid NOT NULL REFERENCES public.usuarios(id) ON DELETE CASCADE,
  mensaje            text,
  intent_router      text,
  respuesta_router   text,
  respuesta_agente   text,
  desenlace          text NOT NULL,
  motivo_derivar     text,
  herramientas       jsonb NOT NULL DEFAULT '[]'::jsonb,
  guarda_sobrantes   jsonb,
  propuesta          jsonb,
  error              text,
  latencia_agente_ms integer,
  llamadas           integer,
  tokens_prompt      integer,
  tokens_cached      integer,
  tokens_completion  integer,
  modelo             text
);

CREATE INDEX IF NOT EXISTS agente_sombra_usuario_idx ON public.agente_sombra (usuario_id);
CREATE INDEX IF NOT EXISTS agente_sombra_created_idx ON public.agente_sombra (created_at);

-- RLS sin políticas: nadie con la llave anon ni con sesión de la webapp la lee. El backend escribe
-- con service_role, que no pasa por RLS.
ALTER TABLE public.agente_sombra ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agente_sombra FROM anon, authenticated;

COMMENT ON TABLE public.agente_sombra IS
  'Etapa 2 del agente (NETO_AGENTE=sombra): respuesta del router y del agente por turno. Lleva cifras de la persona: la vacía borrar_cuenta_total. Ver migrations/097 y handlers/agente/sombra.js.';

-- Una sombra puede seguir en vuelo (hasta 45 s) cuando la persona borra su cuenta. La lápida
-- de `usuarios` sobrevive, así que la FK no frena ese insert y la fila quedaría con el mensaje
-- y las cifras de alguien que ya pidió la baja. Se descarta en la base, en el mismo statement:
-- la lápida se escribe dentro de la transacción de borrar_cuenta_total, así que después de su
-- commit cualquier insert ve cuenta_borrada_at puesto. La carrera de los dos a la vez la cierra el
-- FOR KEY SHARE, que choca con el FOR UPDATE con que borrar_cuenta_total toma la fila primero: si
-- el borrado llegó antes, este SELECT espera su commit y relee la fila ya con la marca; si el
-- insert llegó antes, el borrado espera y su DELETE de agente_sombra (snapshot nuevo por
-- sentencia) ya ve la fila. RETURN NULL descarta la fila sin error: es la respuesta correcta.
CREATE OR REPLACE FUNCTION public.agente_sombra_descarta_borradas()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_borrada timestamptz;
BEGIN
  -- El bloqueo va sobre la fila SIN filtrar por la marca: con `AND cuenta_borrada_at IS NOT NULL`
  -- dentro del SELECT, una fila todavía sin marcar no se bloquea, no se espera al borrado en curso
  -- y la carrera queda abierta.
  SELECT cuenta_borrada_at INTO v_borrada
    FROM public.usuarios WHERE id = NEW.usuario_id FOR KEY SHARE;
  IF v_borrada IS NOT NULL THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.agente_sombra_descarta_borradas() FROM public, anon, authenticated;

DROP TRIGGER IF EXISTS trg_agente_sombra_descarta_borradas ON public.agente_sombra;
CREATE TRIGGER trg_agente_sombra_descarta_borradas
  BEFORE INSERT ON public.agente_sombra
  FOR EACH ROW EXECUTE FUNCTION public.agente_sombra_descarta_borradas();

CREATE OR REPLACE FUNCTION public.borrar_cuenta_total(p_usuario_id uuid, p_borrar_email_gmail boolean DEFAULT true)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_whatsapp   text;
  v_email      text;
  v_auth_id    uuid;
  v_ya         timestamptz;
  v_tx         integer;
  v_deudas     integer;
  v_conv       integer;
  v_purgadas   integer;
  v_espacios   uuid[];
  v_metas      uuid[];
  v_gastos     uuid[];
  v_n          bigint;
  v_residual   jsonb := '{}'::jsonb;
  r            record;
BEGIN
  IF p_usuario_id IS NULL THEN
    RAISE EXCEPTION 'borrar_cuenta_total: p_usuario_id no puede ser null';
  END IF;

  SELECT whatsapp, email, supabase_auth_id, cuenta_borrada_at
    INTO v_whatsapp, v_email, v_auth_id, v_ya
  FROM public.usuarios WHERE id = p_usuario_id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'borrar_cuenta_total: no existe el usuario %', p_usuario_id;
  END IF;

  IF v_ya IS NOT NULL THEN
    RETURN jsonb_build_object(
      'usuario_id', p_usuario_id, 'ya_borrada', true, 'cuenta_borrada_at', v_ya,
      'transacciones', 0, 'deudas', 0, 'conversaciones', 0,
      'auditoria_purgada', 0, 'email_gmail_borrado', false, 'tenia_auth', false,
      'residual', '{}'::jsonb
    );
  END IF;

  SELECT count(*) INTO v_tx     FROM public.transacciones  WHERE usuario_id = p_usuario_id;
  SELECT count(*) INTO v_deudas FROM public.deudas         WHERE usuario_id = p_usuario_id;
  SELECT count(*) INTO v_conv   FROM public.conversaciones WHERE usuario_id = p_usuario_id;

  UPDATE public.deudas SET deuda_vinculada_id = NULL
  WHERE deuda_vinculada_id IN (SELECT id FROM public.deudas WHERE usuario_id = p_usuario_id);

  SELECT coalesce(array_agg(s.id), '{}') INTO v_espacios
    FROM public.shared_spaces s
   WHERE s.created_by = p_usuario_id
     AND NOT EXISTS (SELECT 1 FROM public.space_members  m WHERE m.space_id = s.id AND m.user_id IS DISTINCT FROM p_usuario_id)
     AND NOT EXISTS (SELECT 1 FROM public.space_expenses e WHERE e.space_id = s.id AND e.paid_by IS DISTINCT FROM p_usuario_id)
     AND NOT EXISTS (SELECT 1 FROM public.space_settlements t WHERE t.space_id = s.id);

  DELETE FROM public.space_expenses    WHERE space_id = ANY(v_espacios);
  DELETE FROM public.space_settlements WHERE space_id = ANY(v_espacios);
  UPDATE public.metas_ahorro SET space_id = NULL WHERE space_id = ANY(v_espacios);
  DELETE FROM public.shared_spaces     WHERE id       = ANY(v_espacios);
  DELETE FROM public.space_members     WHERE user_id  = p_usuario_id;

  SELECT coalesce(array_agg(m.id), '{}') INTO v_metas
    FROM public.metas_ahorro m
   WHERE m.usuario_id = p_usuario_id
     AND NOT EXISTS (SELECT 1 FROM public.meta_aportes a
                      WHERE a.meta_id = m.id AND coalesce(a.usuario_id, m.usuario_id) <> p_usuario_id)
     AND NOT EXISTS (SELECT 1 FROM public.meta_participantes q
                      WHERE q.meta_id = m.id AND coalesce(q.usuario_id, m.usuario_id) <> p_usuario_id);

  SELECT coalesce(array_agg(g.id), '{}') INTO v_gastos
    FROM public.gastos_compartidos g
   WHERE g.creador_id = p_usuario_id
     AND NOT EXISTS (SELECT 1 FROM public.gasto_participantes p
                      WHERE p.gasto_id = g.id AND coalesce(p.usuario_id, g.creador_id) <> p_usuario_id);

  DELETE FROM public.deuda_abonos WHERE deuda_id IN (SELECT id FROM public.deudas WHERE usuario_id = p_usuario_id);
  DELETE FROM public.deudas       WHERE usuario_id = p_usuario_id;

  DELETE FROM public.meta_participantes  WHERE usuario_id = p_usuario_id;
  DELETE FROM public.metas_ahorro        WHERE id = ANY(v_metas);
  DELETE FROM public.gastos_compartidos  WHERE id = ANY(v_gastos);
  DELETE FROM public.logros              WHERE usuario_id = p_usuario_id;

  DELETE FROM public.presupuestos          WHERE usuario_id = p_usuario_id;
  DELETE FROM public.categorias_usuario    WHERE usuario_id = p_usuario_id;
  DELETE FROM public.reglas_comercio       WHERE usuario_id = p_usuario_id;
  DELETE FROM public.recurrentes_overrides WHERE usuario_id = p_usuario_id;
  DELETE FROM public.spending_alerts       WHERE user_id    = p_usuario_id;
  DELETE FROM public.survey_events         WHERE user_id    = p_usuario_id;
  DELETE FROM public.neto_scores           WHERE user_id    = p_usuario_id;

  DELETE FROM public.notification_deliveries WHERE usuario_id = p_usuario_id;
  DELETE FROM public.notificaciones          WHERE usuario_id = p_usuario_id;
  DELETE FROM public.conversaciones          WHERE usuario_id = p_usuario_id;
  DELETE FROM public.agente_sombra           WHERE usuario_id = p_usuario_id;
  DELETE FROM public.gmail_excluidos         WHERE usuario_id = p_usuario_id;

  DELETE FROM public.errores
  WHERE usuario_id = p_usuario_id OR (v_whatsapp IS NOT NULL AND whatsapp = v_whatsapp);
  DELETE FROM public.tickets_soporte
  WHERE usuario_id = p_usuario_id OR (v_whatsapp IS NOT NULL AND whatsapp = v_whatsapp);
  DELETE FROM public.nlp_errors
  WHERE usuario_id = p_usuario_id OR (v_whatsapp IS NOT NULL AND whatsapp = v_whatsapp);

  DELETE FROM public.webapp_otp
  WHERE (v_auth_id  IS NOT NULL AND supabase_auth_id  = v_auth_id)
     OR (v_email    IS NOT NULL AND lower(email)      = lower(v_email))
     OR (v_whatsapp IS NOT NULL AND (whatsapp_claimed = v_whatsapp OR whatsapp_verified = v_whatsapp));

  DELETE FROM public.referidos WHERE referrer_id = p_usuario_id;
  UPDATE public.referidos SET referido_id = NULL WHERE referido_id = p_usuario_id;

  DELETE FROM public.transacciones_eliminadas WHERE usuario_id = p_usuario_id;
  DELETE FROM public.transacciones WHERE usuario_id = p_usuario_id;

  UPDATE public.pagos SET comprobante_url = NULL, notas = NULL WHERE usuario_id = p_usuario_id;

  UPDATE public.usuarios SET
    whatsapp             = NULL,
    nombre               = NULL,
    email                = NULL,
    bsuid                = NULL,
    ref_code             = NULL,
    supabase_auth_id     = NULL,
    gmail_access_token   = NULL,
    gmail_refresh_token  = NULL,
    gmail_token_expiry   = NULL,
    recordatorios_activos = false,
    onboarding_paso      = 0,
    onboarding_completado = false,
    cuenta_borrada_at    = COALESCE(cuenta_borrada_at, now())
  WHERE id = p_usuario_id;

  IF p_borrar_email_gmail THEN
    UPDATE public.gmail_cuentas
       SET email = NULL, access_token = NULL, refresh_token = NULL, token_expiry = NULL,
           activa = false, updated_at = now()
     WHERE usuario_id = p_usuario_id;
  ELSE
    UPDATE public.gmail_cuentas
       SET access_token = NULL, refresh_token = NULL, token_expiry = NULL,
           activa = false, updated_at = now()
     WHERE usuario_id = p_usuario_id;
  END IF;

  v_purgadas := public.purgar_auditoria_usuario(p_usuario_id, 'baja_de_cuenta');

  FOR r IN
    SELECT c.conrelid::regclass::text AS tabla, a.attname AS col
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'f' AND c.confrelid = 'public.usuarios'::regclass
  LOOP
    CONTINUE WHEN (r.tabla || '.' || r.col) IN (
      'pagos.usuario_id',
      'gmail_cuentas.usuario_id',
      'shared_spaces.created_by',
      'space_expenses.paid_by',
      'space_settlements.from_user',
      'space_settlements.to_user',
      'metas_ahorro.usuario_id',
      'meta_aportes.usuario_id',
      'gastos_compartidos.creador_id',
      'gasto_participantes.usuario_id'
    );
    EXECUTE format('SELECT count(*) FROM %s WHERE %I = $1', r.tabla, r.col)
      INTO v_n USING p_usuario_id;
    IF v_n > 0 THEN
      v_residual := v_residual || jsonb_build_object(r.tabla || '.' || r.col, v_n);
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'usuario_id',        p_usuario_id,
    'ya_borrada',        false,
    'transacciones',     v_tx,
    'deudas',            v_deudas,
    'conversaciones',    v_conv,
    'auditoria_purgada', v_purgadas,
    'email_gmail_borrado', p_borrar_email_gmail,
    'tenia_auth',        v_auth_id IS NOT NULL,
    'residual',          v_residual
  );
END;
$fn$;

REVOKE ALL ON FUNCTION public.borrar_cuenta_total(uuid, boolean) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.borrar_cuenta_total(uuid, boolean) TO service_role;
