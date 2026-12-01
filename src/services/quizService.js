// src/services/quizService.js
// Regras de seleção de pergunta aleatória + buff 50/50.
// Mantém o servidor como fonte da verdade sobre `eh_correta` (nunca vaza
// pro cliente — só o flag `hidden` das eliminadas pelo 50/50).

const quizModel = require('../models/quizModel');

// Fisher-Yates: toda ordem é igualmente provável. O antigo
// `sort(() => Math.random() - 0.5)` é viciado (a alternativa correta
// tendia a ficar perto da posição em que foi cadastrada).
function _shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function _fetchPoolIds(filters) {
  const [rows] = await quizModel.getPoolIds(filters);
  return rows;
}

/**
 * Busca um quiz aleatório respeitando filtros e aplicando fallbacks:
 *   1. Pool vazio com filtro de dificuldade → relaxa dificuldade
 *   2. Ainda vazio (com assunto, sem área) → relaxa campanha
 *   3. Vazio → null
 *
 * `area` (ENEM: um código ou lista de códigos) NUNCA é relaxada: se o
 * jogador escolheu "Matemática", uma questão de outra área seria um resultado
 * errado, não um fallback válido. Sem questão na(s) área(s) → null (404).
 *
 * @param {{ idAssunto?, dificuldade?, campanha?, area?, fiftyFifty? }} opts
 * @returns {Promise<object|null>} DTO pronto para resposta HTTP, ou null se vazio.
 */
async function getRandom({ idAssunto, dificuldade, campanha, area, fiftyFifty }) {
  let rows = await _fetchPoolIds({ idAssunto, dificuldade, campanha, area });

  // Fallback 1: pool vazio com filtro de dificuldade → relaxa dificuldade.
  // Vale também sem idAssunto (ex.: campanha "medio" só tem nível 2 —
  // pedir dificuldade=1 não deve terminar em 404).
  if ((!rows || rows.length === 0) && dificuldade) {
    rows = await _fetchPoolIds({ idAssunto, campanha, area });
  }
  // Fallback 2: ainda vazio → relaxa campanha (nunca quando há filtro de área).
  if ((!rows || rows.length === 0) && idAssunto && campanha && !area) {
    rows = await _fetchPoolIds({ idAssunto });
  }
  if (!rows || rows.length === 0) return null;

  const { id: sorteadoId } = rows[Math.floor(Math.random() * rows.length)];
  const [quizRows] = await quizModel.getPlayableById(sorteadoId);
  if (!quizRows.length) return null; // desativada entre o sorteio e a leitura
  const quiz = quizRows[0];
  const [alternativas] = await quizModel.getAlternativesByQuizId(quiz.id);
  const embaralhadas = _shuffle(alternativas);

  // Coluna `files` pode vir como string (LONGTEXT) ou JSON (mysql2 já parsea).
  let files = quiz.files;
  if (typeof files === 'string') {
    try { files = JSON.parse(files); } catch (_) { files = []; }
  }

  // Buff 50/50: marca 2 alternativas erradas como ocultas.
  const hiddenIds = new Set();
  if (fiftyFifty) {
    const wrongIds = _shuffle(
      embaralhadas
        .filter((alt) => !(alt.eh_correta == 1 || alt.eh_correta === true))
        .map((alt) => alt.id)
    );
    wrongIds.slice(0, 2).forEach((id) => hiddenIds.add(id));
  }

  return {
    id: quiz.id,
    pergunta: quiz.pergunta,
    dificuldade: quiz.dificuldade,
    area: quiz.area || null,          // código da área ENEM (QuizGame.AREA_LABELS)
    enem_ano: quiz.enem_ano || null,  // ano da prova, para a etiqueta da questão
    files: files || [],
    options: embaralhadas.map((alt) => ({
      id: alt.id,
      texto: alt.texto,
      file: alt.file || null,
      hidden: hiddenIds.has(alt.id),
    })),
  };
}

module.exports = { getRandom };
