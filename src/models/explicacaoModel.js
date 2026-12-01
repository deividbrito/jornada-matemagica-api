// src/models/explicacaoModel.js
// Acesso a dados da explicação pós-erro: contexto da questão (para o prompt)
// e cache em `explicacao_ia` (migration 012).
const db = require('../config/db');

// Questão + área + assunto. NÃO filtra `ativo`: o jogador pode ter respondido
// uma questão que depois foi desativada (soft-delete) e ainda merece explicação.
exports.getQuizById = (idQuiz) =>
  db.query(
    `SELECT q.id, q.pergunta, q.campanha, q.dificuldade, q.files, q.enem_ano,
            a.codigo AS area, s.nome_assunto
       FROM quiz q
       LEFT JOIN area_conhecimento a ON a.id = q.id_area
       LEFT JOIN assunto s           ON s.id = q.id_assunto
      WHERE q.id = ?`,
    [idQuiz]
  );

// Alternativas COM gabarito (uso interno do prompt; nunca devolver ao cliente).
// ENEM tem `letra`; as autorais não — por isso ordena por letra e depois por id.
exports.getAlternativasByQuizId = (idQuiz) =>
  db.query(
    `SELECT id, letra, texto, file, eh_correta
       FROM alternativa
      WHERE id_quiz = ?
      ORDER BY (letra IS NULL), letra, id`,
    [idQuiz]
  );

// Explicação escrita por professor (tabela feedback), usada como referência.
exports.getFeedbackTexto = async (idQuiz) => {
  const [rows] = await db.query('SELECT explicacao FROM feedback WHERE id_quiz = ?', [idQuiz]);
  return rows[0]?.explicacao || null;
};

// ---------- cache ----------

exports.buscarCache = async ({ idQuiz, idAlternativa, promptVersao }) => {
  const [rows] = await db.query(
    `SELECT texto, hash_contexto, modelo, tokens_entrada, tokens_saida, criado_em
       FROM explicacao_ia
      WHERE id_quiz = ? AND id_alternativa_escolhida = ? AND prompt_versao = ?`,
    [idQuiz, idAlternativa, promptVersao]
  );
  return rows[0] || null;
};

// UPSERT: regenerar (hash mudou, ou --sem-cache) substitui a linha existente.
exports.salvarCache = ({ idQuiz, idAlternativa, promptVersao, hashContexto, modelo, texto, tokensEntrada, tokensSaida }) =>
  db.query(
    `INSERT INTO explicacao_ia
       (id_quiz, id_alternativa_escolhida, prompt_versao, hash_contexto, modelo, texto, tokens_entrada, tokens_saida)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       hash_contexto  = VALUES(hash_contexto),
       modelo         = VALUES(modelo),
       texto          = VALUES(texto),
       tokens_entrada = VALUES(tokens_entrada),
       tokens_saida   = VALUES(tokens_saida),
       criado_em      = CURRENT_TIMESTAMP`,
    [idQuiz, idAlternativa, promptVersao, hashContexto, modelo, texto, tokensEntrada ?? null, tokensSaida ?? null]
  );
