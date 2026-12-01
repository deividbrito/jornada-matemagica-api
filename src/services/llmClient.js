// src/services/llmClient.js
// Cliente fino de LLM para as explicações pós-erro. Fala dois formatos,
// escolhidos por LLM_PROVIDER (src/config/env.js):
//   - "anthropic" (padrão): API Messages da Anthropic (POST {base}/v1/messages);
//   - "openai": formato chat/completions (POST {base}/chat/completions), aceito
//     por provedores com plano gratuito (Google Gemini, Groq) e pelo Ollama
//     local — útil para testar sem custo.
//
// Sem SDK de propósito: é uma única chamada HTTP, o Node >= 20 já tem fetch
// global e assim não adicionamos dependência. Responsabilidades:
//   - autenticação e headers de cada formato;
//   - timeout por tentativa (AbortController);
//   - retentativas com backoff para falhas transitórias (429, 5xx, 529, rede);
//   - erros tipados (LlmError) para o chamador decidir o que fazer.
//
// O chamador sempre usa o formato de conteúdo da Anthropic (blocos text/image);
// o adaptador "openai" converte na ida e normaliza a resposta na volta.
//
// A chave NUNCA é logada nem incluída em mensagens de erro.

const env = require('../config/env');

const ANTHROPIC_VERSION = '2023-06-01';
const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);

class LlmError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, type?: string, retryable?: boolean, cause?: Error }} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'LlmError';
    this.status = info.status ?? null;   // HTTP status (null = falha de rede/timeout/config)
    this.type = info.type ?? 'unknown';  // 'config' | 'auth' | 'invalid_request' | 'rate_limit' | 'timeout' | 'network' | 'server' | 'empty'
    this.retryable = !!info.retryable;
    if (info.cause) this.cause = info.cause;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Anthropic exige chave. No formato "openai" a chave é opcional (o Ollama
// local não usa), mas o modelo precisa ser informado: não há padrão razoável.
function isConfigured() {
  if (env.llm.provider === 'openai') return !!env.llm.model;
  return !!env.llm.apiKey;
}

function configErrorMessage() {
  return env.llm.provider === 'openai'
    ? 'LLM_MODEL não configurado (obrigatório com LLM_PROVIDER=openai). Veja .env.example.'
    : 'LLM_API_KEY não configurada. Defina-a no .env (veja .env.example).';
}

function classify(status) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 400 || status === 404 || status === 413 || status === 422) return 'invalid_request';
  if (status >= 500) return 'server';
  return 'unknown';
}

// Espera antes da próxima tentativa: respeita Retry-After (segundos) quando
// existe; senão backoff exponencial com jitter (800ms, 1.6s, 3.2s...).
function backoffMs(attempt, retryAfterHeader) {
  const ra = Number(retryAfterHeader);
  if (Number.isFinite(ra) && ra > 0) return Math.min(ra * 1000, 15000);
  return Math.round(800 * 2 ** attempt + Math.random() * 300);
}

// ---------- adaptadores de formato ----------

const anthropicFormat = {
  url: () => `${env.llm.baseUrl}/v1/messages`,
  headers: () => ({
    'x-api-key': env.llm.apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
  }),
  body: ({ system, content, maxTokens, model, temperature }) => {
    const body = { model, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] };
    if (typeof temperature === 'number') body.temperature = temperature;
    return body;
  },
  parse: (data, body) => ({
    text: (Array.isArray(data.content) ? data.content : [])
      .filter((b) => b && b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim(),
    model: data.model || body.model,
    stopReason: data.stop_reason ?? null,
    usage: {
      inputTokens: data.usage?.input_tokens ?? null,
      outputTokens: data.usage?.output_tokens ?? null,
    },
  }),
};

// Blocos da Anthropic → conteúdo do chat/completions. Só texto vira uma string
// única (o formato mais aceito, inclusive por modelos locais sem visão); com
// imagem, vira lista de partes text/image_url.
function toOpenAiContent(content) {
  if (typeof content === 'string') return content;
  const blocos = Array.isArray(content) ? content : [];
  const temImagem = blocos.some((b) => b && b.type === 'image');
  if (!temImagem) {
    return blocos.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n\n');
  }
  return blocos
    .map((b) => {
      if (b.type === 'text') return { type: 'text', text: b.text };
      if (b.type === 'image' && b.source?.type === 'url') return { type: 'image_url', image_url: { url: b.source.url } };
      return null;
    })
    .filter(Boolean);
}

