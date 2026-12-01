const express = require('express');
const router = express.Router();
const historicoController = require('../controllers/historicoController');
const { optionalAuth } = require('../middlewares/auth');
const validate = require('../middlewares/validate');
const { responder, explicacao } = require('../schemas/historico.schema');

router.post('/responder', optionalAuth, validate(responder), historicoController.submitAnswer);

// Pública como /responder (convidado também erra). Rate limit próprio em app.js.
router.post('/explicacao', validate(explicacao), historicoController.explicarErro);

module.exports = router;
