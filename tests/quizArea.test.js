// Filtro de várias áreas do ENEM em /api/quizzes/random. Offline: banco simulado.
//   node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

Object.assign(process.env, { DB_HOST: 'x', DB_USER: 'x', DB_PASS: 'x', DB_NAME: 'x' });

const src = (p) => path.join(__dirname, '..', 'src', p);

let consultas = [];
const dbStub = { query: async (sql, params) => { consultas.push({ sql, params }); return [[]]; } };
require.cache[require.resolve(src('config/db.js'))] = { id: 'db', filename: 'db', loaded: true, exports: dbStub };

const { randomQuery } = require(src('schemas/quiz.schema.js'));
const quizModel = require(src('models/quizModel.js'));
const validate = require(src('middlewares/validate.js'));

test('schema: área única e lista separada por vírgula viram lista sem repetição', () => {
  assert.deepEqual(randomQuery.parse({ area: 'matematica' }).area, ['matematica']);
  assert.deepEqual(
    randomQuery.parse({ area: 'matematica, linguagens,matematica' }).area,
    ['matematica', 'linguagens']
  );
  assert.equal(randomQuery.parse({}).area, undefined);
});

test('schema: área desconhecida ou vazia é recusada', () => {
  assert.equal(randomQuery.safeParse({ area: 'matematica,quimica' }).success, false);
  assert.equal(randomQuery.safeParse({ area: '' }).success, false);
  assert.equal(randomQuery.safeParse({ area: ',,' }).success, false);
});

test('model: várias áreas viram IN com um placeholder por área', async () => {
  consultas = [];
  await quizModel.getPoolIds({ campanha: 'medio', area: ['matematica', 'linguagens'] });
  const { sql, params } = consultas[0];
  assert.match(sql, /a\.codigo IN \(\?, \?\)/);
  assert.deepEqual(params, ['medio', 'matematica', 'linguagens']);
});

test('model: área como string (script explicar-erro) continua funcionando', async () => {
  consultas = [];
  await quizModel.getPoolIds({ area: 'matematica' });
  assert.match(consultas[0].sql, /a\.codigo IN \(\?\)/);
  assert.deepEqual(consultas[0].params, ['matematica']);
});

test('model: sem área não faz JOIN nem filtra área', async () => {
  consultas = [];
  await quizModel.getPoolIds({ campanha: 'medio' });
  assert.doesNotMatch(consultas[0].sql, /area_conhecimento/);
});

test('validate(query): o controller recebe os dados transformados (Express 5 tem req.query só leitura)', () => {
  // Simula o req do Express 5: `query` é um getter no protótipo, sem setter.
  const proto = { get query() { return { area: 'matematica,linguagens', id_assunto: '3' }; } };
  const req = Object.create(proto);
  let chamouNext = false;
  validate(randomQuery, 'query')(req, {}, () => { chamouNext = true; });
  assert.equal(chamouNext, true);
  assert.deepEqual(req.query.area, ['matematica', 'linguagens']);
  assert.equal(req.query.id_assunto, 3); // coerção para número também passa a valer
});
