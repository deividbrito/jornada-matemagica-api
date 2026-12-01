// src/services/llmClient.js
// Cliente de LLM das explicações pós-erro, com provedores em ORDEM DE PRIORIDADE:
//
//   1. Claude (Anthropic), pelo SDK oficial — se ANTHROPIC_API_KEY estiver
//      definida (ou a config antiga LLM_PROVIDER=anthropic + LLM_API_KEY);
//   2. provedor gratuito no formato chat/completions (Google Gemini, Groq,
//      Ollama local) — se LLM_PROVIDER=openai + LLM_MODEL.
//
// complete() tenta o 1º; se ele falhar por qualquer motivo (fora do ar, cota,
// recusa, chave inválida...), segue para o próximo. Sem chave do Claude, a
// cadeia é só o gratuito — o mesmo comportamento de antes.
//
// Outras responsabilidades:
//   - prazo total da cadeia (LLM_TOTAL_TIMEOUT_MS), dividido entre as tentativas;
//   - "pausa" do Claude depois de uma falha que tende a se repetir (fora do ar,
//     cota, chave inválida): por alguns segundos/minutos os pedidos vão direto
//     para o gratuito, sem esperar o Claude falhar de novo a cada explicação;
//   - erros tipados (LlmError) para o chamador decidir o que fazer.
//
// O chamador usa o formato de conteúdo da Anthropic (blocos text/image com
// source.type "url"); o adaptador do gratuito converte na ida e normaliza a volta.
//
// A chave NUNCA é logada nem incluída em mensagens de erro.

const Anthropic = require('@anthropic-ai/sdk').default;
const env = require('../config/env');

const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
// Abaixo disso não vale começar uma tentativa nova dentro do prazo.
const MIN_ATTEMPT_MS = 1500;
// Beta do fallback do lado da Anthropic: se o modelo pedido recusar por
// política, a própria API refaz a chamada num modelo substituto.
const SERVER_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

class LlmError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, type?: string, retryable?: boolean, provider?: string, cause?: Error }} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'LlmError';
    this.status = info.status ?? null;   // HTTP status (null = falha de rede/timeout/config)
    // 'config' | 'auth' | 'invalid_request' | 'rate_limit' | 'timeout' | 'network'
    // | 'server' | 'empty' | 'refusal' | 'paused'
    this.type = info.type ?? 'unknown';
    this.retryable = !!info.retryable;
    this.provider = info.provider ?? null; // 'claude' | 'gratuito'
    if (info.cause) this.cause = info.cause;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function classify(status) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 400 || status === 404 || status === 413 || status === 422) return 'invalid_request';
  if (status >= 500) return 'server';
  return 'unknown';
}

const claudeConfigured = () => !!env.claude.apiKey;
// No formato "openai" a chave é opcional (o Ollama local não usa), mas o modelo
// precisa ser informado: não há padrão razoável.
const freeConfigured = () => env.llm.provider === 'openai' && !!env.llm.model;

// =====================================================================
// 1) Claude — SDK oficial da Anthropic
// =====================================================================

// Pausa depois de falhas que tendem a se repetir. Recusa, pedido inválido e
// resposta vazia são do pedido em si: não pausam.
const PAUSA_MS = { auth: 10 * 60 * 1000, rate_limit: 60 * 1000, server: 30 * 1000, timeout: 30 * 1000, network: 30 * 1000 };
let claudePausadoAte = 0;
const claudePausado = () => Date.now() < claudePausadoAte;

let claudeClient = null;
let claudeClientSig = null;
function getClaudeClient() {
  // Recriado se a config mudar (os testes alteram env em tempo de execução).
  const sig = `${env.claude.apiKey}|${env.claude.baseUrl || ''}`;
  if (!claudeClient || claudeClientSig !== sig) {
    claudeClient = new Anthropic({
      apiKey: env.claude.apiKey,
      // Explícito: não herdar um ANTHROPIC_AUTH_TOKEN perdido no ambiente.
      authToken: null,
      ...(env.claude.baseUrl ? { baseURL: env.claude.baseUrl } : {}),
      // fetch lido a cada chamada: permite simular a API nos testes.
      fetch: (...args) => globalThis.fetch(...args),
    });
    claudeClientSig = sig;
  }
  return claudeClient;
}

