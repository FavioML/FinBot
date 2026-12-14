// ¿El cuerpo VIGENTE de `borrar_cuenta_total` hace lo que el inventario del borrado dice?
//
// El canary (`qa-e2e/qa-borrado-estructura.mjs`) pregunta si la BASE tiene las FK clasificadas y
// si el cuerpo vivo es el del repo. Ninguno de los dos preguntaba si ese cuerpo BORRA lo que la
// lista llama 'borra': una tabla nueva con FK, clasificada 'borra' y sin su DELETE, pasaba el
// canary y la suite en verde, y lo delataba recién el `residual` de una baja real, con el dato de
// esa persona ya sobreviviendo a su baja. Es justo el caso de `agente_sombra` (migración 097),
// cuyo texto lleva cifras de la persona.
//
// Las fixtures de abajo son las formas de dejar un DELETE "presente" sin que borre. Cada una tiene
// que poner rojo al chequeo; si alguna pasa, el guard es decorativo.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { INVENTARIO, FUNCIONES_ESPERADAS, cuerpoVigente, verificarCuerpoBorrado } from '../../qa-e2e/lib/inventario-borrado.mjs';
import crypto from 'node:crypto';

const dir = path.join(__dirname, '..', '..', 'migrations');
const migraciones = fs.readdirSync(dir).filter((f) => f.endsWith('.sql'))
  .map((archivo) => ({ archivo, src: fs.readFileSync(path.join(dir, archivo), 'utf-8') }));
const vigente = cuerpoVigente(migraciones, 'borrar_cuenta_total');
const LINEA = '  DELETE FROM public.agente_sombra           WHERE usuario_id = p_usuario_id;\n';

describe('el cuerpo vigente del borrado hace lo que dice el inventario', () => {
  it('encuentra la definición vigente (antivacuidad)', () => {
    expect(vigente.archivo, 'ninguna migración define borrar_cuenta_total').toBeTruthy();
    expect(vigente.cuerpo && vigente.cuerpo.length).toBeGreaterThan(2000);
    expect(Object.values(INVENTARIO).filter(([, k]) => k === 'borra').length).toBeGreaterThan(20);
  });

  it('toda FK "borra" tiene su DELETE incondicional, y la allowlist del residual es exactamente lo "conserva"', () => {
    expect(verificarCuerpoBorrado(vigente.cuerpo)).toEqual([]);
  });

  it('el md5 que espera el canary es el del cuerpo vigente del repo', () => {
    // Si cambiás el cuerpo, el canary tiene que esperar el nuevo hash en el mismo commit; si no,
    // el día del deploy el canary grita "alguien la redefinió fuera del repo".
    const md5 = crypto.createHash('md5').update(vigente.cuerpo, 'utf8').digest('hex');
    expect(md5).toBe(FUNCIONES_ESPERADAS.borrar_cuenta_total.md5);
  });

  it('la vigente es la 097 y trae el DELETE de agente_sombra', () => {
    expect(vigente.archivo).toBe('097_agente_sombra.sql');
    expect(vigente.cuerpo).toContain(LINEA);
  });
});

describe('qué migración es la vigente', () => {
  // Un 098 que redefine la función SIN el DELETE tiene que ser el que se verifica, escriba la
  // cabecera como la escriba. Con la cadena exacta `CREATE OR REPLACE FUNCTION public.x(` un
  // `create or replace function` en minúsculas (16 migraciones del repo lo escriben así) quedaba
  // invisible y el guard seguía mirando la 097, en verde.
  const sinDelete = (vigente.cuerpo || '').replace(LINEA, '');
  const cabeceras = [
    'create or replace function public.borrar_cuenta_total(',
    'CREATE OR REPLACE FUNCTION borrar_cuenta_total(',
    'CREATE OR REPLACE FUNCTION public.borrar_cuenta_total (',
    'CREATE OR REPLACE FUNCTION "public"."borrar_cuenta_total"(',
    'CREATE OR REPLACE\nFUNCTION public.borrar_cuenta_total(',
    'CREATE FUNCTION public.borrar_cuenta_total(',
  ];
  for (const cab of cabeceras) {
    it(JSON.stringify(cab), () => {
      const m098 = { archivo: '098_ajuste.sql', src: 'DROP FUNCTION IF EXISTS public.borrar_cuenta_total(uuid, boolean);\n' + cab + 'p_usuario_id uuid, p_borrar_email_gmail boolean DEFAULT true)\nRETURNS jsonb LANGUAGE plpgsql AS $fn$' + sinDelete + '$fn$;\nGRANT EXECUTE ON FUNCTION public.borrar_cuenta_total(uuid, boolean) TO service_role;\n' };
      const v = cuerpoVigente([...migraciones, m098], 'borrar_cuenta_total');
      expect(v.archivo).toBe('098_ajuste.sql');
      expect(verificarCuerpoBorrado(v.cuerpo).some((p) => p.startsWith('agente_sombra.usuario_id'))).toBe(true);
    });
  }
});

