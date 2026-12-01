// Cadeia de provedores do llmClient: Claude (prioridade) → gratuito (fallback).
// Offline: as duas APIs são simuladas pelo fetch global.
//   node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

Object.assign(process.env, {
  DB_HOST: 'x', DB_USER: 'x', DB_PASS: 'x', DB_NAME: 'x',
  // 1) Claude
  ANTHROPIC_API_KEY: 'chave-claude', ANTHROPIC_BASE_URL: 'http://claude.test', ANTHROPIC_MODEL: 'claude-opus-5-5',
  ANTHROPIC_TIMEOUT_MS: '2000', ANTHROPIC_MAX_RETRIES: '', ANTHROPIC_EFFORT: '',
  // 2) gratuito
  LLM_PROVIDER: 'openai', LLM_BASE_URL: 'http://gratis.test/v1', LLM_MODEL: 'gemini-teste',
  LLM_API_KEY: 'chave-gratis', LLM_MAX_RETRIES: '0', LLM_TIMEOUT_MS: '2000',
  LLM_TOTAL_TIMEOUT_MS: '',
});

const src = (p) => path.join(__dirname, '..', 'src', p);
const env = require(src('config/env.js'));
const llm = require(src('services/llmClient.js'));

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const claudeOk = (text) => json(200, {
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
  content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 50, output_tokens: 20 },
});
const gratisOk = (text) => json(200, {
  model: 'gemini-teste', choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 40, completion_tokens: 10 },
});

// Roteia por host: cada teste diz como cada provedor responde.
let chamadas;
function stub({ claude, gratis }) {
  chamadas = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('http://claude.test/')) { chamadas.push('claude'); return claude(); }
    if (u.startsWith('http://gratis.test/')) { chamadas.push('gratis'); return gratis(); }
    throw new Error(`chamada inesperada: ${u}`);
  };
}

const naoChamar = () => { throw new Error('não deveria ser chamado'); };

test.beforeEach(() => llm._resetEstado());

test('ordem: Claude primeiro; com sucesso, o gratuito nem é chamado', async () => {
  stub({ claude: () => claudeOk('do Claude'), gratis: naoChamar });
  const r = await llm.complete({ system: 'S', content: 'U' });
  assert.equal(r.text, 'do Claude');
  assert.equal(r.provider, 'claude');
  assert.deepEqual(r.falhas, []);
  assert.deepEqual(chamadas, ['claude']);
});

test('Claude fora do ar (5xx) → segue com o gratuito, sem retentar o Claude', async () => {
  stub({ claude: () => json(529, { error: { type: 'overloaded_error', message: 'Overloaded' } }), gratis: () => gratisOk('do gratuito') });
  const r = await llm.complete({ system: 'S', content: 'U' });
  assert.equal(r.text, 'do gratuito');
  assert.equal(r.provider, 'gratuito');
  assert.equal(r.falhas[0].provider, 'claude');
  assert.equal(r.falhas[0].type, 'server');
  // com o gratuito na fila, o Claude não é repetido (0 retentativas automáticas)
  assert.deepEqual(chamadas, ['claude', 'gratis']);
});

test('Claude recusa o pedido → segue com o gratuito', async () => {
  stub({
    claude: () => json(200, { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [],
      stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'bio' }, usage: { input_tokens: 1, output_tokens: 0 } }),
    gratis: () => gratisOk('do gratuito'),
  });
  const r = await llm.complete({ system: 'S', content: 'U' });
  assert.equal(r.provider, 'gratuito');
  assert.equal(r.falhas[0].type, 'refusal');
});

test('chave do Claude recusada → gratuito, e o Claude fica em pausa nas próximas', async () => {
  stub({ claude: () => json(401, { error: { type: 'authentication_error', message: 'invalid x-api-key' } }), gratis: () => gratisOk('ok') });
  const r1 = await llm.complete({ system: 'S', content: 'U' });
  assert.equal(r1.provider, 'gratuito');
  assert.ok(!r1.falhas[0].message.includes('chave-claude')); // não vaza a chave
  const r2 = await llm.complete({ system: 'S', content: 'U' });
  assert.equal(r2.provider, 'gratuito');
  assert.equal(r2.falhas[0].type, 'paused');
  assert.deepEqual(chamadas, ['claude', 'gratis', 'gratis']); // 2ª vez nem tentou o Claude
});

test('pedido inválido no Claude não pausa (é do pedido, não do serviço)', async () => {
  stub({ claude: () => json(400, { error: { type: 'invalid_request_error', message: 'bad image' } }), gratis: () => gratisOk('ok') });
  await llm.complete({ system: 'S', content: 'U' });
  await llm.complete({ system: 'S', content: 'U' });
  assert.deepEqual(chamadas, ['claude', 'gratis', 'claude', 'gratis']);
});

test('os dois falham → erro do último (gratuito), com as falhas de cada um', async () => {
  stub({ claude: () => json(500, { error: { message: 'boom' } }), gratis: () => json(503, { error: { message: 'indisponível' } }) });
  await assert.rejects(llm.complete({ system: 'S', content: 'U' }), (e) => {
    assert.equal(e.provider, 'gratuito');
    assert.equal(e.type, 'server');
    return true;
  });
});

test('only: "claude" não cai no gratuito', async () => {
  stub({ claude: () => json(500, { error: { message: 'boom' } }), gratis: naoChamar });
  await assert.rejects(llm.complete({ system: 'S', content: 'U', only: 'claude' }), (e) => e.provider === 'claude');
  assert.deepEqual(chamadas, ['claude']);
});

test('sem chave do Claude: só o gratuito (comportamento de antes)', async () => {
  const chave = env.claude.apiKey;
  env.claude.apiKey = null;
  try {
    stub({ claude: naoChamar, gratis: () => gratisOk('só gratuito') });
    const r = await llm.complete({ system: 'S', content: 'U' });
    assert.equal(r.provider, 'gratuito');
    assert.equal(llm.isClaudeConfigured(), false);
    assert.match(llm.describe(), /^gratuito \(gemini-teste/);
  } finally {
    env.claude.apiKey = chave;
  }
});

test('prazo esgotado: não começa tentativa nova', async () => {
  stub({ claude: naoChamar, gratis: naoChamar });
  await assert.rejects(llm.complete({ system: 'S', content: 'U', deadline: Date.now() + 100 }), (e) => e.type === 'timeout');
  assert.deepEqual(chamadas, []);
});

test('describe: mostra a ordem e os modelos, sem chaves', () => {
  const d = llm.describe();
  assert.match(d, /^Claude \(claude-opus-5-5\) → gratuito \(gemini-teste/);
  assert.ok(!/chave/.test(d));
});

test('isClaudeModel reconhece modelos Claude (inclui o substituto do fallback)', () => {
  assert.equal(llm.isClaudeModel('claude-opus-5-5'), true);
  assert.equal(llm.isClaudeModel('claude-haiku-5-5'), true);
  assert.equal(llm.isClaudeModel('gemini-3.5-flash-lite'), false);
  assert.equal(llm.isClaudeModel(null), false);
});
