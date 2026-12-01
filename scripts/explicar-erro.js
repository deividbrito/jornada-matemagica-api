#!/usr/bin/env node
/**
 * Testa a explicação pedagógica pós-erro (LLM) pelo terminal — sem frontend.
 *
 * Uso:
 *   node scripts/explicar-erro.js --demo                    questão de exemplo embutida (não usa o banco)
 *   node scripts/explicar-erro.js --demo=enem               exemplo no estilo ENEM (Matemática)
 *   node scripts/explicar-erro.js --demo --dry-run          mostra o prompt sem chamar a API (não precisa de chave)
 *
 *   node scripts/explicar-erro.js --quiz=123 --letra=C      questão do banco + alternativa errada por LETRA (ENEM)
 *   node scripts/explicar-erro.js --quiz=123 --escolhida=456  ... ou por ID da alternativa
 *   node scripts/explicar-erro.js --quiz=123 --aleatoria    ... ou uma alternativa errada qualquer
 *   node scripts/explicar-erro.js --sortear --area=matematica --campanha=medio
 *                                                           sorteia questão + alternativa errada do banco
 * Opções:
 *   --dry-run     imprime o prompt (sistema + mensagem) e NÃO chama a API
 *   --sem-cache   ignora o cache `explicacao_ia` e regrava a explicação
 *   --json        saída em JSON (para comparar prompts/modelos em script)
 *   --ajuda       esta mensagem
 *
 * Requer .env com DB_* (e LLM_API_KEY, exceto em --dry-run). Veja .env.example.
 */
require('dotenv').config();

const AREAS = ['linguagens', 'ciencias-humanas', 'ciencias-natureza', 'matematica'];

// ---------- exemplos embutidos (--demo) ----------
const DEMOS = {
  fundamental: {
    escolhidaId: 4,
    ctx: {
      quiz: {
        id: 0, campanha: 'fundamental', area: null, nome_assunto: 'Frações', enem_ano: null, files: [],
        pergunta: 'Quanto é 3/4 de 20?',
      },
      alternativas: [
        { id: 1, letra: null, texto: '15', file: null, eh_correta: 1 },
        { id: 2, letra: null, texto: '12', file: null, eh_correta: 0 },
        { id: 3, letra: null, texto: '16', file: null, eh_correta: 0 },
        { id: 4, letra: null, texto: '5',  file: null, eh_correta: 0 },
      ],
      explicacaoReferencia:
        'Para achar 3/4 de 20, divida 20 em 4 partes iguais (5 em cada parte) e pegue 3 delas: 5 × 3 = 15.',
    },
  },
  enem: {
    escolhidaId: 12,
    ctx: {
      quiz: {
        id: 0, campanha: 'medio', area: 'matematica', nome_assunto: 'Porcentagem', enem_ano: null, files: [],
        pergunta:
          'Um reservatório tem capacidade para 2.000 litros e está com 35% dessa capacidade ocupada. ' +
          'Quantos litros ainda faltam para enchê-lo completamente?\n\nAssinale a alternativa correta.',
      },
      alternativas: [
        { id: 11, letra: 'A', texto: '65 litros',    file: null, eh_correta: 0 },
        { id: 12, letra: 'B', texto: '700 litros',   file: null, eh_correta: 0 },
        { id: 13, letra: 'C', texto: '1.300 litros', file: null, eh_correta: 1 },
        { id: 14, letra: 'D', texto: '1.650 litros', file: null, eh_correta: 0 },
        { id: 15, letra: 'E', texto: '1.935 litros', file: null, eh_correta: 0 },
      ],
      explicacaoReferencia: null,
    },
  },
};