const openaiFormat = {
  url: () => `${env.llm.baseUrl}/chat/completions`,
  headers: () => (env.llm.apiKey ? { authorization: `Bearer ${env.llm.apiKey}` } : {}),
  body: ({ system, content, maxTokens, model, temperature }) => {
    const body = {
      model,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: toOpenAiContent(content) },
      ],
    };
    if (typeof temperature === 'number') body.temperature = temperature;
    return body;
  },
  parse: (data, body) => {
    const choice = Array.isArray(data.choices) ? data.choices[0] : null;
    const raw = choice?.message?.content;
    const text = typeof raw === 'string'
      ? raw.trim()
      : (Array.isArray(raw) ? raw.map((p) => p?.text || '').join('').trim() : '');
    // "length" = cortado pelo limite: mesmo significado do "max_tokens" da Anthropic.
    const finish = choice?.finish_reason ?? null;
    return {
      text,
      model: data.model || body.model,
      stopReason: finish === 'length' ? 'max_tokens' : finish,
      usage: {
        inputTokens: data.usage?.prompt_tokens ?? null,
        outputTokens: data.usage?.completion_tokens ?? null,
      },
    };
  },
};

const FORMATS = { anthropic: anthropicFormat, openai: openaiFormat };

async function singleRequest(fmt, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // globalThis.fetch lido no momento da chamada (facilita stub em testes).
    return await globalThis.fetch(fmt.url(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...fmt.headers() },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

// Mensagem de erro da API, nos formatos conhecidos: { error: { message } }
// (Anthropic, OpenAI, Groq, Ollama) e [{ error: { message } }] (Gemini).
async function apiErrorMessage(res) {
  try {
    const data = await res.json();
    const obj = Array.isArray(data) ? data[0] : data;
    return obj?.error?.message || '';
  } catch (_) {
    return ''; // corpo não-JSON
  }
}

/**
 * Envia uma mensagem ao modelo e devolve o texto da resposta.
 *
 * @param {object} opts
 * @param {string} opts.system                    instruções de sistema
 * @param {string|Array<object>} opts.content     texto ou blocos (text/image, formato Anthropic) da mensagem do usuário
 * @param {number} [opts.maxTokens]
 * @param {string} [opts.model]
 * @param {number} [opts.temperature]             só enviado se informado (alguns modelos restringem)
 * @returns {Promise<{ text: string, model: string, stopReason: string|null,
 *                     usage: { inputTokens: number|null, outputTokens: number|null },
 *                     attempts: number }>}
 * @throws {LlmError}
 */
async function complete({ system, content, maxTokens, model, temperature }) {
  if (!isConfigured()) {
    throw new LlmError(configErrorMessage(), { type: 'config' });
  }

  const fmt = FORMATS[env.llm.provider] || anthropicFormat;
  const body = fmt.body({
    system,
    content,
    maxTokens: maxTokens || env.llm.maxTokens,
    model: model || env.llm.model,
    temperature,
  });

  const maxAttempts = env.llm.maxRetries + 1;
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let retryAfter = null;
    try {
      const res = await singleRequest(fmt, body, env.llm.timeoutMs);

      if (res.ok) {
        const out = fmt.parse(await res.json(), body);
        if (!out.text) {
          throw new LlmError('O modelo devolveu uma resposta vazia.', { type: 'empty' });
        }
        return { ...out, attempts: attempt + 1 };
      }

      // Resposta com erro HTTP: extrai a mensagem da API (sem eco da chave).
      const apiMessage = await apiErrorMessage(res);
      retryAfter = res.headers.get('retry-after');
      const type = classify(res.status);
      lastError = new LlmError(
        `LLM respondeu HTTP ${res.status}${apiMessage ? `: ${apiMessage}` : ''}`,
        { status: res.status, type, retryable: RETRYABLE_STATUS.has(res.status) }
      );
      if (!lastError.retryable) throw lastError;
    } catch (err) {
      if (err instanceof LlmError) {
        if (!err.retryable) throw err;
        lastError = err;
      } else if (err && err.name === 'AbortError') {
        lastError = new LlmError(`LLM não respondeu em ${env.llm.timeoutMs} ms.`, { type: 'timeout', retryable: true });
      } else {
        lastError = new LlmError(`Falha de rede ao chamar o LLM: ${err && err.message}`, { type: 'network', retryable: true, cause: err });
      }
    }

    if (attempt < maxAttempts - 1) await sleep(backoffMs(attempt, retryAfter));
  }

  throw lastError;
}

module.exports = { complete, isConfigured, LlmError, toOpenAiContent };