// Retentativas do SDK (429/5xx/rede). Com o gratuito na fila, nenhuma: ele
// assume na hora em vez de o jogador esperar o Claude de novo.
function claudeMaxRetries() {
  if (env.claude.maxRetries !== null && env.claude.maxRetries !== undefined) return env.claude.maxRetries;
  return freeConfigured() ? 0 : 2;
}

function fromSdkError(err, timeoutMs) {
  if (err instanceof LlmError) return err;
  const provider = 'claude';
  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    return new LlmError(`Claude não respondeu em ${timeoutMs} ms.`, { type: 'timeout', retryable: true, provider, cause: err });
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new LlmError(`Falha de rede ao chamar o Claude: ${err.message}`, { type: 'network', retryable: true, provider, cause: err });
  }
  if (err instanceof Anthropic.APIError && err.status) {
    const apiMessage = err.error?.error?.message || '';
    return new LlmError(`Claude respondeu HTTP ${err.status}${apiMessage ? `: ${apiMessage}` : ''}`, {
      status: err.status, type: classify(err.status), retryable: RETRYABLE_STATUS.has(err.status), provider,
    });
  }
  return new LlmError(`Falha ao chamar o Claude: ${err && err.message}`, { type: 'network', provider, cause: err });
}

async function claudeComplete({ system, content, deadline }) {
  const restante = deadline - Date.now();
  if (restante < MIN_ATTEMPT_MS) {
    throw new LlmError('Sem tempo restante para chamar o Claude.', { type: 'timeout', provider: 'claude' });
  }
  const timeoutMs = Math.min(env.claude.timeoutMs, restante);
  let maxRetries = claudeMaxRetries();
  // Só repete se as tentativas cabem no prazo.
  if (restante < timeoutMs * (maxRetries + 1)) maxRetries = 0;

  let msg;
  try {
    msg = await getClaudeClient().beta.messages.create(
      {
        model: env.claude.model,
        max_tokens: env.claude.maxTokens,
        system,
        messages: [{ role: 'user', content }],
        // Pensamento adaptativo fica no padrão do modelo; o esforço controla a profundidade.
        output_config: { effort: env.claude.effort },
        betas: [SERVER_FALLBACK_BETA],
        // Recusa por política → a API tenta o substituto padrão do modelo.
        // Em modelo sem esse recurso, segue só com o pedido (sem erro).
        fallbacks: 'default',
      },
      { timeout: timeoutMs, maxRetries }
    );
  } catch (err) {
    throw fromSdkError(err, timeoutMs);
  }

  // Sempre checar a recusa antes de ler o conteúdo (pode vir com 200).
  if (msg.stop_reason === 'refusal') {
    const categoria = msg.stop_details?.category || 'sem categoria';
    throw new LlmError(`Claude recusou o pedido (${categoria}).`, { type: 'refusal', provider: 'claude' });
  }

  const text = (Array.isArray(msg.content) ? msg.content : [])
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
  if (!text) throw new LlmError('O Claude devolveu uma resposta vazia.', { type: 'empty', provider: 'claude' });

  return {
    text,
    model: msg.model || env.claude.model,
    stopReason: msg.stop_reason ?? null,
    usage: {
      inputTokens: msg.usage?.input_tokens ?? null,
      outputTokens: msg.usage?.output_tokens ?? null,
    },
    attempts: 1,
  };
}

// =====================================================================
// 2) Gratuito — formato chat/completions (Gemini, Groq, Ollama)
// =====================================================================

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