describe('fixtures maliciosas: cada una reintroduce el defecto y TIENE que dar rojo', () => {
  const base = vigente.cuerpo || '';
  // Rojo = el chequeo nombra a agente_sombra, o declara que dejó de entender el cuerpo (un RETURN o
  // un EXCEPTION que hacen que lo que sigue no corra no se pueden atribuir a una tabla).
  const rojo = (cuerpo) => verificarCuerpoBorrado(cuerpo).some((p) => p.startsWith('agente_sombra.usuario_id') || /RETURN dentro de un BEGIN|EXCEPTION en su bloque exterior/.test(p));
  const casos = {
    'sin la línea': base.replace(LINEA, ''),
    'comentada con --': base.replace(LINEA, '  -- DELETE FROM public.agente_sombra WHERE usuario_id = p_usuario_id;\n'),
    'comentada en bloque': base.replace(LINEA, '  /* DELETE FROM public.agente_sombra WHERE usuario_id = p_usuario_id; */\n'),
    'con AND false': base.replace(LINEA, '  DELETE FROM public.agente_sombra WHERE usuario_id = p_usuario_id AND false;\n'),
    'con AND fecha imposible': base.replace(LINEA, "  DELETE FROM public.agente_sombra WHERE usuario_id = p_usuario_id AND created_at < '1900-01-01';\n"),
    'por la columna equivocada': base.replace(LINEA, '  DELETE FROM public.agente_sombra WHERE id = p_usuario_id;\n'),
    'por otra variable': base.replace(LINEA, '  DELETE FROM public.agente_sombra WHERE usuario_id = v_auth_id;\n'),
    'dentro de IF false': base.replace(LINEA, '  IF false THEN\n    DELETE FROM public.agente_sombra WHERE usuario_id = p_usuario_id;\n  END IF;\n'),
    'dentro del IF de p_borrar_email_gmail': base.replace(LINEA, '').replace('  IF p_borrar_email_gmail THEN\n', '  IF p_borrar_email_gmail THEN\n' + LINEA),
    'después de un RETURN agregado': base.replace(LINEA, '').replace('  v_purgadas := public.purgar_auditoria_usuario', "  RETURN '{}'::jsonb;\n" + LINEA + '  v_purgadas := public.purgar_auditoria_usuario'),
    'otra tabla con el mismo prefijo': base.replace(LINEA, '  DELETE FROM public.agente_sombra_vieja WHERE usuario_id = p_usuario_id;\n'),
    'dentro del LOOP del residual': base.replace(LINEA, '').replace('    EXECUTE format(', '    ' + LINEA.trim() + '\n    EXECUTE format('),
    // Las de abajo las encontró una revisión adversarial el 14-dic-2026 con el guard en VERDE.
    'en una rama de un CASE de sentencia': base.replace(LINEA, '  CASE WHEN p_borrar_email_gmail THEN\n    NULL;\n' + LINEA + '  ELSE NULL;\n  END CASE;\n'),
    'en un BEGIN … EXCEPTION que se traga el error': base.replace(LINEA, "  BEGIN\n    SET LOCAL lock_timeout = '2s';\n" + LINEA + "  EXCEPTION WHEN lock_not_available THEN\n    RAISE WARNING 'agente_sombra bloqueada, sigo';\n  END;\n"),
    'en un BEGIN … EXCEPTION WHEN others THEN NULL': base.replace(LINEA, "  BEGIN\n" + LINEA + "    RAISE EXCEPTION 'deshago';\n  EXCEPTION WHEN others THEN NULL;\n  END;\n"),
    'dentro de un IF cuyo texto dice END IF': base.replace(LINEA, "  IF false THEN\n    RAISE NOTICE 'paso END IF';\n" + LINEA + '  END IF;\n'),
    'dentro de un dollar-quote': base.replace(LINEA, '  PERFORM $q$ nota;\n' + LINEA + '  $q$;\n'),
    'dentro de un E-string con escape': base.replace(LINEA, "  RAISE NOTICE E'it\\'s; DELETE FROM public.agente_sombra WHERE usuario_id = p_usuario_id; it\\'s';\n"),
    // Segunda revisión adversarial (14-dic-2026), sobre el arreglo de la primera.
    'dentro de un IF que tiene otro IF adentro': base.replace(LINEA, "  IF v_conv > 0 THEN\n    IF v_whatsapp IS NOT NULL THEN\n      RAISE NOTICE 'x';\n    END IF;\n" + LINEA + '  END IF;\n'),
    'en un BEGIN … EXCEPTION con un IF adentro': base.replace(LINEA, "  BEGIN\n    IF v_conv > 1000 THEN\n      SET LOCAL lock_timeout = '2s';\n    END IF;\n" + LINEA + "  EXCEPTION WHEN lock_not_available THEN\n    RAISE WARNING 'sigo';\n  END;\n"),
    'después de un RETURN dentro de un BEGIN anidado': base.replace(LINEA, "  BEGIN\n    RETURN '{}'::jsonb;\n  END;\n" + LINEA),
    'con un EXCEPTION en el bloque exterior que contesta éxito': base.replace(/END;\s*$/, "EXCEPTION WHEN others THEN\n  RETURN jsonb_build_object('residual', '{}'::jsonb);\nEND;\n"),
    'con una tautología de variables en el OR': base.replace(LINEA, '  DELETE FROM public.agente_sombra WHERE usuario_id = p_usuario_id OR p_usuario_id = p_usuario_id;\n'),
    're-insertada después del DELETE': base.replace('  v_purgadas := public.purgar_auditoria_usuario', "  INSERT INTO public.agente_sombra (usuario_id, desenlace) VALUES (p_usuario_id, 'baja');\n  v_purgadas := public.purgar_auditoria_usuario"),
  };
  for (const [nombre, cuerpo] of Object.entries(casos)) {
    it(nombre, () => {
      expect(cuerpo, 'la fixture no cambió el cuerpo: no prueba nada').not.toBe(base);
      expect(rojo(cuerpo), 'el guard quedó VERDE con el DELETE neutralizado así: ' + nombre).toBe(true);
    });
  }

  it('esconderla en la allowlist del residual también es rojo', () => {
    const cuerpo = base.replace("'pagos.usuario_id',", "'pagos.usuario_id',\n      'agente_sombra.usuario_id',");
    expect(cuerpo).not.toBe(base);
    expect(verificarCuerpoBorrado(cuerpo).some((p) => p.includes('agente_sombra.usuario_id') && p.includes('allowlist'))).toBe(true);
  });

  it('un OR que amplía el borrado a OTRAS personas es rojo (el residual no lo ve: mira lo que sobrevive)', () => {
    const conv = '  DELETE FROM public.conversaciones          WHERE usuario_id = p_usuario_id;\n';
    expect(base).toContain(conv);
    for (const extra of ['OR true', 'OR usuario_id IS NOT NULL', 'OR (true OR whatsapp = v_whatsapp)']) {
      const cuerpo = base.replace(conv, '  DELETE FROM public.conversaciones WHERE usuario_id = p_usuario_id ' + extra + ';\n');
      expect(verificarCuerpoBorrado(cuerpo).some((p) => p.startsWith('conversaciones.usuario_id')), extra).toBe(true);
    }
  });

  it('una "conserva" que sale de la allowlist es rojo', () => {
    const cuerpo = base.replace("      'pagos.usuario_id',\n", '');
    expect(cuerpo).not.toBe(base);
    expect(verificarCuerpoBorrado(cuerpo).some((p) => p.startsWith('pagos.usuario_id'))).toBe(true);
  });

  it('clasificar una FK nueva como "borra" sin escribir su DELETE es rojo', () => {
    const inv = { ...INVENTARIO, 'tabla_nueva.usuario_id': ['c', 'borra'] };
    expect(verificarCuerpoBorrado(base, inv).some((p) => p.startsWith('tabla_nueva.usuario_id'))).toBe(true);
  });
});
