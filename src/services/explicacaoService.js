// src/services/explicacaoService.js
// Gera a explicação pedagógica curta exibida depois que o jogador ERRA.
//
// Fluxo (gerarExplicacaoPosErro):
//   1. carrega questão + alternativas (+ explicação do professor, se houver);
//   2. valida: a alternativa pertence à questão e é realmente ERRADA;
//   3. consulta o cache (explicacao_ia) — mesma questão + mesma alternativa errada
//      + mesma versão de prompt + mesmo conteúdo = mesma explicação, sem custo;
//   4. cache miss → monta o prompt, chama o LLM, higieniza e salva no cache.
//
// `explicarContexto` é o núcleo sem banco (usado também pelo modo --demo do CLI).

const crypto = require('crypto');
const env = require('../config/env');
const llm = require('./llmClient');
const { PROMPT_VERSAO, montarPrompt } = require('../prompts/explicacaoPosErro');

// Teto de segurança da resposta (o prompt já pede ~70-100 palavras).
const MAX_CHARS = 900;

// require preguiçoso: o modo --demo roda sem abrir conexão com o MySQL.
const model = () => require('../models/explicacaoModel');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const ehCorreta = (alt) => alt.eh_correta == 1 || alt.eh_correta === true;

function parseFiles(files) {
  if (Array.isArray(files)) return files;
  if (typeof files === 'string') {
    try { const v = JSON.parse(files); return Array.isArray(v) ? v : []; } catch (_) { return []; }
  }
  return [];
}

// Hash do que influencia a explicação. Mudou o enunciado, as alternativas, o
// gabarito ou a explicação do professor → o cache antigo deixa de valer.
function hashContexto(ctx) {
  const base = {
    p: ctx.quiz.pergunta,
    f: parseFiles(ctx.quiz.files),
    a: ctx.alternativas.map((a) => [a.id, a.letra || null, a.texto, a.file || null, ehCorreta(a) ? 1 : 0]),
    r: ctx.explicacaoReferencia || null,
  };
  return crypto.createHash('sha256').update(JSON.stringify(base)).digest('hex');
}

// Remove resíduos de Markdown que o jogo não renderiza e garante um fim de frase
// limpo se o texto estourou o teto ou foi cortado por max_tokens.
function higienizar(texto, { cortadoPorTokens = false } = {}) {
  let t = String(texto)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (t.length > MAX_CHARS || cortadoPorTokens) {
    const corte = t.slice(0, MAX_CHARS);
    const ultimo = Math.max(corte.lastIndexOf('. '), corte.lastIndexOf('! '), corte.lastIndexOf('? '),
      /[.!?]$/.test(corte) ? corte.length - 1 : -1);
    t = ultimo > 40 ? corte.slice(0, ultimo + 1).trim() : corte.trim();
  }
  return t;
}

/**
 * Núcleo sem banco: monta o prompt e chama o LLM.
 * @param {object} ctx           { quiz, alternativas, explicacaoReferencia }
 * @param {number} escolhidaId
 * @param {{ dryRun?: boolean }} [opts]
 */
async function explicarContexto(ctx, escolhidaId, opts = {}) {
  const incluirImagens = env.llm.includeImages;
  let prompt = montarPrompt(ctx, escolhidaId, { incluirImagens });

  if (opts.dryRun) return { dryRun: true, prompt };

  const t0 = Date.now();
  // Um prazo só para as duas chamadas possíveis (com e sem imagens).
  const deadline = Date.now() + env.llm.totalTimeoutMs;
  const chamar = (p) => llm.complete({ system: p.system, content: p.content, deadline, only: opts.only });
  let resp;
  try {
    resp = await chamar(prompt);
  } catch (err) {
    // Imagem inacessível/ inválida para a API (ex.: link quebrado) → 1 nova tentativa sem imagens.
    if (err instanceof llm.LlmError && err.type === 'invalid_request' && prompt.meta.imagens > 0) {
      console.warn('[explicacao] API recusou as imagens; tentando novamente sem elas.');
      prompt = montarPrompt(ctx, escolhidaId, { incluirImagens: false });
      resp = await chamar(prompt);
    } else {
      throw err;
    }
  }

  const texto = higienizar(resp.text, { cortadoPorTokens: resp.stopReason === 'max_tokens' });
  if (!texto) throw new llm.LlmError('Explicação vazia após higienização.', { type: 'empty' });

  return {
    texto,
    origem: 'llm',
    modelo: resp.model,
    provedor: resp.provider, // 'claude' | 'gratuito'
    promptVersao: PROMPT_VERSAO,
    usage: resp.usage,
    tentativas: resp.attempts,
    imagensAnexadas: prompt.meta.imagens,
    latenciaMs: Date.now() - t0,
  };
}

