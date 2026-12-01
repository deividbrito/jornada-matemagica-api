// models/historicoModel.js
const db = require('../config/db');

// Verifica se a alternativa marcada é a correta. Filtra também pelo quiz:
// sem isso, o cliente poderia mandar a alternativa correta de OUTRA questão
// (ganhando XP) e o historico_resposta gravaria pares quiz/alternativa
// inconsistentes. Alternativa de outro quiz → undefined (404 no controller).
exports.checkAlternative = async (id_alternativa, id_quiz) => {
  const [rows] = await db.query(
    'SELECT eh_correta FROM alternativa WHERE id = ? AND id_quiz = ?',
    [id_alternativa, id_quiz]
  );
  return rows[0];
};

// O jogador já acertou esta questão nas últimas 24h (nesta sessão)?
// Usado para conceder XP só no primeiro acerto do dia: reenviar a mesma
// resposta certa (o id correto é revelado após um erro) não acumula XP.
exports.hasRecentCorrect = async (id_sessao, id_quiz) => {
  const [rows] = await db.query(
    `SELECT 1 FROM historico_resposta
      WHERE id_sessao = ? AND id_quiz = ? AND foi_correta = 1
        AND respondido_em >= NOW() - INTERVAL 1 DAY
      LIMIT 1`,
    [id_sessao, id_quiz]
  );
  return rows.length > 0;
};

// Retorna o id da alternativa correta do quiz (pra revelar resposta após erro).
// Sem o campo eh_correta no payload normal (que é filtrado pelo quizModel pra
// evitar leak antes da resposta), o cliente precisa dessa lookup pra destacar
// a alternativa certa quando o jogador erra.
exports.getCorrectAlternativeId = async (id_quiz) => {
  const [rows] = await db.query(
    'SELECT id FROM alternativa WHERE id_quiz = ? AND eh_correta = 1 LIMIT 1',
    [id_quiz]
  );
  return rows[0] ? rows[0].id : null;
};

// Salva a tentativa na tabela 'historico_resposta'
exports.saveResponse = (resposta) => {
  return db.query(
    'INSERT INTO historico_resposta (id_sessao, id_quiz, id_alternativa_escolhida, foi_correta, tempo_resposta_ms) VALUES (?, ?, ?, ?, ?)',
    [
      resposta.id_sessao,
      resposta.id_quiz,
      resposta.id_alternativa_escolhida,
      resposta.foi_correta,
      resposta.tempo_resposta_ms
    ]
  );
};