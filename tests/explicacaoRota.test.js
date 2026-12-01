// Testes do handler POST /api/historico/explicacao. Offline: serviço e banco simulados.
//   node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

Object.assign(process.env, {
  DB_HOST: 'x', DB_USER: 'x', DB_PASS: 'x', DB_NAME: 'x',
  LLM_PROVIDER: 'anthropic', // fixo: não depender do .env da máquina (dotenv não sobrescreve)
  LLM_API_KEY: 'chave-de-teste', LLM_BASE_URL: 'http://llm.test', LLM_MODEL: 'modelo-teste',
  // vazias: a chave/modelo do Claude no .env da máquina não entram no teste
  ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: '', ANTHROPIC_BASE_URL: '',
});

const src = (p) => path.join(__dirname, '..', 'src', p);
const stub = (rel, exports) => {
  require.cache[require.resolve(src(rel))] = { id: rel, filename: rel, loaded: true, exports };
};

stub('config/db.js', { query: async () => { throw new Error('db não deveria ser chamado'); } });

let gerar; // comportamento do serviço por teste
stub('services/explicacaoService.js', { gerarExplicacaoPosErro: (args) => gerar(args) });

const env = require(src('config/env.js'));
const { LlmError } = require(src('services/llmClient.js'));
const controller = require(src('controllers/historicoController.js'));

async function chamar(body) {
  const res = {
    statusCode: 200,
    body: undefined,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  let erro = null;
  await controller.explicarErro({ body }, res, (e) => { erro = e; });
  return { res, erro };
}

const BODY = { id_quiz: 7, id_alternativa_escolhida: 31 };

test('devolve só o texto e a origem (nunca o contexto com gabarito)', async () => {
  let recebido;
  gerar = async (args) => {
    recebido = args;
    return { texto: 'Você confundiu área com perímetro.', origem: 'cache', contexto: { alternativas: [{ eh_correta: 1 }] } };
  };
  const { res, erro } = await chamar(BODY);
  assert.equal(erro, null);
  assert.deepEqual(recebido, { idQuiz: 7, idAlternativaEscolhida: 31 });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { explicacao: 'Você confundiu área com perímetro.', origem: 'cache' });
});

test('falha do LLM vira 503 sem vazar a mensagem interna', async () => {
  gerar = async () => { throw new LlmError('LLM respondeu HTTP 529: overloaded', { type: 'server', status: 529 }); };
  const { res, erro } = await chamar(BODY);
  assert.equal(erro, null);
  assert.equal(res.statusCode, 503);
  assert.doesNotMatch(res.body.error, /529|overloaded/);
});

test('erros de validação do serviço (400/404) seguem para o errorHandler', async () => {
  const e400 = Object.assign(new Error('A alternativa escolhida está correta'), { status: 400 });
  gerar = async () => { throw e400; };
  const { res, erro } = await chamar(BODY);
  assert.equal(erro, e400);
  assert.equal(res.body, undefined);
});

test('sem nenhum provedor de IA responde 503 e nem chama o serviço', async () => {
  // Neste arquivo só o Claude está configurado (LLM_PROVIDER=anthropic):
  // sem a chave dele, a cadeia fica vazia.
  const chave = env.claude.apiKey;
  env.claude.apiKey = null;
  let chamou = false;
  gerar = async () => { chamou = true; };
  try {
    const { res } = await chamar(BODY);
    assert.equal(res.statusCode, 503);
    assert.equal(chamou, false);
  } finally {
    env.claude.apiKey = chave;
  }
});
