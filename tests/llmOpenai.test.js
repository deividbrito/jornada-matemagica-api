// Testes do formato "openai" (chat/completions) do llmClient — usado para testes
// gratuitos com Gemini, Groq ou Ollama. Offline: fetch simulado.
//   node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// Sem chave de propósito: no formato "openai" ela é opcional (Ollama).
Object.assign(process.env, {
  DB_HOST: 'x', DB_USER: 'x', DB_PASS: 'x', DB_NAME: 'x',
  LLM_PROVIDER: 'openai', LLM_BASE_URL: 'http://llm.test/v1/', LLM_MODEL: 'modelo-livre',
  LLM_MAX_RETRIES: '1', LLM_TIMEOUT_MS: '500',
  // vazia (e não apagada): o dotenv não sobrescreve variável já definida, então
  // a chave do .env da máquina não vaza para o teste.
  LLM_API_KEY: '',
  // idem para o Claude: aqui a cadeia deve ter só o provedor gratuito.
  ANTHROPIC_API_KEY: '',
});

const src = (p) => path.join(__dirname, '..', 'src', p);
const env = require(src('config/env.js'));
const llm = require(src('services/llmClient.js'));

let chamadas;
function stubFetch(...respostas) {
  chamadas = [];
  let i = 0;
  globalThis.fetch = async (url, init) => {
    chamadas.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const r = respostas[Math.min(i++, respostas.length - 1)];
    return {
      ok: r.status >= 200 && r.status < 300, status: r.status,
      headers: { get: (h) => (r.headers || {})[h.toLowerCase()] ?? null },
      json: async () => r.body,
    };
  };
}
const ok = (content, finish = 'stop') => ({
  status: 200,
  body: { model: 'modelo-livre', choices: [{ message: { role: 'assistant', content }, finish_reason: finish }],
          usage: { prompt_tokens: 120, completion_tokens: 30 } },
});

test('config: provedor openai sem chave conta como configurado (Ollama)', () => {
  assert.equal(env.llm.provider, 'openai');
  assert.equal(env.llm.baseUrl, 'http://llm.test/v1');
  assert.equal(llm.isConfigured(), true);
});

test('envia chat/completions com system + user e normaliza a resposta', async () => {
  stubFetch(ok('  Explicação.  '));
  const r = await llm.complete({ system: 'S', content: [{ type: 'text', text: 'parte 1' }, { type: 'text', text: 'parte 2' }] });
  const c = chamadas[0];
  assert.equal(c.url, 'http://llm.test/v1/chat/completions');
  assert.equal(c.headers.authorization, undefined); // sem chave → sem header
  assert.equal(c.headers['x-api-key'], undefined);
  assert.deepEqual(c.body.messages, [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'parte 1\n\nparte 2' }, // só texto → string única
  ]);
  assert.equal(c.body.model, 'modelo-livre');
  assert.equal(c.body.max_tokens, 400);
  assert.deepEqual(r.usage, { inputTokens: 120, outputTokens: 30 });
  assert.equal(r.text, 'Explicação.');
  assert.equal(r.stopReason, 'stop');
});

test('finish_reason "length" vira stopReason "max_tokens" (o serviço corta em fim de frase)', async () => {
  stubFetch(ok('Texto cortado no meio', 'length'));
  const r = await llm.complete({ system: 'S', content: 'U' });
  assert.equal(r.stopReason, 'max_tokens');
});

test('imagens viram partes image_url', () => {
  const parts = llm.toOpenAiContent([
    { type: 'text', text: 'Imagem 1:' },
    { type: 'image', source: { type: 'url', url: 'https://x.dev/a.png' } },
    { type: 'text', text: 'Pergunta' },
  ]);
  assert.deepEqual(parts, [
    { type: 'text', text: 'Imagem 1:' },
    { type: 'image_url', image_url: { url: 'https://x.dev/a.png' } },
    { type: 'text', text: 'Pergunta' },
  ]);
});

test('com chave, manda Authorization: Bearer', async () => {
  env.llm.apiKey = 'chave-gratis';
  try {
    stubFetch(ok('ok'));
    await llm.complete({ system: 'S', content: 'U' });
    assert.equal(chamadas[0].headers.authorization, 'Bearer chave-gratis');
  } finally {
    env.llm.apiKey = null;
  }
});

test('erro no formato do Gemini ([{ error }]) e do OpenAI ({ error }) aparece na mensagem', async () => {
  stubFetch({ status: 400, body: [{ error: { message: 'model not found' } }] });
  await assert.rejects(llm.complete({ system: 'S', content: 'U' }),
    (e) => e.type === 'invalid_request' && /model not found/.test(e.message));
  stubFetch({ status: 401, body: { error: { message: 'invalid api key' } } });
  await assert.rejects(llm.complete({ system: 'S', content: 'U' }), (e) => e.type === 'auth');
});

test('429 é repetido e depois funciona', async () => {
  stubFetch({ status: 429, body: {}, headers: { 'retry-after': '0.001' } }, ok('depois do limite'));
  const r = await llm.complete({ system: 'S', content: 'U' });
  assert.equal(r.text, 'depois do limite');
  assert.equal(r.attempts, 2);
});

test('sem LLM_MODEL no formato openai → erro de config claro', async () => {
  const modelo = env.llm.model;
  env.llm.model = null;
  try {
    assert.equal(llm.isConfigured(), false);
    await assert.rejects(llm.complete({ system: 'S', content: 'U' }), (e) => e.type === 'config' && /LLM_MODEL/.test(e.message));
  } finally {
    env.llm.model = modelo;
  }
});