// ---------- args ----------
function parseArgs(argv) {
  const o = { demo: null, quiz: null, letra: null, escolhida: null, aleatoria: false, sortear: false,
              area: null, campanha: null, dryRun: false, semCache: false, json: false, ajuda: false };
  for (const a of argv) {
    const [k, v] = a.split('=');
    switch (k) {
      case '--demo': o.demo = v || 'fundamental'; break;
      case '--quiz': o.quiz = Number(v); break;
      case '--letra': o.letra = (v || '').toUpperCase(); break;
      case '--escolhida': o.escolhida = Number(v); break;
      case '--aleatoria': o.aleatoria = true; break;
      case '--sortear': o.sortear = true; break;
      case '--area': o.area = v; break;
      case '--campanha': o.campanha = v; break;
      case '--dry-run': o.dryRun = true; break;
      case '--sem-cache': o.semCache = true; break;
      case '--json': o.json = true; break;
      case '--ajuda': case '--help': case '-h': o.ajuda = true; break;
      default: throw new Error(`Opção desconhecida: ${a}`);
    }
  }
  if (o.demo && !DEMOS[o.demo]) throw new Error(`--demo inválido (use: ${Object.keys(DEMOS).join(', ')})`);
  if (o.area && !AREAS.includes(o.area)) throw new Error(`--area inválida (use: ${AREAS.join(', ')})`);
  if (o.campanha && !['fundamental', 'medio'].includes(o.campanha)) throw new Error('--campanha inválida (fundamental | medio)');
  if (o.quiz !== null && !Number.isInteger(o.quiz)) throw new Error('--quiz deve ser um número (id da questão)');
  if (o.escolhida !== null && !Number.isInteger(o.escolhida)) throw new Error('--escolhida deve ser um número (id da alternativa)');
  return o;
}

// ---------- saída ----------
const cortar = (s, n) => (s.length > n ? s.slice(0, n).trimEnd() + '…' : s);
const linha = (titulo) => `\n── ${titulo} ${'─'.repeat(Math.max(2, 70 - titulo.length))}`;

function descreverAlt(ctx, id) {
  const alts = ctx.alternativas.map((a, i) => ({ ...a, rotulo: a.letra || String.fromCharCode(65 + i) }));
  const a = alts.find((x) => x.id === id);
  return a ? `${a.rotulo}) ${a.texto || '(imagem)'}` : `#${id}`;
}

function imprimirContexto(ctx, escolhidaId) {
  const q = ctx.quiz;
  const tags = [q.campanha, q.area, q.enem_ano].filter(Boolean).join(' · ');
  console.log(linha(`Questão ${q.id ? '#' + q.id + ' ' : ''}[${tags}]`));
  console.log(cortar(String(q.pergunta).replace(/\s+/g, ' '), 400));
  const correta = ctx.alternativas.find((a) => a.eh_correta == 1 || a.eh_correta === true);
  console.log(`\nAluno marcou : ${descreverAlt(ctx, escolhidaId)}`);
  console.log(`Gabarito     : ${correta ? descreverAlt(ctx, correta.id) : '?'}`);
}

function imprimirPrompt(prompt) {
  console.log(linha('PROMPT DE SISTEMA'));
  console.log(prompt.system);
  console.log(linha('MENSAGEM DO USUÁRIO'));
  for (const b of prompt.content) {
    console.log(b.type === 'image' ? `[imagem anexada: ${b.source.url}]` : b.text);
  }
  const m = prompt.meta;
  console.log(linha('META'));
  console.log(`imagens anexadas: ${m.imagens} | ignoradas: ${m.imagensIgnoradas} | limite de palavras: ${m.limitePalavras}`);
}

function imprimirResultado(r) {
  const seg = (r.latenciaMs / 1000).toFixed(1);
  const tok = r.usage && r.usage.inputTokens != null ? ` · ${r.usage.inputTokens} in / ${r.usage.outputTokens} out tokens` : '';
  const info = r.origem === 'cache'
    ? `cache · ${r.modelo}`
    : `${r.modelo} · ${seg}s${tok}${r.imagensAnexadas ? ` · ${r.imagensAnexadas} imagem(ns)` : ''}`;
  console.log(linha(`Explicação (${info})`));
  console.log(r.texto);
  console.log(`\n(${r.texto.split(/\s+/).length} palavras · prompt ${r.promptVersao})`);
}

