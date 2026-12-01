// models/quizModel.js
const db = require('../config/db');

exports.getAll = () =>
  db.query('SELECT id, id_assunto, pergunta, dificuldade, campanha, files FROM quiz');

// Pool de sorteio (usado por /api/quizzes/random).
// Devolve só os ids: com as questões do ENEM o pool tem milhares de linhas
// com enunciados longos, então o sorteio é feito sobre ids e só a questão
// escolhida é carregada (getPlayableById).
//
//   - ativo = 1: a migration 011 usa soft-delete (historico_resposta
//     referencia quiz/alternativa, então questões nunca são apagadas).
//   - area: um código de area_conhecimento ('matematica', 'linguagens',
//     'ciencias-natureza', 'ciencias-humanas') ou uma lista deles, via
//     quiz.id_area. Lista = questão de QUALQUER uma das áreas.
exports.getPoolIds = ({ idAssunto, dificuldade, campanha, area } = {}) => {
  const where = ['q.ativo = 1'];
  const params = [];
  let join = '';
  const areas = Array.isArray(area) ? area : (area ? [area] : []);

  if (idAssunto)   { where.push('q.id_assunto = ?'); params.push(idAssunto); }
  if (dificuldade) { where.push('q.dificuldade = ?'); params.push(dificuldade); }
  if (campanha)    { where.push('q.campanha = ?');    params.push(campanha); }
  if (areas.length) {
    join = 'JOIN area_conhecimento a ON a.id = q.id_area';
    where.push(`a.codigo IN (${areas.map(() => '?').join(', ')})`);
    params.push(...areas);
  }

  return db.query(
    `SELECT q.id FROM quiz q ${join} WHERE ${where.join(' AND ')}`,
    params
  );
};

// Questão sorteada, com o código da área e o ano do ENEM (para a etiqueta no front).
exports.getPlayableById = (id) =>
  db.query(
    `SELECT q.id, q.id_assunto, q.pergunta, q.dificuldade, q.files,
            q.enem_ano, a.codigo AS area
       FROM quiz q
       LEFT JOIN area_conhecimento a ON a.id = q.id_area
      WHERE q.id = ? AND q.ativo = 1`,
    [id]
  );

// Só a dificuldade (cálculo de XP em /historico/responder) — evita carregar
// enunciado e alternativas como getById faz.
exports.getDificuldadeById = (id) =>
  db.query('SELECT dificuldade FROM quiz WHERE id = ?', [id]);

exports.getById = async (id) => {
  const [quizRows] = await db.query(
    'SELECT id, id_assunto, pergunta, dificuldade, campanha, files FROM quiz WHERE id = ?',
    [id]
  );
  if (!quizRows.length) return [[]];

  const quiz = quizRows[0];
  const [alternativas] = await exports.getAlternativesByQuizId(quiz.id);
  quiz.alternativas = alternativas;
  return [[quiz]];
};

// ATUALIZADO: retorna também a coluna file das alternativas.
// eh_correta é usado internamente (para o buff 50/50); NÃO deve ser enviado ao cliente.
exports.getAlternativesByQuizId = (id_quiz) => {
  return db.query(
    'SELECT id, texto, file, eh_correta FROM alternativa WHERE id_quiz = ?',
    [id_quiz]
  );
};

exports.create = async (quiz) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const [quizResult] = await conn.query(
      'INSERT INTO quiz (id_assunto, pergunta, dificuldade, campanha, files) VALUES (?, ?, ?, ?, ?)',
      [
        quiz.id_assunto,
        quiz.pergunta,
        quiz.dificuldade,
        quiz.campanha || 'fundamental',
        quiz.files ? JSON.stringify(quiz.files) : null
      ]
    );
    const quizId = quizResult.insertId;

    for (const alt of quiz.alternativas) {
      await conn.query(
        'INSERT INTO alternativa (id_quiz, texto, eh_correta, file) VALUES (?, ?, ?, ?)',
        [quizId, alt.texto, alt.eh_correta, alt.file || null]
      );
    }

    if (quiz.explicacao) {
      await conn.query(
        'INSERT INTO feedback (id_quiz, explicacao) VALUES (?, ?)',
        [quizId, quiz.explicacao]
      );
    }

    await conn.commit();
    return [quizResult];
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

exports.getFeedbackByQuizId = (quizId) =>
  db.query('SELECT explicacao FROM feedback WHERE id_quiz = ?', [quizId]);
