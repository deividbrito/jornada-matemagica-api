// src/config/env.js
// Carrega .env e valida na partida. Falha cedo com mensagem clara em vez
// de deixar o servidor subir e quebrar na primeira query/JWT.
//
// Variáveis obrigatórias sempre: DB_HOST, DB_USER, DB_PASS, DB_NAME.
// Em NODE_ENV=production também: CORS_ORIGINS, JWT_SECRET.

const dotenv = require('dotenv');
dotenv.config();

const REQUIRED_ALWAYS = ['DB_HOST', 'DB_USER', 'DB_PASS', 'DB_NAME'];
const REQUIRED_PROD = ['CORS_ORIGINS', 'JWT_SECRET'];

function validate() {
  const missing = REQUIRED_ALWAYS.filter((k) => !process.env[k]);
  if (process.env.NODE_ENV === 'production') {
    missing.push(...REQUIRED_PROD.filter((k) => !process.env[k]));
  }
  if (missing.length) {
    console.error(`FATAL: variáveis de ambiente faltando: ${missing.join(', ')}`);
    console.error('Verifique seu .env (use .env.example como referência).');
    process.exit(1);
  }
}

validate();

const isProd = process.env.NODE_ENV === 'production';

// Inteiro de env com fallback (ignora valores vazios/inválidos).
const intEnv = (key, fallback) => {
  const n = parseInt(process.env[key], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// Inteiro >= 0 de env (aceita "0"), ou o fallback.
const nonNegIntEnv = (key, fallback) => {
  const n = parseInt(process.env[key], 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const llmProvider = process.env.LLM_PROVIDER === 'openai' ? 'openai' : 'anthropic';
// Config antiga: LLM_PROVIDER=anthropic (ou ausente) + LLM_API_KEY apontava
// para o Claude. Continua valendo como alternativa às variáveis ANTHROPIC_*.
const legacyClaude = llmProvider === 'anthropic';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

module.exports = {
  isProd,
  nodeEnv: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT, 10) || 3000,
  db: {
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
  },
  cors: {
    origins: (process.env.CORS_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },
  jwt: {
    secret: process.env.JWT_SECRET || null,  // resolveSecret() em utils/jwt cuida do fallback dev
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  },
  // IA das explicações pós-erro — tudo opcional: sem nenhum provedor, o
  // servidor sobe normalmente e só a geração de explicações fica indisponível.
  // Ordem de uso (src/services/llmClient.js):
  //   1. Claude (`claude`), se houver ANTHROPIC_API_KEY;
  //   2. provedor gratuito (`llm`, formato chat/completions: Gemini, Groq,
  //      Ollama), se LLM_PROVIDER=openai — usado quando o Claude falha ou
  //      não está configurado.
  claude: {
    apiKey: process.env.ANTHROPIC_API_KEY || (legacyClaude ? process.env.LLM_API_KEY : null) || null,
    // Haiku por padrão: textos curtos, ~40x mais barato que o Opus (escolha do projeto).
    model: process.env.ANTHROPIC_MODEL || (legacyClaude ? process.env.LLM_MODEL : null) || 'claude-haiku-5-5',
    // Vazio = endpoint padrão da Anthropic.
    baseUrl: process.env.ANTHROPIC_BASE_URL || (legacyClaude ? process.env.LLM_BASE_URL : null) || null,
    effort: EFFORTS.includes(process.env.ANTHROPIC_EFFORT) ? process.env.ANTHROPIC_EFFORT : 'medium',
    // O pensamento (adaptativo) também conta no max_tokens: um teto baixo
    // cortaria a resposta. O tamanho do texto é controlado pelo prompt.
    maxTokens: intEnv('ANTHROPIC_MAX_TOKENS', 16000),
    timeoutMs: intEnv('ANTHROPIC_TIMEOUT_MS', 25000),
    // null = automático (llmClient): 0 se houver provedor gratuito para
    // assumir na hora, 2 se o Claude estiver sozinho.
    maxRetries: process.env.ANTHROPIC_MAX_RETRIES ? nonNegIntEnv('ANTHROPIC_MAX_RETRIES', 0) : null,
  },
  // Provedor gratuito (fallback). Só fica ativo com LLM_PROVIDER=openai; com
  // LLM_PROVIDER=anthropic estas variáveis configuram o Claude (config antiga).
  llm: {
    provider: llmProvider,
    apiKey: process.env.LLM_API_KEY || null,
    baseUrl: (process.env.LLM_BASE_URL || 'http://127.0.0.1:11434/v1').replace(/\/+$/, ''),
    // Não há modelo padrão: cada provedor tem os seus.
    model: process.env.LLM_MODEL || null,
    maxTokens: intEnv('LLM_MAX_TOKENS', 400),
    timeoutMs: intEnv('LLM_TIMEOUT_MS', 20000),
    // Não usar `|| 2`: "0" (sem retentativas) é um valor válido.
    maxRetries: nonNegIntEnv('LLM_MAX_RETRIES', 2),
    // Anexa as imagens do enunciado (ENEM tem muitas questões com gráfico/figura).
    // Vale para os dois provedores.
    includeImages: process.env.LLM_INCLUDE_IMAGES !== 'false',
    // Prazo da cadeia inteira (Claude + gratuito, com retentativas). O jogo
    // espera até 60s pela explicação; acima disso ela só aproveita o cache.
    totalTimeoutMs: intEnv('LLM_TOTAL_TIMEOUT_MS', 50000),
  },
};
