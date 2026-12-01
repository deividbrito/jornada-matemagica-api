// src/middlewares/rateLimit.js
// Limiters específicos por endpoint sensível + limiter geral para o resto.
// Os específicos rodam ANTES do geral, e o geral pula essas paths para evitar
// dupla contagem (e sobrescrever headers RateLimit-*).

const rateLimit = require('express-rate-limit');

const authLoginLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas tentativas de login. Tente novamente em instantes.' },
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Limite de registros excedido. Tente novamente mais tarde.' },
});

const quizRandomLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 90,
  standardHeaders: true,
  legacyHeaders: false,
});

// Explicação por IA: cada cache miss é uma chamada paga ao LLM. Um jogador
// erra no máximo algumas questões por minuto; 20 sobra para o uso real.
const explicacaoLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas explicações pedidas. Tente novamente em instantes.' },
});

const apiGeneralLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) =>
    req.path === '/auth/login' ||
    req.path === '/quizzes/random' ||
    req.path === '/historico/explicacao' ||
    (req.path === '/jogadores' && req.method === 'POST'),
});

module.exports = {
  authLoginLimiter,
  registerLimiter,
  quizRandomLimiter,
  explicacaoLimiter,
  apiGeneralLimiter,
};
