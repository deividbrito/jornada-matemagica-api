// src/config/db.js
// Pool MySQL compartilhado. As credenciais vêm de config/env (já validadas
// na partida), não de uma segunda leitura do .env.

const mysql = require('mysql2');
const env = require('./env');

const pool = mysql.createPool({
  ...env.db,
  waitForConnections: true,
  connectionLimit: 10,
  // Mantém as conexões ociosas vivas: sem isso, o proxy/NAT pode derrubá-las
  // em silêncio e a 1ª query depois de um tempo parado falha com ECONNRESET.
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
});

pool.getConnection((err, connection) => {
  if (err) {
    console.error('Erro ao conectar ao banco de dados:', err);
  } else {
    console.log('Conectado ao banco de dados MySQL!');
    connection.release();
  }
});

module.exports = pool.promise();
