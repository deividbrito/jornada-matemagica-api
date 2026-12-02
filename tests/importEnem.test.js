// Transformação do importador do ENEM (scripts/import-enem.js). Offline.
//   node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { transformQuestion } = require(path.join(__dirname, '..', 'scripts', 'import-enem.js'));

const questao = (extra = {}) => ({
  title: 'Questão 1 - ENEM 2023',
  index: 1,
  year: 2023,
  discipline: 'matematica',
  language: null,
  context: 'Enunciado da questão.',
  files: [],
  alternativesIntroduction: 'Qual é a resposta?',
  alternatives: [
    { letter: 'A', text: '1', file: null, isCorrect: true },
    { letter: 'B', text: '2', file: null, isCorrect: false },
  ],
  ...extra,
});

test('questão normal é importada', () => {
  const t = transformQuestion(questao());
  assert.equal(t.skip, undefined);
  assert.equal(t.pergunta, 'Enunciado da questão.\n\nQual é a resposta?');
});

test('figura perdida no enunciado (broken-image.svg) → questão pulada', () => {
  const t = transformQuestion(questao({
    context: 'Estrutura de fórmula ![](https://enem.dev/broken-image.svg), representada na figura.',
  }));
  assert.match(t.skip, /imagem ausente/);
});

test('figura perdida em files ou em alternativa → questão pulada', () => {
  assert.match(transformQuestion(questao({ files: ['https://enem.dev/broken-image.svg'] })).skip, /imagem ausente/);
  const alts = questao().alternatives.map((a, i) => (i === 0 ? { ...a, file: 'https://enem.dev/broken-image.svg' } : a));
  assert.match(transformQuestion(questao({ alternatives: alts })).skip, /imagem ausente/);
});

test('imagens reais do enem.dev continuam sendo importadas', () => {
  const t = transformQuestion(questao({ files: ['https://enem.dev/2023/questions/1/abc.png'] }));
  assert.equal(t.skip, undefined);
  assert.deepEqual(t.files, ['https://enem.dev/2023/questions/1/abc.png']);
});
