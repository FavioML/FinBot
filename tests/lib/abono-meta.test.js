import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { abonoAMetaDicho } = require('../../lib/abono-meta');

// La forma de "ahorré X para <meta>" (15-dic-2026). Lo que entra va a `abonar_meta`, que resuelve el
// nombre y pregunta si no calza; lo que no entra sigue por el camino de antes. El comportamiento
// contra la base vive en tests/handlers/resolucion-de-filas.test.js.
describe('abonoAMetaDicho', () => {
  it.each([
    ['ahorré 200 para el viaje', 200, 'el viaje'],
    ['ahorre 50 para la laptop', 50, 'la laptop'],
    ['Ahorré 150 para el viaje a Cusco!', 150, 'el viaje a Cusco'],
    ['ahorré 200 para mi meta Viaje a Cusco', 200, 'mi meta Viaje a Cusco'],
    ['ya ahorré S/ 1,500 para el viaje 😊', 1500, 'el viaje'],
    ['ahorré 1.500 para el viaje', 1500, 'el viaje'],
    ['ahorré 1,500.50 para el viaje', 1500.5, 'el viaje'],
    ['ahorré 99.90 para el viaje', 99.9, 'el viaje'],
    ['hoy separé 100 pal viaje', 100, 'viaje'],
    ['junté 80 soles para la moto', 80, 'la moto'],
    ['guardé 300 para la meta de navidad', 300, 'la meta de navidad'],
    ['ahorré 2mil para la moto', 2000, 'la moto'],
    ['ahorré 2k para la laptop', 2000, 'la laptop'],
    ['ahorré 2 mil soles para la laptop', 2000, 'la laptop'],
    ['ahorré 200 soles para Viaje 2027', 200, 'Viaje 2027'],
    ['ahorré 200 para Viaje a Cusco y Machu Picchu', 200, 'Viaje a Cusco y Machu Picchu'],
    // Una cifra que no se lee sin adivinar: abona igual a la meta, pero el handler pregunta cuánto.
    ['ahorré 1 500 para el viaje', null, 'el viaje'],
    // Una cifra con un operador pegado: el normalizado lo vuelve espacio y se leía el primer número
    // ("100+50" grababa 100; segunda revisión del 15-dic). Se pregunta cuánto.
    ['ahorré 100+50 para el viaje', null, 'el viaje'],
    ['ahorré 100 + 50 para el viaje', null, 'el viaje'],
    ['ahorré 100*2 para el viaje', null, 'el viaje'],
    ['ahorré 100-20 para el viaje', null, 'el viaje'],
    ['ahorré S/.200 para el viaje', 200, 'el viaje'],
    ['ahorré s/ 50.5 para el viaje', 50.5, 'el viaje'],
  ])('"%s" → abono de %s a "%s"', (msg, monto, nombre) => {
    expect(abonoAMetaDicho(msg)).toEqual({ monto, nombre_meta: nombre });
  });

  it.each([
    'ahorré 200',                                     // sin "para": no hay a qué abonar
    'ahorré 20 con el cupón',                         // un descuento
    'ahorré 20 en la compra',                         // un descuento
    'ahorré $100 para el viaje',                      // dólares: la meta no tiene moneda
    'ahorré 100 dólares para el viaje',
    'ahorré 200 para el viaje y gasté 30 en taxi',    // dos movimientos
    'ahorré 200 para el viaje, 30 en taxi',
    'ahorré 200 para el viaje\ngasté 30 en taxi',
    // Revisión adversarial del 15-dic: con un salto, el nombre salía del ÚLTIMO "para" y abonaba a Laptop.
    'ahorré 200 para el viaje\n50 para la laptop',
    'Ahorré 200 para el viaje\r\nY 50 para la laptop',
    'ahorré 200 para Viaje Cusco\nseparé 50 para la laptop',
    // Una pregunta no escribe.
    '¿ahorré 200 para el viaje?',
    'ya ahorré 200 para el viaje?',
    // Otro movimiento detrás de separadores que el primer corte no veía.
    'ahorré 200 para el viaje pero gasté 30 en taxi',
    'Ahorre 200 para el viaje. Me pagaron 300',
    'ahorré 200 para el viaje / gasté 30 en taxi',
    'ahorré 200 para el viaje + 30 de taxi',
    'ahorré 200 para el viaje & 50 para la laptop',
    'ahorré 200 para el viaje - 30 en taxi',
    'ahorré 200 para el viaje más 30 del taxi',
    // Sin una palabra que nombre CUÁL meta: con una sola, abonaba a esa sin que la nombraran.
    'ahorré 200 para mí',
    'ahorre 100 para mi',
    'ahorre 100 para los',
    'ahorré 300 para mis ahorros',
    'ahorré 300 para el plan',
    'Y aparte en movilidad gasté 17',                 // "aparte" es el adverbio (mensaje real)
    'quiero ahorrar 1500 para un viaje',              // crear una meta
    'aboné 200 a mi meta del viaje',                  // ya va a abonar_meta por el clasificador
    'gasté 200 para el viaje',
    'me pagaron 200 para el viaje',
    '¿cuánto ahorré para el viaje?',
    '',
  ])('"%s" no es un abono por forma', (msg) => {
    expect(abonoAMetaDicho(msg)).toBeNull();
  });
});

describe('nombreDeMetaEnElTexto · el nombre en la posición del nombre (15-dic, fila 560)', () => {
  const { nombreDeMetaEnElTexto } = require('../../lib/abono-meta');
  it('lee las dos formas cerradas', () => {
    expect(nombreDeMetaEnElTexto('aboné 200 a mi meta del viaje')).toEqual({ nombre: 'viaje', monto: 200 });
    expect(nombreDeMetaEnElTexto('Aboné 2k a la meta Viaje a Cusco.')).toEqual({ nombre: 'Viaje a Cusco', monto: 2000 });
    expect(nombreDeMetaEnElTexto('ahorré 200 para el viaje')).toEqual({ nombre: 'el viaje', monto: 200 });
    expect(nombreDeMetaEnElTexto('separé 100 para mi meta de la laptop')).toEqual({ nombre: 'mi meta de la laptop', monto: 100 });
    expect(nombreDeMetaEnElTexto('aboné 100+50 a mi meta del viaje')).toEqual({ nombre: 'viaje', monto: null });
  });
  it('fuera de las formas, sin decir cuál, o con otro movimiento detrás: null', () => {
    for (const m of [
      'aboné 200 a la laptop, el viaje lo dejo para después', 'aboné 50 a la meta', 'aboné 200 a la meta 2027',
      'aboné 200 a mi meta del viaje y 100 a la laptop', '¿aboné 200 a mi meta del viaje?', 'aboné 200 a mi meta del viaje\n50 a la laptop',
      'aboné $200 a mi meta del viaje', 'saque 100 del cajero para el viaje', 'saqué 100 de la meta del viaje', 'gasté 50 en el viaje',
      'ahorré 100 para mis ahorros', 'aboné 200 a mi meta: el viaje, no la meta laptop', 'aboné 200 € a mi meta del viaje',
    ]) expect(nombreDeMetaEnElTexto(m), m).toBeNull();
  });
});