/** Carrega questão + alternativas + explicação do professor (null se a questão não existe). */
async function carregarContexto(idQuiz) {
  const m = model();
  const [quizRows] = await m.getQuizById(idQuiz);
  if (!quizRows.length) return null;
  const quiz = { ...quizRows[0], files: parseFiles(quizRows[0].files) };
  const [alternativas] = await m.getAlternativasByQuizId(idQuiz);
  const explicacaoReferencia = await m.getFeedbackTexto(idQuiz);
  return { quiz, alternativas, explicacaoReferencia };
}

let cacheIndisponivelAvisado = false;
const semTabelaDeCache = (err) => err && (err.code === 'ER_NO_SUCH_TABLE' || err.errno === 1146);

/**
 * Explicação pós-erro para (questão, alternativa errada escolhida).
 *
 * @param {{ idQuiz: number, idAlternativaEscolhida: number, usarCache?: boolean, dryRun?: boolean }} p
 * @throws erros com `.status` (404 questão inexistente; 400 alternativa inválida/correta) ou LlmError.
 */
async function gerarExplicacaoPosErro({ idQuiz, idAlternativaEscolhida, usarCache = true, dryRun = false }) {
  const ctx = await carregarContexto(idQuiz);
  if (!ctx) throw httpError(404, 'Quiz não encontrado.');

  const escolhida = ctx.alternativas.find((a) => a.id === Number(idAlternativaEscolhida));
  if (!escolhida) throw httpError(400, 'A alternativa informada não pertence a este quiz.');
  if (ehCorreta(escolhida)) {
    throw httpError(400, 'A alternativa escolhida está correta: a explicação pós-erro só se aplica a erros.');
  }
  if (!ctx.alternativas.some(ehCorreta)) throw httpError(422, 'Quiz sem alternativa correta cadastrada.');

  const hash = hashContexto(ctx);
  const chave = { idQuiz, idAlternativa: escolhida.id, promptVersao: PROMPT_VERSAO };
  let cacheAtivo = usarCache && !dryRun;

  let hit = null;
  if (cacheAtivo) {
    try {
      const h = await model().buscarCache(chave);
      if (h && h.hash_contexto === hash) hit = h;
    } catch (err) {
      if (!semTabelaDeCache(err)) throw err;
      cacheAtivo = false;
      if (!cacheIndisponivelAvisado) {
        cacheIndisponivelAvisado = true;
        console.warn('[explicacao] tabela explicacao_ia ausente (rode `npm run migrate`); seguindo sem cache.');
      }
    }
  }

  const salvar = async (r) => {
    if (!cacheAtivo) return;
    try {
      await model().salvarCache({
        ...chave,
        hashContexto: hash,
        modelo: r.modelo,
        texto: r.texto,
        tokensEntrada: r.usage.inputTokens,
        tokensSaida: r.usage.outputTokens,
      });
    } catch (err) {
      // Falha ao gravar o cache não pode derrubar a explicação já gerada.
      console.error('[explicacao] não foi possível salvar no cache:', err.message);
    }
  };

  if (hit) {
    const doCache = {
      texto: hit.texto,
      origem: 'cache',
      modelo: hit.modelo,
      promptVersao: PROMPT_VERSAO,
      usage: { inputTokens: hit.tokens_entrada, outputTokens: hit.tokens_saida },
      imagensAnexadas: null,
      latenciaMs: 0,
      contexto: ctx,
    };
    // Explicação "provisória": gerada pelo modelo gratuito (antes de o Claude
    // ser configurado, ou numa hora em que ele falhou). Com o Claude ativo,
    // tenta trocá-la pela dele (o UPSERT substitui a linha); se o Claude
    // falhar, serve a do cache — o jogador nunca fica sem explicação.
    if (!llm.isClaudeConfigured() || llm.isClaudeModel(hit.modelo)) return doCache;
    try {
      const r = await explicarContexto(ctx, escolhida.id, { only: 'claude' });
      await salvar(r);
      return { ...r, contexto: ctx };
    } catch (err) {
      if (!(err instanceof llm.LlmError)) throw err;
      return doCache;
    }
  }

  const r = await explicarContexto(ctx, escolhida.id, { dryRun });
  if (r.dryRun) return { ...r, contexto: ctx };

  await salvar(r);
  return { ...r, contexto: ctx };
}

module.exports = { gerarExplicacaoPosErro, explicarContexto, carregarContexto, higienizar, hashContexto };