// Espera antes da próxima tentativa: respeita Retry-After (segundos) quando
// existe; senão backoff exponencial com jitter (800ms, 1.6s, 3.2s...).
function backoffMs(attempt, retryAfterHeader) {
  const ra = Number(retryAfterHeader);
  if (Number.isFinite(ra) && ra > 0) return Math.min(ra * 1000, 15000);
  return Math.round(800 * 2 ** attempt + Math.random() * 300);
}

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
// (OpenAI, Groq, Ollama) e [{ error: { message } }] (Gemini).
async function apiErrorMessage(res) {
  try {
    const data = await res.json();
    const obj = Array.isArray(data) ? data[0] : data;
    return obj?.error?.message || '';
  } catch (_) {
    return ''; // corpo não-JSON
  }
}

async function freeComplete({ system, content, maxTokens, temperature, deadline }) {
  const fmt = openaiFormat;
  const body = fmt.body({
    system,
    content,
    maxTokens: maxTokens || env.llm.maxTokens,
    model: env.llm.model,
    temperature,
  });
  const provider = 'gratuito';

  const maxAttempts = env.llm.maxRetries + 1;
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const restante = deadline - Date.now();
    if (restante < MIN_ATTEMPT_MS) {
      if (!lastError) lastError = new LlmError('Sem tempo restante para chamar o LLM.', { type: 'timeout', provider });
      break;
    }
    const timeoutMs = Math.min(env.llm.timeoutMs, restante);
    let retryAfter = null;
    try {
      const res = await singleRequest(fmt, body, timeoutMs);

      if (res.ok) {
        const out = fmt.parse(await res.json(), body);
        if (!out.text) {
          throw new LlmError('O modelo devolveu uma resposta vazia.', { type: 'empty', provider });
        }
        return { ...out, attempts: attempt + 1 };
      }

      // Resposta com erro HTTP: extrai a mensagem da API (sem eco da chave).
      const apiMessage = await apiErrorMessage(res);
      retryAfter = res.headers.get('retry-after');
      lastError = new LlmError(
        `LLM respondeu HTTP ${res.status}${apiMessage ? `: ${apiMessage}` : ''}`,
        { status: res.status, type: classify(res.status), retryable: RETRYABLE_STATUS.has(res.status), provider }
      );
      if (!lastError.retryable) throw lastError;
    } catch (err) {
      if (err instanceof LlmError) {
        if (!err.retryable) throw err;
        lastError = err;
      } else if (err && err.name === 'AbortError') {
        lastError = new LlmError(`LLM não respondeu em ${timeoutMs} ms.`, { type: 'timeout', retryable: true, provider });
      } else {
        lastError = new LlmError(`Falha de rede ao chamar o LLM: ${err && err.message}`, { type: 'network', retryable: true, provider, cause: err });
      }
    }

    if (attempt < maxAttempts - 1) {
      const espera = backoffMs(attempt, retryAfter);
      // Não espera além do prazo: sem tempo para outra tentativa, para aqui.
      if (Date.now() + espera + MIN_ATTEMPT_MS > deadline) break;
      await sleep(espera);
    }
  }

  throw lastError;
}

// =====================================================================
// Cadeia
// =====================================================================

const CLAUDE = { name: 'claude', label: 'Claude', complete: claudeComplete };
const GRATUITO = { name: 'gratuito', label: 'provedor gratuito', complete: freeComplete };

function provedores({ only } = {}) {
  const lista = [];
  if (claudeConfigured()) lista.push(CLAUDE);
  if (freeConfigured()) lista.push(GRATUITO);
  return only ? lista.filter((p) => p.name === only) : lista;
}

function isConfigured() {
  return provedores().length > 0;
}

function isClaudeConfigured() {
  return claudeConfigured();
}

// Explicação gerada por algum modelo Claude? (inclui o substituto do fallback
// da Anthropic, que também é Claude.)
function isClaudeModel(modelo) {
  return /^claude/i.test(String(modelo || ''));
}

