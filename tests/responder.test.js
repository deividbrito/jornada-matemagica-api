// POST /api/historico/responder, embaralhamento das alternativas e chave do
// rate limit. Offline: banco e modelos simulados.
//   node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

Object.assign(process.env, {
  DB_HOST: 'x', DB_USER: 'x', DB_PASS: 'x', DB_NAME: 'x',
  JWT_SECRET: 'segredo-de-teste',
});

const src = (p) => path.join(__dirname, '..', 'src', p);
const stub = (rel, exports) => {
  require.cache[require.resolve(src(rel))] = { id: rel, filename: rel, loaded: true, exports };
};

stub('config/db.js', { query: async () => { throw new Error('db não deveria ser chamado'); } });

// --- modelos simulados, configurados por teste --------------------------------
let alternativas;      // { [id]: { id_quiz, eh_correta } }
let acertouHoje;       // resposta de hasRecentCorrect
let salvas;            // respostas gravadas
let xpConcedido;       // chamadas a awardForCorrectAnswer

stub('models/historicoModel.js', {
  checkAlternative: async (idAlt, idQuiz) => {
    const a = alternativas[idAlt];
    return a && a.id_quiz === idQuiz ? { eh_correta: a.eh_correta } : undefined;
  },
  hasRecentCorrect: async () => acertouHoje,
  saveResponse: async (r) => { salvas.push(r); },
  getCorrectAlternativeId: async () => 11,
});

let quizAlternativas = [];
stub('models/quizModel.js', {
  getDificuldadeById: async () => [[{ dificuldade: '2' }]],
  getFeedbackByQuizId: async () => [[{ explicacao: 'Porque sim.' }]],
  getPoolIds: async () => [[{ id: 1 }]],
  getPlayableById: async () => [[{ id: 1, pergunta: 'P?', dificuldade: '2', files: null }]],
  getAlternativesByQuizId: async () => [quizAlternativas],
});

stub('services/xpService.js', {
  awardForCorrectAnswer: async (idJogador, info) => {
    xpConcedido.push({ idJogador, ...info });
    return { xpGained: 14, rankedUp: false };
  },
});

const controller = require(src('controllers/historicoController.js'));
const quizService = require(src('services/quizService.js'));
const { identifyClient } = require(src('middlewares/rateLimit.js'));
const { signToken } = require(src('utils/jwt.js'));

async function responder(body, user) {
  const res = {
    statusCode: 200,
    body: undefined,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  let erro = null;
  await controller.submitAnswer({ body, user }, res, (e) => { erro = e; });
  return { res, erro };
}

const USER = { sub: 5, sid: 9 };

test.beforeEach(() => {
  alternativas = {
    10: { id_quiz: 1, eh_correta: 0 },
    11: { id_quiz: 1, eh_correta: 1 },
    99: { id_quiz: 2, eh_correta: 1 }, // correta, mas de OUTRA questão
  };
  acertouHoje = false;
  salvas = [];
  xpConcedido = [];
});

test('alternativa de outra questão → 404, sem gravar nem dar XP', async () => {
  const { res, erro } = await responder({ id_quiz: 1, id_alternativa_escolhida: 99, tempo_resposta_ms: 3000 }, USER);
  assert.equal(erro, null);
  assert.equal(res.statusCode, 404);
  assert.equal(salvas.length, 0);
  assert.equal(xpConcedido.length, 0);
});

test('primeiro acerto do dia grava e concede XP', async () => {
  const { res } = await responder({ id_quiz: 1, id_alternativa_escolhida: 11, tempo_resposta_ms: 3000 }, USER);
  assert.equal(res.body.foi_correta, true);
  assert.equal(salvas.length, 1);
  assert.equal(xpConcedido.length, 1);
  assert.equal(xpConcedido[0].dificuldade, '2');
  assert.ok(res.body.xp);
});

test('acerto repetido em 24h grava, mas não concede XP de novo', async () => {
  acertouHoje = true;
  const { res } = await responder({ id_quiz: 1, id_alternativa_escolhida: 11, tempo_resposta_ms: 3000 }, USER);
  assert.equal(res.body.foi_correta, true);
  assert.equal(salvas.length, 1);
  assert.equal(xpConcedido.length, 0);
  assert.equal(res.body.xp, null);
});

test('erro devolve a alternativa correta e não concede XP', async () => {
  const { res } = await responder({ id_quiz: 1, id_alternativa_escolhida: 10, tempo_resposta_ms: 3000 }, USER);
  assert.equal(res.body.foi_correta, false);
  assert.equal(res.body.id_alternativa_correta, 11);
  assert.equal(xpConcedido.length, 0);
});

test('convidado: valida sem gravar nem dar XP', async () => {
  const { res } = await responder({ id_quiz: 1, id_alternativa_escolhida: 11, tempo_resposta_ms: 3000 }, undefined);
  assert.equal(res.body.foi_correta, true);
  assert.equal(salvas.length, 0);
  assert.equal(xpConcedido.length, 0);
});

test('embaralhamento: a alternativa correta cai em cada posição ~1/5 das vezes', async () => {
  // Cadastrada sempre na 1ª posição (como no import do ENEM, A..E).
  quizAlternativas = [1, 2, 3, 4, 5].map((id) => ({ id, texto: String(id), file: null, eh_correta: id === 1 ? 1 : 0 }));
  const N = 5000;
  const posicoes = [0, 0, 0, 0, 0];
  for (let i = 0; i < N; i++) {
    const q = await quizService.getRandom({});
    posicoes[q.options.findIndex((o) => o.id === 1)]++;
  }
  for (const n of posicoes) {
    const frac = n / N;
    assert.ok(frac > 0.16 && frac < 0.24, `distribuição viciada: ${posicoes.join(', ')}`);
  }
});

test('rate limit: token válido conta por jogador; sem token ou inválido, por IP', () => {
  const run = (authorization) => {
    const req = { headers: authorization ? { authorization } : {}, ip: '1.2.3.4' };
    identifyClient(req, {}, () => {});
    return req;
  };
  const logado = run(`Bearer ${signToken({ id_jogador: 42, id_sessao: 7 })}`);
  assert.equal(logado.rateLimitKey, 'u:42');
  assert.equal(logado.rateLimitIsUser, true);

  assert.equal(run().rateLimitKey, 'ip:1.2.3.4');
  const invalido = run('Bearer lixo');
  assert.equal(invalido.rateLimitKey, 'ip:1.2.3.4');
  assert.equal(invalido.rateLimitIsUser, false);
});
