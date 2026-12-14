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

describe('fixtures maliciosas: cada una reintroduce el defecto y TIENE que dar rojo', () => {
  const base = vigente.cuerpo || '';
  const rojo = (cuerpo) => verificarCuerpoBorrado(cuerpo).some((p) => p.startsWith('agente_sombra.usuario_id'));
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
