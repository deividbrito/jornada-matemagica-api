#!/usr/bin/env node
/**
 * Mostra as explicações pós-erro (IA) guardadas no cache `explicacao_ia`.
 * Só leitura: não chama a IA nem altera o banco. Usa as credenciais do .env.
 *
 * Uso:
 *   node scripts/ver-explicacoes.js               as 20 mais recentes (início do texto)
 *   node scripts/ver-explicacoes.js --limite=50   as 50 mais recentes
 *   node scripts/ver-explicacoes.js --quiz=2199   texto completo das explicações de uma questão
 *   node scripts/ver-explicacoes.js --resumo      total por modelo e tokens gastos
 *   node scripts/ver-explicacoes.js --ajuda       esta mensagem
 *
 * Horários em Brasília (o banco guarda em UTC).
 */
require('dotenv').config();

function parseArgs(argv) {
  const o = { limite: 20, quiz: null, resumo: false, ajuda: false };
  for (const a of argv) {
    const [k, v] = a.split('=');
    switch (k) {
      case '--limite': o.limite = Number(v); break;
      case '--quiz': o.quiz = Number(v); break;
      case '--resumo': o.resumo = true; break;
      case '--ajuda': case '--help': case '-h': o.ajuda = true; break;
      default: throw new Error(`Opção desconhecida: ${a} (use --ajuda)`);
    }
  }
  if (!(Number.isInteger(o.limite) && o.limite > 0 && o.limite <= 1000)) throw new Error('--limite deve ser de 1 a 1000');
  if (o.quiz !== null && !(Number.isInteger(o.quiz) && o.quiz > 0)) throw new Error('--quiz deve ser o id da questão');
  return o;
}

const horaBrasilia = (d) =>
  new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.ajuda) {
    console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n/, '').replace(/^\/\*\*\n|^ \* ?/gm, ''));
    return;
  }
  const db = require('../src/config/db');

  if (o.resumo) {
    const [rows] = await db.query(
      `SELECT modelo, prompt_versao, COUNT(*) AS explicacoes,
              SUM(tokens_entrada) AS tok_in, SUM(tokens_saida) AS tok_out,
              MAX(criado_em) AS ultima
         FROM explicacao_ia GROUP BY modelo, prompt_versao ORDER BY ultima DESC`
    );
    if (!rows.length) return console.log('Nenhuma explicação no cache ainda.');
    console.table(rows.map((r) => ({ ...r, ultima: horaBrasilia(r.ultima) })));
    return;
  }

  if (o.quiz) {
    const [rows] = await db.query(
      `SELECT a.letra, a.texto AS alternativa, e.modelo, e.criado_em, e.texto
         FROM explicacao_ia e JOIN alternativa a ON a.id = e.id_alternativa_escolhida
        WHERE e.id_quiz = ? ORDER BY a.letra, a.id`,
      [o.quiz]
    );
    if (!rows.length) return console.log(`Nenhuma explicação no cache para a questão ${o.quiz}.`);
    for (const r of rows) {
      console.log(`\n── Questão ${o.quiz} · aluno marcou ${r.letra || '?'}) ${String(r.alternativa || '(imagem)').slice(0, 60)}`);
      console.log(`   ${r.modelo} · ${horaBrasilia(r.criado_em)}\n`);
      console.log(r.texto);
    }
    return;
  }

  const [rows] = await db.query(
    `SELECT e.criado_em, e.id_quiz, a.letra, e.modelo, e.tokens_entrada AS tok_in,
            e.tokens_saida AS tok_out, LEFT(e.texto, 70) AS inicio
       FROM explicacao_ia e JOIN alternativa a ON a.id = e.id_alternativa_escolhida
      ORDER BY e.criado_em DESC LIMIT ?`,
    [o.limite]
  );
  if (!rows.length) return console.log('Nenhuma explicação no cache ainda.');
  const [[{ total }]] = await db.query('SELECT COUNT(*) AS total FROM explicacao_ia');
  console.log(`${total} explicação(ões) no cache · mostrando as ${rows.length} mais recentes`);
  console.table(rows.map((r) => ({ ...r, criado_em: horaBrasilia(r.criado_em) })));
}

main()
  .catch((err) => {
    console.error(`\nErro: ${err.message}`);
    if (err.code === 'ER_NO_SUCH_TABLE') console.error('Dica: rode `npm run migrate` para criar a tabela explicacao_ia.');
    process.exitCode = 1;
  })
  .finally(async () => {
    // O pool do MySQL mantém o processo vivo: fecha se foi aberto.
    try {
      const dbPath = require.resolve('../src/config/db');
      if (require.cache[dbPath]) await require.cache[dbPath].exports.end();
    } catch (_) { /* nada a fechar */ }
  });
