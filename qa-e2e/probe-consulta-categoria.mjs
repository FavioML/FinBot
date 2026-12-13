// Qué `datos.categoria` manda el clasificador REAL en las consultas por categoría (D-categoria,
// 13-dic-2026). Los tests mockean OpenAI, así que el nombre exacto que llega a los handlers de
// lectura —"Alimentacion" sin tilde, "comida", "Comida"— solo se ve llamando al modelo con el
// system prompt y las tools del árbol de trabajo (mismo método que probe-ayuda-temas.mjs).
//
// Read-only, cero DB. Desde app/:  node qa-e2e/probe-consulta-categoria.mjs [--n 3]
// Imprime intent + categoría + periodo por corrida, y cómo la resuelve `resolverCategoriaPersistida`.

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const N = Number(args.includes('--n') ? args[args.indexOf('--n') + 1] : 3);

const { openai } = require(path.join(appRoot, 'lib/ai.js'));
const { NETO_TOOLS, mapToolToIntent } = require(path.join(appRoot, 'handlers/neto-tools.js'));
const { resolverCategoriaPersistida } = require(path.join(appRoot, 'services/categories.js'));

function systemPrompt() {
  const src = fs.readFileSync(path.join(appRoot, 'handlers/message-processor.js'), 'utf8');
  const a = src.indexOf("content: 'Eres NETO");
  const fin = "sin_categoria.'";
  const b = src.indexOf(fin, a) + fin.length;
  if (a < 0 || b < fin.length) throw new Error('No encontré el system prompt del clasificador');
  const mE = ['', 'Enero', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const mesActual = 12, anioActual = 2026, hoyPeru = () => '2026-12-13';
  const usuario = { nombre: 'Ana' }, planUsuario = 'premium';
  void mE; void mesActual; void anioActual; void hoyPeru; void usuario; void planUsuario;
  // eslint-disable-next-line no-eval
  return eval(src.slice(a + 'content: '.length, b));
}
const SYSTEM = systemPrompt();

// `hist` simula el historial que el clasificador recibe en producción (últimos 4 turnos): es
// donde una categoría de la pregunta ANTERIOR podría colarse en una consulta que no nombra
// ninguna, y si eso pasa, reenrutar por categoría achicaría un resumen que nadie pidió achicar.
const H_COMIDA = [
  { role: 'user', content: 'cuanto gaste en comida este mes?' },
  { role: 'assistant', content: 'Llevas *S/ 284.00* en Alimentación este mes (12 movimientos).' },
];
const MENSAJES = [
  { msg: 'cuanto gaste este mes', control: true },
  { msg: 'resumen de la semana', control: true },
  { msg: 'mis gastos de diciembre', control: true },
  { msg: 'y en total este mes?', hist: H_COMIDA, control: true },
  { msg: 'cuánto gasté esta semana', hist: H_COMIDA, control: true },
  { msg: 'dame el resumen del mes', hist: H_COMIDA, control: true },
  'cuanto gaste en comida este mes?',
  '¿y en comida esta semana?',
  'cuánto llevo en comida esta semana',
  'gastos de alimentacion',
  'muéstrame mis gastos en comida',
  'cuanto he gastado en transporte',
  'cuánto gasté en educación este mes',
  'que gaste en salud',
];

async function clasificar(msg, hist = []) {
  for (let intento = 0; intento < 5; intento++) {
    try {
      const res = await openai.chat.completions.create({
        model: 'gpt-4o-mini', temperature: 0, tools: NETO_TOOLS, tool_choice: 'required',
        messages: [{ role: 'system', content: SYSTEM }, ...hist, { role: 'user', content: msg }],
      });
      const t = res.choices[0].message.tool_calls?.[0];
      if (!t) return { intencion: 'TEXTO', datos: {} };
      let a = {}; try { a = JSON.parse(t.function.arguments); } catch { /* se mapea igual */ }
      return mapToolToIntent(t.function.name, a);
    } catch (e) {
      if (/429|rate/i.test(e.message)) { await new Promise((r) => setTimeout(r, 2000 * (intento + 1))); continue; }
      return { intencion: 'ERR:' + e.message.slice(0, 40), datos: {} };
    }
  }
  return { intencion: 'ERR:429', datos: {} };
}

let colados = 0;
for (const caso of MENSAJES) {
  const { msg, hist, control } = typeof caso === 'string' ? { msg: caso } : caso;
  const corridas = [];
  for (let r = 0; r < N; r++) corridas.push(await clasificar(msg, hist));
  console.log('\n' + (control ? '[control' + (hist ? ', con historial' : '') + '] ' : '') + JSON.stringify(msg));
  if (control) colados += corridas.filter((c) => c.datos.categoria).length;
  for (const { intencion, datos } of corridas) {
    const cat = datos.categoria;
    const resuelta = cat ? ' -> ' + JSON.stringify(resolverCategoriaPersistida(cat)) : '';
    console.log('  ' + intencion.padEnd(24) + ' categoria=' + JSON.stringify(cat) + resuelta + ' periodo=' + JSON.stringify(datos.periodo));
  }
}

console.log('\nControles con categoría colada: ' + colados + ' (tienen que ser 0 para reenrutar por categoría sin mirar el mensaje)');
process.exitCode = colados ? 1 : 0;