// O erro que chega aqui é o do ÚLTIMO provedor tentado (err.provider): com
// Claude + gratuito configurados, os dois falharam.
function dicaDeErro(err) {
  const claude = err.provider === 'claude';
  const chave = claude ? 'ANTHROPIC_API_KEY' : 'LLM_API_KEY';
  const modelo = claude ? 'ANTHROPIC_MODEL' : 'LLM_MODEL';
  const timeout = claude ? 'ANTHROPIC_TIMEOUT_MS' : 'LLM_TIMEOUT_MS';
  switch (err.type) {
    case 'config': return 'Configure a IA no .env (ANTHROPIC_API_KEY para o Claude e/ou LLM_PROVIDER=openai + LLM_MODEL para o gratuito; veja .env.example) ou use --dry-run para só ver o prompt.';
    case 'auth': return `A chave foi recusada: confira ${chave} (sem espaços/aspas) e se a conta tem acesso à API.`;
    case 'invalid_request': return `Requisição recusada: confira ${modelo} (nome do modelo) e a mensagem acima.`;
    case 'rate_limit': return 'Limite de requisições atingido; aguarde um pouco e tente de novo.';
    case 'timeout': return `Aumente ${timeout} (ou LLM_TOTAL_TIMEOUT_MS) ou tente de novo.`;
    case 'network': return 'Sem conexão com a API do LLM (rede/proxy/firewall).';
    case 'refusal': return 'O Claude recusou este pedido (filtro de segurança); o provedor gratuito é usado se estiver configurado.';
    case 'paused': return 'O Claude falhou há pouco e está em pausa; tente de novo em alguns segundos.';
    default: return null;
  }
}

// ---------- escolha da questão/alternativa (modo banco) ----------
function pickWrong(ctx, o) {
  const erradas = ctx.alternativas.filter((a) => !(a.eh_correta == 1 || a.eh_correta === true));
  if (!erradas.length) throw new Error('A questão não tem alternativas erradas.');
  if (o.escolhida) {
    const a = ctx.alternativas.find((x) => x.id === o.escolhida);
    if (!a) throw new Error(`Alternativa ${o.escolhida} não pertence à questão ${ctx.quiz.id}.`);
    return a.id;
  }
  if (o.letra) {
    const a = ctx.alternativas.find((x) => (x.letra || '').toUpperCase() === o.letra);
    if (!a) throw new Error(`Letra "${o.letra}" não existe na questão ${ctx.quiz.id} (letras: ${ctx.alternativas.map((x) => x.letra || '—').join(', ')}).`);
    return a.id;
  }
  return erradas[Math.floor(Math.random() * erradas.length)].id;
}

// ---------- main ----------
async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.ajuda || process.argv.length <= 2) {
    console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n/, '').replace(/^\/\*\*\n|^ \* ?/gm, ''));
    return;
  }

  const service = require('../src/services/explicacaoService');
  let ctx, escolhidaId, resultado;

  if (o.demo) {
    ({ ctx, escolhidaId } = { ctx: DEMOS[o.demo].ctx, escolhidaId: DEMOS[o.demo].escolhidaId });
    imprimirContexto(ctx, escolhidaId);
    resultado = await service.explicarContexto(ctx, escolhidaId, { dryRun: o.dryRun });
  } else {
    let idQuiz = o.quiz;
    if (o.sortear) {
      const quizModel = require('../src/models/quizModel');
      const [pool] = await quizModel.getPoolIds({ campanha: o.campanha || undefined, area: o.area || undefined });
      if (!pool.length) throw new Error('Nenhuma questão ativa para esses filtros.');
      idQuiz = pool[Math.floor(Math.random() * pool.length)].id;
    }
    if (!idQuiz) throw new Error('Informe --quiz=ID, --sortear ou --demo. Use --ajuda.');

    ctx = await service.carregarContexto(idQuiz);
    if (!ctx) throw new Error(`Questão ${idQuiz} não encontrada.`);
    escolhidaId = pickWrong(ctx, o);
    imprimirContexto(ctx, escolhidaId);
    resultado = await service.gerarExplicacaoPosErro({
      idQuiz, idAlternativaEscolhida: escolhidaId, usarCache: !o.semCache, dryRun: o.dryRun,
    });
  }

  if (o.json) {
    const { contexto, ...resto } = resultado;
    console.log(JSON.stringify(resto, null, 2));
  } else if (resultado.dryRun) {
    imprimirPrompt(resultado.prompt);
  } else {
    imprimirResultado(resultado);
  }
}

main()
  .catch((err) => {
    console.error(`\nErro: ${err.message}`);
    const dica = err.name === 'LlmError' ? dicaDeErro(err) : null;
    if (dica) console.error(`Dica: ${dica}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    // O pool do MySQL mantém o processo vivo: fecha se foi aberto.
    try {
      const dbPath = require.resolve('../src/config/db');
      if (require.cache[dbPath]) await require.cache[dbPath].exports.end();
    } catch (_) { /* nada a fechar */ }
  });
