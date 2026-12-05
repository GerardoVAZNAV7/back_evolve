import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSender } from '../src/mailer.js';

test('parseSender separa nombre y correo del remitente', () => {
  assert.deepEqual(parseSender('Evolve <evolve.app@gmail.com>'), {
    name: 'Evolve',
    email: 'evolve.app@gmail.com',
  });
  assert.deepEqual(parseSender('"Evolve App" <no-reply@dominio.com>'), {
    name: 'Evolve App',
    email: 'no-reply@dominio.com',
  });
  assert.deepEqual(parseSender('solo@correo.com'), { email: 'solo@correo.com' });
  assert.deepEqual(parseSender('<solo@correo.com>'), { email: 'solo@correo.com' });
});
