// src/controllers/historicoController.js
const historicoModel = require('../models/historicoModel');
const quizModel = require('../models/quizModel');
const xpService = require('../services/xpService');
const explicacaoService = require('../services/explicacaoService');
const llmClient = require('../services/llmClient');

// POST /api/historico/responder
// Rota é semi-pública (optionalAuth). Com JWT:
//   - salva a resposta contra a sessão do token
//   - se a resposta foi correta, concede XP via xpService (unifica
//     Fundamental e Arcade na mesma economia)
// Sem JWT: valida sem persistir (modo convidado).
exports.submitAnswer = async (req, res, next) => {
  try {
    const { id_quiz, id_alternativa_escolhida, tempo_resposta_ms } = req.body;

    const alternativa = await historicoModel.checkAlternative(id_alternativa_escolhida, id_quiz);

    if (!alternativa) {
      return res.status(404).json({ error: 'Alternativa não encontrada para esta questão.' });
    }

    const foiCorreta = (alternativa.eh_correta == 1 || alternativa.eh_correta === true);
    const idSessao = req.user ? req.user.sid : null;
    const idJogador = req.user ? req.user.sub : null;

    // XP só no primeiro acerto da questão em 24h. Consultado ANTES de gravar
    // a resposta atual, senão ela mesma contaria como "acerto recente".
    let jaAcertouHoje = false;
    if (foiCorreta && idSessao) {
      jaAcertouHoje = await historicoModel.hasRecentCorrect(idSessao, id_quiz);
    }

    if (idSessao) {
      await historicoModel.saveResponse({
        id_sessao: idSessao,
        id_quiz,
        id_alternativa_escolhida,
        foi_correta: foiCorreta,
        tempo_resposta_ms,
      });
    }

    // Busca dificuldade do quiz pra calcular XP corretamente.
    let dificuldade = null;
    if (foiCorreta && idJogador && !jaAcertouHoje) {
      const [quizRows] = await quizModel.getDificuldadeById(id_quiz);
      if (quizRows.length) dificuldade = quizRows[0].dificuldade;
    }

    // A explicação no banco (feedback.explicacao) é pedagógica e serve
    // tanto pra acerto (confirma o raciocínio) quanto pra erro (mostra o
    // caminho certo). Buscamos sempre — só caímos no fallback se o quiz
    // não tem explicação cadastrada.
    const resultFeedback = await quizModel.getFeedbackByQuizId(id_quiz);
    const feedbackObj = Array.isArray(resultFeedback)
      ? (Array.isArray(resultFeedback[0]) ? resultFeedback[0][0] : resultFeedback[0])
      : resultFeedback;
    const explicacao = feedbackObj?.explicacao;
    const feedback = explicacao
      || (foiCorreta
            ? 'Correto!'
            : 'Resposta incorreta. Revise o conteúdo e tente novamente.');

    // Concede XP apenas para jogador autenticado e resposta correta
    // (e não repetida nas últimas 24h — ver jaAcertouHoje).
    let xpInfo = null;
    if (foiCorreta && idJogador && dificuldade && !jaAcertouHoje) {
      try {
        xpInfo = await xpService.awardForCorrectAnswer(idJogador, {
          dificuldade,
          tempoMs: tempo_resposta_ms,
        });
      } catch (err) {
        // Falha em XP NÃO pode quebrar a resposta principal do quiz —
        // só logamos e seguimos. O cliente recebe foi_correta+feedback.
        console.error('[xp] award error:', err);
      }
    }

    // Quando o jogador errou, devolvemos o id da alternativa correta pra que o
    // cliente destaque visualmente qual era a certa (fecha o loop pedagógico).
    // Em acerto omitimos (a alternativa escolhida já é a correta).
    let idAlternativaCorreta = null;
    if (!foiCorreta) {
      idAlternativaCorreta = await historicoModel.getCorrectAlternativeId(id_quiz);
    }

    res.json({
      foi_correta: foiCorreta,
      feedback,
      id_alternativa_correta: idAlternativaCorreta,
      xp: xpInfo, // null se guest, erro ou resposta errada
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/historico/explicacao
// Explicação pedagógica gerada por IA para um ERRO (questão + alternativa
// marcada). Separada de /responder de propósito: o LLM pode levar segundos,
// e o acerto/erro não deve esperar por ele — o cliente pede depois e mostra
// quando chegar. Repetições vêm do cache (explicacao_ia) sem custo de API.
//
// 503 = IA indisponível (sem chave, timeout, falha da API): o cliente só
// deixa de mostrar o bloco; o feedback padrão de /responder continua valendo.
exports.explicarErro = async (req, res, next) => {
  if (!llmClient.isConfigured()) {
    return res.status(503).json({ error: 'Explicações por IA indisponíveis.' });
  }
  try {
    const { id_quiz, id_alternativa_escolhida } = req.body;
    const r = await explicacaoService.gerarExplicacaoPosErro({
      idQuiz: id_quiz,
      idAlternativaEscolhida: id_alternativa_escolhida,
    });
    // Só o texto: `r.contexto` traz o gabarito e nunca deve ir ao cliente.
    res.json({ explicacao: r.texto, origem: r.origem });
  } catch (err) {
    if (err instanceof llmClient.LlmError) {
      console.error(`[explicacao] LLM falhou (${err.type}):`, err.message);
      return res.status(503).json({ error: 'Não foi possível gerar a explicação agora.' });
    }
    next(err); // 400/404/422 do serviço (err.status) ou erro de banco
  }
};
