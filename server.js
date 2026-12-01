// server.js — entrypoint fino. Toda a lógica do app vive em src/app.js.
// Mantido na raiz por compatibilidade com `npm start`.

const env = require('./src/config/env');  // valida .env e aborta se inválido
const app = require('./src/app');
const db = require('./src/config/db');
const llm = require('./src/services/llmClient');

const server = app.listen(env.port, () => {
  console.log(`Servidor rodando na porta ${env.port} (${env.nodeEnv})`);
  // Ordem dos provedores de IA (sem chaves), ex.: "Claude (...) → gratuito (...)".
  console.log(`[llm] explicações por IA: ${llm.describe()}`);
});

// Encerramento limpo: o Railway manda SIGTERM a cada redeploy. Para de aceitar
// conexões, deixa as requisições em andamento terminarem e fecha o pool do
// MySQL. Se algo travar (ex.: chamada longa ao LLM), sai à força em 10s.
let encerrando = false;
function shutdown(signal) {
  if (encerrando) return;
  encerrando = true;
  console.log(`${signal} recebido — encerrando...`);

  const forcar = setTimeout(() => {
    console.error('Encerramento demorou demais — saindo à força.');
    process.exit(1);
  }, 10000);
  forcar.unref();

  server.close(async () => {
    try {
      await db.end();
    } catch (err) {
      console.error('Erro ao fechar o pool do MySQL:', err);
    }
    process.exit(0);
  });
  // Conexões keep-alive ociosas segurariam o server.close() até o timeout.
  server.closeIdleConnections();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
