// src/controllers/faseController.js
const faseService = require('../services/faseService');

// GET /api/fases?campanha=fundamental
// req.user é undefined para convidado (guestOrValidAuth) → idJogador null.
exports.list = async (req, res, next) => {
  try {
    const campanha = req.query.campanha || 'fundamental';
    const idJogador = req.user ? req.user.sub : null;
    const fases = await faseService.listForJogador(idJogador, campanha);
    res.json(fases);
  } catch (err) { next(err); }
};

// POST /api/fases/:codigo/concluir
// Body: { totalQuestoes, acertos, score?, semBuffs? }
// req.user undefined para convidado → concluir computa o resultado sem persistir.
exports.concluir = async (req, res, next) => {
  try {
    const idJogador = req.user ? req.user.sub : null;
    const result = await faseService.concluir(idJogador, req.params.codigo, req.body);
    res.json(result);
  } catch (err) { next(err); }
};
