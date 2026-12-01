// src/middlewares/rateLimit.js
// Limiters específicos por endpoint sensível + limiter geral para o resto.
// Os específicos rodam ANTES do geral, e o geral pula essas paths para evitar
// dupla contagem (e sobrescrever headers RateLimit-*).
//
// Chave: jogador logado conta pelo id dele; convidado conta pelo IP.
// Numa escola, a turma inteira sai pelo MESMO IP público — contar só por IP
// fazia 30 alunos dividirem a cota de um. Por isso os tetos de convidado
// (por IP) são bem maiores que os de jogador (por conta).

const rateLimit = require('express-rate-limit');
const { verifyToken } = require('../utils/jwt');

// Identifica quem está chamando, para as chaves dos limiters. Roda antes
// deles; não autentica nada (as rotas continuam com requireAuth/optionalAuth).
function identifyClient(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  req.rateLimitIsUser = false;
  req.rateLimitKey = `ip:${req.ip}`;
  if (token) {
    try {
      const payload = verifyToken(token);
      if (payload && payload.sub != null) {
        req.rateLimitIsUser = true;
        req.rateLimitKey = `u:${payload.sub}`;
      }
    } catch (_) { /* token inválido/expirado: conta como convidado */ }
  }
  next();
}

const keyByClient = (req) => req.rateLimitKey || `ip:${req.ip}`;
const limitByClient = (perUser, perIp) => (req) => (req.rateLimitIsUser ? perUser : perIp);

const common = { standardHeaders: true, legacyHeaders: false };

// Login: 10/min por (IP + e-mail) barra força bruta numa conta sem travar
// os colegas de sala; o teto por IP segura varredura de muitas contas.
const authLoginLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: 10,
  keyGenerator: (req) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    return `login:${req.ip}:${email}`;
  },
  message: { error: 'Muitas tentativas de login. Tente novamente em instantes.' },
});

const authLoginIpLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: 100,
  message: { error: 'Muitas tentativas de login. Tente novamente em instantes.' },
});

// Cadastro: por IP (ainda não há conta). Folga para uma turma se cadastrar junta.
const registerLimiter = rateLimit({
  ...common,
  windowMs: 60 * 60 * 1000,
  limit: 50,
  message: { error: 'Limite de registros excedido. Tente novamente mais tarde.' },
});

const quizRandomLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: limitByClient(90, 600),
  keyGenerator: keyByClient,
  message: { error: 'Muitas perguntas pedidas. Tente novamente em instantes.' },
});

// Explicação por IA: cada cache miss é uma chamada paga ao LLM. Um jogador
// erra no máximo algumas questões por minuto; 20 sobra para o uso real.
const explicacaoLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: limitByClient(20, 60),
  keyGenerator: keyByClient,
  message: { error: 'Muitas explicações pedidas. Tente novamente em instantes.' },
});

const apiGeneralLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: limitByClient(300, 1500),
  keyGenerator: keyByClient,
  skip: (req) =>
    req.path === '/auth/login' ||
    req.path === '/quizzes/random' ||
    req.path === '/historico/explicacao' ||
    (req.path === '/jogadores' && req.method === 'POST'),
});

module.exports = {
  identifyClient,
  authLoginLimiter,
  authLoginIpLimiter,
  registerLimiter,
  quizRandomLimiter,
  explicacaoLimiter,
  apiGeneralLimiter,
};
