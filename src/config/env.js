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

const llmProvider = process.env.LLM_PROVIDER === 'openai' ? 'openai' : 'anthropic';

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
  // LLM (explicações pós-erro). Tudo opcional: sem chave, o servidor sobe
  // normalmente e só a geração de explicações fica indisponível.
  // LLM_PROVIDER: "anthropic" (padrão) ou "openai" (formato chat/completions,
  // para testes gratuitos com Gemini, Groq ou Ollama — ver .env.example).
  llm: {
    provider: llmProvider,
    apiKey: process.env.LLM_API_KEY || null,
    baseUrl: (process.env.LLM_BASE_URL ||
      (llmProvider === 'openai' ? 'http://127.0.0.1:11434/v1' : 'https://api.anthropic.com')).replace(/\/+$/, ''),
    // No formato "openai" não há modelo padrão: cada provedor tem os seus.
    model: process.env.LLM_MODEL || (llmProvider === 'openai' ? null : 'claude-haiku-5-5'),
    maxTokens: intEnv('LLM_MAX_TOKENS', 400),
    timeoutMs: intEnv('LLM_TIMEOUT_MS', 20000),
    // Não usar `|| 2`: "0" (sem retentativas) é um valor válido.
    maxRetries: (() => {
      const n = parseInt(process.env.LLM_MAX_RETRIES, 10);
      return Number.isFinite(n) && n >= 0 ? n : 2;
    })(),
    // Anexa as imagens do enunciado (ENEM tem muitas questões com gráfico/figura).
    includeImages: process.env.LLM_INCLUDE_IMAGES !== 'false',
  },
};
