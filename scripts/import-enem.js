#!/usr/bin/env node
/**
 * Importador de questões do ENEM (API https://api.enem.dev/v1) para o MySQL do jogo.
 *
 * Pré-requisito: migration 011 aplicada (npm run migrate).
 * Node >= 20 (usa fetch global).
 *
 * Uso:
 *   node scripts/import-enem.js --dry-run
 *   node scripts/import-enem.js --anos=2015-2023 --areas=matematica,linguagens
 *   node scripts/import-enem.js --adopt-legacy
 *
 * Opções:
 *   --anos=2020,2021 | 2009-2023   padrão: todos os anos de GET /exams
 *   --areas=a,b                    padrão: as 4 (linguagens, ciencias-humanas, ciencias-natureza, matematica)
 *   --idioma=ingles|espanhol|todos padrão: ingles (as questões 1-5 de Linguagens existem em inglês e espanhol)
 *   --adopt-legacy                 reaproveita as linhas antigas (seed 009) em vez de duplicar: casa por
 *                                  (ano, nº) ou pelo texto e atualiza área/assunto/metadados no lugar.
 *                                  Necessário porque historico_resposta aponta para quiz/alternativa.
 *   --desativar-nao-casadas        após adotar, marca ativo=0 nas linhas legadas "medio" sem correspondência
 *   --dry-run                      não grava; só imprime o resumo
 *
 * Regras de transformação (API -> banco):
 *   pergunta                = context (sem imagens em markdown) + "\n\n" + alternativesIntroduction
 *   files                   = files (JSON). As imagens continuam hospedadas em enem.dev.
 *   alternativa.texto       = text ?? ''  | file = file | letra = letter | eh_correta = isCorrect
 *   id_area                 = area_conhecimento.codigo = discipline
 *   id_assunto              = area_conhecimento.id_assunto_padrao
 *   campanha='medio', origem='enem', dificuldade='2' (a API não traz dificuldade)
 *   feedback                = não gravado (a API não tem explicação; o historicoController usa texto padrão)
 */
const mysql = require('mysql2/promise');
require('dotenv').config();

const BASE = 'https://api.enem.dev/v1';
const AREAS = ['linguagens', 'ciencias-humanas', 'ciencias-natureza', 'matematica'];
const MIN_INTERVAL_MS = 1100; // limite da API: 1 req/s em endpoints sem cache
const IMAGEM_AUSENTE = 'enem.dev/broken-image.svg';

// ---------- util ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastCall = 0;

