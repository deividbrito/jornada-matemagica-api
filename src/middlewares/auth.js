// middlewares/auth.js
// Dois modos:
//   - requireAuth: exige Bearer JWT válido. Sem token → 401.
//   - optionalAuth: aceita Bearer JWT. Sem token → segue como convidado.
//
// Em sucesso, populam req.user = { sub: id_jogador, sid: id_sessao }.

const { verifyToken } = require('../utils/jwt');

function extractToken(req) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function requireAuth(req, res, next) {
  const token = extractToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Autenticação necessária.' });
  }
  try {
    req.user = verifyToken(token);
    return next();
  } catch (err) {
    const reason = err.name === 'TokenExpiredError'
      ? 'Sessão expirada.'
      : 'Token inválido.';
    return res.status(401).json({ error: reason });
  }
}

// Usado em rotas que aceitam convidado (ex.: quiz aleatório, submissão de
// resposta sem persistência). Se o token é válido, segue autenticado;
// se ausente ou inválido, segue como anônimo (req.user permanece undefined).
function optionalAuth(req, _res, next) {
  const token = extractToken(req);
  if (!token) return next();
  try {
    req.user = verifyToken(token);
  } catch (_err) {
    // Token inválido / expirado em rota opcional → tratar como guest.
  }
  next();
}

// Híbrido entre os dois: convidado (SEM token) segue como anônimo; mas um token
// PRESENTE precisa ser válido — se expirou/é inválido, devolve 401 em vez de
// degradar silenciosamente pra anônimo. Usado em rotas que aceitam convidado
// mas, quando há sessão, têm expectativa de persistência (ex.: fases — sob
// optionalAuth puro, um token expirado faria o jogador perder XP/estrelas sem
// aviso, achando que ainda está logado). O 401 faz o apiClient limpar o token
// e pedir novo login, igual ao requireAuth.
function guestOrValidAuth(req, res, next) {
  const token = extractToken(req);
  if (!token) return next(); // convidado genuíno
  try {
    req.user = verifyToken(token);
    return next();
  } catch (err) {
    const reason = err.name === 'TokenExpiredError'
      ? 'Sessão expirada.'
      : 'Token inválido.';
    return res.status(401).json({ error: reason });
  }
}

module.exports = requireAuth;
module.exports.requireAuth = requireAuth;
module.exports.optionalAuth = optionalAuth;
module.exports.guestOrValidAuth = guestOrValidAuth;