// Para o log da partida: ordem e modelos, sem chaves.
function describe() {
  const partes = provedores().map((p) =>
    p === CLAUDE ? `Claude (${env.claude.model})` : `gratuito (${env.llm.model} em ${env.llm.baseUrl})`
  );
  return partes.length ? partes.join(' → ') : 'nenhum provedor configurado';
}

function configErrorMessage(only) {
  if (only === 'claude') return 'Claude não configurado (defina ANTHROPIC_API_KEY).';
  return 'Nenhum provedor de IA configurado: defina ANTHROPIC_API_KEY (Claude) e/ou ' +
    'LLM_PROVIDER=openai + LLM_MODEL (gratuito). Veja .env.example.';
}

/**
 * Envia uma mensagem ao 1º provedor disponível da cadeia e devolve o texto.
 *
 * @param {object} opts
 * @param {string} opts.system                    instruções de sistema
 * @param {string|Array<object>} opts.content     texto ou blocos (text/image, formato Anthropic) da mensagem do usuário
 * @param {number} [opts.maxTokens]               só para o gratuito (o Claude usa ANTHROPIC_MAX_TOKENS)
 * @param {number} [opts.temperature]             só para o gratuito, e só se informado
 * @param {number} [opts.deadline]                timestamp limite (padrão: agora + LLM_TOTAL_TIMEOUT_MS)
 * @param {'claude'|'gratuito'} [opts.only]       usa só esse provedor (sem fallback)
 * @returns {Promise<{ text: string, model: string, stopReason: string|null,
 *                     usage: { inputTokens: number|null, outputTokens: number|null },
 *                     attempts: number, provider: string,
 *                     falhas: Array<{ provider: string, type: string, message: string }> }>}
 * @throws {LlmError} o erro do último provedor tentado
 */
async function complete(opts) {
  const { only } = opts;
  const cadeia = provedores({ only });
  if (!cadeia.length) {
    throw new LlmError(configErrorMessage(only), { type: 'config' });
  }

  const deadline = opts.deadline ?? Date.now() + env.llm.totalTimeoutMs;
  const falhas = [];
  let ultimoErro = null;

  for (let i = 0; i < cadeia.length; i++) {
    const p = cadeia[i];
    const proximo = cadeia[i + 1];

    // Pausa só pula o Claude quando há o que usar no lugar: o próximo da fila,
    // ou (only: 'claude', troca de cache) a explicação que já está guardada.
    if (p === CLAUDE && claudePausado() && (proximo || only === 'claude')) {
      ultimoErro = new LlmError('Claude em pausa após falhas recentes.', { type: 'paused', provider: 'claude' });
      falhas.push({ provider: p.name, type: ultimoErro.type, message: ultimoErro.message });
      continue;
    }

    try {
      const r = await p.complete({ ...opts, deadline });
      return { ...r, provider: p.name, falhas };
    } catch (err) {
      const e = err instanceof LlmError
        ? err
        : new LlmError(`Falha ao chamar o ${p.label}: ${err && err.message}`, { type: 'network', provider: p.name, cause: err });
      if (!e.provider) e.provider = p.name;
      if (p === CLAUDE && PAUSA_MS[e.type]) claudePausadoAte = Date.now() + PAUSA_MS[e.type];
      falhas.push({ provider: p.name, type: e.type, message: e.message });
      ultimoErro = e;
      if (proximo) console.warn(`[llm] ${p.label} falhou (${e.type}): ${e.message} — usando ${proximo.label}.`);
    }
  }

  throw ultimoErro;
}

// Só para testes: zera a pausa do Claude e o cliente em cache.
function _resetEstado() {
  claudePausadoAte = 0;
  claudeClient = null;
  claudeClientSig = null;
}

module.exports = {
  complete,
  isConfigured,
  isClaudeConfigured,
  isClaudeModel,
  describe,
  LlmError,
  toOpenAiContent,
  _resetEstado,
};
