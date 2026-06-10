const express = require('express');
const router = express.Router();
const faseController = require('../controllers/faseController');
const { guestOrValidAuth } = require('../middlewares/auth');
const validate = require('../middlewares/validate');
const { listQuery, concluir } = require('../schemas/fase.schema');

// guestOrValidAuth (não requireAuth): o modo história é jogável por convidado.
// Logado → progresso/estrelas/XP persistem por jogador. Convidado (sem token) →
// o backend computa o resultado pedagógico mas NÃO persiste (a narrativa é local
// ao save do cliente, via storyFlags). Token presente porém expirado → 401, pra
// o jogador re-logar em vez de perder progresso silenciosamente.
router.get('/', guestOrValidAuth, validate(listQuery, 'query'), faseController.list);
router.post('/:codigo/concluir', guestOrValidAuth, validate(concluir), faseController.concluir);

module.exports = router;