async function api(path) {
  for (let tentativa = 1; tentativa <= 6; tentativa++) {
    const espera = lastCall + MIN_INTERVAL_MS - Date.now();
    if (espera > 0) await sleep(espera);
    lastCall = Date.now();
    const res = await fetch(`${BASE}${path}`);
    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(ra) && ra > 0 ? ra : 10_000); // Retry-After vem em ms
      continue;
    }
    if (!res.ok) {
      const err = new Error(`GET ${path} -> ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }
  throw new Error(`GET ${path}: 429 persistente`);
}

function parseArgs(argv) {
  const o = { dryRun: false, adopt: false, desativar: false, idioma: 'ingles', anos: null, areas: AREAS };
  for (const a of argv) {
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--adopt-legacy') o.adopt = true;
    else if (a === '--desativar-nao-casadas') o.desativar = true;
    else if (a.startsWith('--idioma=')) o.idioma = a.split('=')[1];
    else if (a.startsWith('--areas=')) o.areas = a.split('=')[1].split(',').map((s) => s.trim());
    else if (a.startsWith('--anos=')) {
      const v = a.split('=')[1];
      const r = v.match(/^(\d{4})-(\d{4})$/);
      o.anos = r
        ? Array.from({ length: +r[2] - +r[1] + 1 }, (_, i) => +r[1] + i)
        : v.split(',').map(Number);
    } else throw new Error(`Opção desconhecida: ${a}`);
  }
  for (const ar of o.areas) if (!AREAS.includes(ar)) throw new Error(`Área inválida: ${ar}`);
  if (!['ingles', 'espanhol', 'todos'].includes(o.idioma)) throw new Error('--idioma inválido');
  return o;
}

const norm = (s) =>
  String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// ---------- transformação (pura, testável) ----------
function transformQuestion(q) {
  const alternatives = Array.isArray(q.alternatives) ? q.alternatives : [];
  const corretas = alternatives.filter((a) => a.isCorrect === true);
  if (!q.discipline) return { skip: 'sem disciplina' };
  if (corretas.length !== 1) return { skip: `gabarito inválido (${corretas.length} corretas)` };
  if (alternatives.length < 2) return { skip: 'menos de 2 alternativas' };
  // O enem.dev marca figuras perdidas com broken-image.svg. Sem a figura a
  // questão fica incompleta (ver migration 013), então não entra no jogo.
  if (JSON.stringify(q).includes(IMAGEM_AUSENTE)) return { skip: 'imagem ausente na origem (broken-image.svg)' };

  const contexto = String(q.context || '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim();
  const intro = String(q.alternativesIntroduction || '').trim();
  const pergunta = [contexto, intro].filter(Boolean).join('\n\n') || String(q.title || '').trim();

  return {
    area: q.discipline,
    ano: q.year,
    indice: q.index,
    idioma: q.language || '',
    pergunta,
    introducao: intro || null,
    files: Array.isArray(q.files) && q.files.length ? q.files : null,
    alternativas: alternatives.map((a) => ({
      letra: a.letter,
      texto: a.text ?? '',
      file: a.file ?? null,
      eh_correta: a.isCorrect ? 1 : 0,
    })),
  };
}

// ---------- banco ----------
async function carregarAreas(conn) {
  const [rows] = await conn.query('SELECT id, codigo, id_assunto_padrao FROM area_conhecimento');
  const map = new Map(rows.map((r) => [r.codigo, r]));
  for (const a of AREAS) if (!map.has(a)) throw new Error(`area_conhecimento sem "${a}" — rode a migration 011`);
  return map;
}

async function carregarLegadas(conn) {
  const [rows] = await conn.query(
    `SELECT id, pergunta, files, enem_ano, enem_indice FROM quiz
      WHERE campanha = 'medio' AND origem = 'enem' AND id_area IS NULL`
  );
  const porChave = new Map();
  const porTexto = new Map();
  for (const r of rows) {
    if (r.enem_ano && r.enem_indice) porChave.set(`${r.enem_ano}|${r.enem_indice}`, r);
    porTexto.set(norm(r.pergunta).slice(0, 160), r);
  }
  return { rows, porChave, porTexto };
}

async function gravar(conn, t, areas, legadas, stats) {
  const area = areas.get(t.area);
  const [existente] = await conn.query(
    'SELECT id FROM quiz WHERE enem_ano = ? AND enem_indice = ? AND enem_idioma = ?',
    [t.ano, t.indice, t.idioma]
  );
  let id = existente[0]?.id ?? null;
  let adotada = false;
  if (id && legadas) { const l = legadas.rows.find((r) => r.id === id); if (l) l.usada = true; }

  if (!id && legadas) {
    const leg =
      (t.idioma === '' && legadas.porChave.get(`${t.ano}|${t.indice}`)) ||
      legadas.porTexto.get(norm(t.pergunta).slice(0, 160));
    if (leg && !leg.usada) { id = leg.id; leg.usada = true; adotada = true; }
  }

  const filesJson = t.files ? JSON.stringify(t.files) : null;

  if (id) {
    await conn.query(
      `UPDATE quiz SET id_assunto = ?, id_area = ?, pergunta = ?, introducao_alternativas = ?, files = ?,
              campanha = 'medio', origem = 'enem', enem_ano = ?, enem_indice = ?, enem_idioma = ?, ativo = 1
        WHERE id = ?`,
      [area.id_assunto_padrao, area.id, t.pergunta, t.introducao, filesJson, t.ano, t.indice, t.idioma, id]
    );
    // Alternativas já respondidas não podem ser apagadas (FK em historico_resposta):
    // atualiza no lugar. Alternativas legadas sem letra são casadas pelo texto.
    const [atuais] = await conn.query('SELECT id, texto, letra FROM alternativa WHERE id_quiz = ?', [id]);
    const usadas = new Set();
    for (const alt of t.alternativas) {
      const igual =
        atuais.find((a) => a.letra === alt.letra && !usadas.has(a.id)) ||
        atuais.find((a) => !a.letra && !usadas.has(a.id) && norm(a.texto) === norm(alt.texto) && alt.texto !== '');
      if (igual) {
        usadas.add(igual.id);
        await conn.query('UPDATE alternativa SET letra = ?, texto = ?, file = ?, eh_correta = ? WHERE id = ?',
          [alt.letra, alt.texto, alt.file, alt.eh_correta, igual.id]);
      } else {
        const [r] = await conn.query(
          'INSERT INTO alternativa (id_quiz, letra, texto, file, eh_correta) VALUES (?, ?, ?, ?, ?)',
          [id, alt.letra, alt.texto, alt.file, alt.eh_correta]);
        usadas.add(r.insertId);
      }
    }
    // sobras (alternativas do banco que a API não tem): só remove se nunca foram respondidas
    for (const a of atuais.filter((x) => !usadas.has(x.id))) {
      const [h] = await conn.query('SELECT 1 FROM historico_resposta WHERE id_alternativa_escolhida = ? LIMIT 1', [a.id]);
      if (h.length) { stats.avisos.push(`quiz ${id}: alternativa ${a.id} respondida não casou com a API (mantida)`); }
      else await conn.query('DELETE FROM alternativa WHERE id = ?', [a.id]);
    }
    adotada ? stats.adotadas++ : stats.atualizadas++;
    return;
  }

  const [r] = await conn.query(
    `INSERT INTO quiz (id_assunto, id_area, pergunta, introducao_alternativas, dificuldade, campanha, origem,
                       files, enem_ano, enem_indice, enem_idioma, ativo)
     VALUES (?, ?, ?, ?, '2', 'medio', 'enem', ?, ?, ?, ?, 1)`,
    [area.id_assunto_padrao, area.id, t.pergunta, t.introducao, filesJson, t.ano, t.indice, t.idioma]
  );
  for (const alt of t.alternativas) {
    await conn.query('INSERT INTO alternativa (id_quiz, letra, texto, file, eh_correta) VALUES (?, ?, ?, ?, ?)',
      [r.insertId, alt.letra, alt.texto, alt.file, alt.eh_correta]);
  }
  stats.novas++;
}

// ---------- main ----------
async function main() {
  const opt = parseArgs(process.argv.slice(2));
  const stats = { lidas: 0, novas: 0, atualizadas: 0, adotadas: 0, puladas: 0, avisos: [], porArea: {} };

  const exames = await api('/exams');
  let anos = opt.anos || exames.map((e) => e.year).sort();
  console.log(`Anos: ${anos.join(', ')} | áreas: ${opt.areas.join(', ')} | idioma: ${opt.idioma}${opt.dryRun ? ' | DRY-RUN' : ''}`);

  const conn = await mysql.createConnection({
    host: process.env.DB_HOST, user: process.env.DB_USER,
    password: process.env.DB_PASS, database: process.env.DB_NAME,
  });
  try {
    const areas = await carregarAreas(conn);
    const legadas = opt.adopt ? await carregarLegadas(conn) : null;

    for (const ano of anos) {
      let offset = 0, limit = 50, temMais = true;
      while (temMais) {
        let pagina;
        try {
          pagina = await api(`/exams/${ano}/questions?limit=${limit}&offset=${offset}`);
        } catch (e) {
          if ((e.status === 400 || e.status === 422) && limit > 10) { limit = 10; continue; } // limite máximo desconhecido
          if (e.status === 404) { stats.avisos.push(`ano ${ano}: não encontrado`); break; }
          throw e;
        }
        for (const q of pagina.questions) {
          stats.lidas++;
          if (!opt.areas.includes(q.discipline)) { stats.puladas++; continue; }
          if (q.language && opt.idioma !== 'todos' && q.language !== opt.idioma) { stats.puladas++; continue; }
          const t = transformQuestion(q);
          if (t.skip) { stats.puladas++; stats.avisos.push(`${q.title}: ${t.skip}`); continue; }
          stats.porArea[t.area] = (stats.porArea[t.area] || 0) + 1;
          if (opt.dryRun) continue;
          await conn.beginTransaction();
          try { await gravar(conn, t, areas, legadas, stats); await conn.commit(); }
          catch (e) { await conn.rollback(); stats.avisos.push(`${q.title}: ${e.message}`); stats.puladas++; }
        }
        temMais = pagina.metadata.hasMore;
        offset += limit;
      }
      console.log(`ano ${ano} ok (acumulado: ${stats.lidas} lidas)`);
    }

    if (legadas) {
      const orfas = legadas.rows.filter((r) => !r.usada);
      console.log(`Legadas sem correspondência: ${orfas.length}`);
      if (opt.desativar && !opt.dryRun && orfas.length) {
        await conn.query('UPDATE quiz SET ativo = 0 WHERE id IN (?)', [orfas.map((r) => r.id)]);
        console.log('  -> marcadas ativo=0');
      }
    }
  } finally {
    await conn.end();
  }

  console.log(JSON.stringify({ ...stats, avisos: stats.avisos.length }, null, 2));
  stats.avisos.slice(0, 40).forEach((a) => console.log('  aviso:', a));
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { transformQuestion, parseArgs, norm };
