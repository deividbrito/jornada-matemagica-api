-- ============================================================
-- 011_enem_estrutura.sql
-- Reestrutura o banco para questões do ENEM nas 4 áreas
-- (Linguagens, Ciências da Natureza, Ciências Humanas, Matemática).
--
-- O que muda:
--   * area_conhecimento: as 4 áreas (códigos iguais aos da API enem.dev).
--   * quiz: origem, id_area, enem_ano, enem_indice, enem_idioma,
--           introducao_alternativas e ativo (soft-delete, pois
--           historico_resposta referencia quiz/alternativa).
--   * alternativa: letra (A-E) e texto TEXT (ENEM passa de 500 chars).
--   * Backfill das questões legadas da campanha "medio" (migration 009):
--     marca origem='enem' e extrai ano/número da URL da 1ª imagem.
--     A área e o assunto correto vêm do script scripts/import-enem.js
--     (a API é a fonte da disciplina), não são chutados aqui.
--
-- Idempotente: helpers conferem information_schema antes de alterar.
-- Roda no deploy (railway.json: npm run migrate).
-- ============================================================

DROP PROCEDURE IF EXISTS jm_add_column_if_missing;
DROP PROCEDURE IF EXISTS jm_add_index_if_missing;
DROP PROCEDURE IF EXISTS jm_add_fk_if_missing;

DELIMITER //

CREATE PROCEDURE jm_add_column_if_missing(
  IN p_table VARCHAR(64),
  IN p_column VARCHAR(64),
  IN p_definition VARCHAR(500)
)
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = p_table
       AND COLUMN_NAME = p_column
  ) THEN
    SET @ddl := CONCAT('ALTER TABLE ', p_table, ' ADD COLUMN ', p_column, ' ', p_definition);
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END //

CREATE PROCEDURE jm_add_index_if_missing(
  IN p_table VARCHAR(64),
  IN p_index VARCHAR(64),
  IN p_cols VARCHAR(255),
  IN p_unique TINYINT
)
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = p_table
       AND INDEX_NAME = p_index
  ) THEN
    SET @ddl := CONCAT('ALTER TABLE ', p_table, ' ADD ',
                       IF(p_unique = 1, 'UNIQUE ', ''), 'INDEX ', p_index, ' (', p_cols, ')');
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END //

CREATE PROCEDURE jm_add_fk_if_missing(
  IN p_table VARCHAR(64),
  IN p_fk VARCHAR(64),
  IN p_column VARCHAR(64),
  IN p_ref_table VARCHAR(64),
  IN p_ref_column VARCHAR(64)
)
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
     WHERE CONSTRAINT_SCHEMA = DATABASE()
       AND TABLE_NAME = p_table
       AND CONSTRAINT_NAME = p_fk
       AND CONSTRAINT_TYPE = 'FOREIGN KEY'
  ) THEN
    SET @ddl := CONCAT('ALTER TABLE ', p_table, ' ADD CONSTRAINT ', p_fk,
                       ' FOREIGN KEY (', p_column, ') REFERENCES ', p_ref_table,
                       ' (', p_ref_column, ') ON DELETE SET NULL');
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END //

DELIMITER ;

-- ===== 1) Assuntos "guarda-chuva" das áreas (sem fixar IDs: não colide com o que já existe) =====
INSERT INTO assunto (nome_assunto)
SELECT 'ENEM — Matemática e suas Tecnologias' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM assunto WHERE nome_assunto = 'ENEM — Matemática e suas Tecnologias');

INSERT INTO assunto (nome_assunto)
SELECT 'ENEM — Linguagens, Códigos e suas Tecnologias' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM assunto WHERE nome_assunto = 'ENEM — Linguagens, Códigos e suas Tecnologias');

INSERT INTO assunto (nome_assunto)
SELECT 'ENEM — Ciências da Natureza e suas Tecnologias' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM assunto WHERE nome_assunto = 'ENEM — Ciências da Natureza e suas Tecnologias');

INSERT INTO assunto (nome_assunto)
SELECT 'ENEM — Ciências Humanas e suas Tecnologias' FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM assunto WHERE nome_assunto = 'ENEM — Ciências Humanas e suas Tecnologias');

-- ===== 2) area_conhecimento =====
CREATE TABLE IF NOT EXISTS area_conhecimento (
  id                INT NOT NULL AUTO_INCREMENT,
  codigo            VARCHAR(30) NOT NULL,   -- igual ao `discipline` da API enem.dev
  nome              VARCHAR(100) NOT NULL,
  id_assunto_padrao INT NULL,               -- assunto usado por quiz.id_assunto das questões ENEM da área
  ordem             INT NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  UNIQUE KEY uk_area_codigo (codigo),
  CONSTRAINT fk_area_assunto
    FOREIGN KEY (id_assunto_padrao) REFERENCES assunto (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO area_conhecimento (codigo, nome, id_assunto_padrao, ordem) VALUES
  ('linguagens', 'Linguagens, Códigos e suas Tecnologias',
     (SELECT id FROM assunto WHERE nome_assunto = 'ENEM — Linguagens, Códigos e suas Tecnologias' LIMIT 1), 1),
  ('ciencias-humanas', 'Ciências Humanas e suas Tecnologias',
     (SELECT id FROM assunto WHERE nome_assunto = 'ENEM — Ciências Humanas e suas Tecnologias' LIMIT 1), 2),
  ('ciencias-natureza', 'Ciências da Natureza e suas Tecnologias',
     (SELECT id FROM assunto WHERE nome_assunto = 'ENEM — Ciências da Natureza e suas Tecnologias' LIMIT 1), 3),
  ('matematica', 'Matemática e suas Tecnologias',
     (SELECT id FROM assunto WHERE nome_assunto = 'ENEM — Matemática e suas Tecnologias' LIMIT 1), 4)
ON DUPLICATE KEY UPDATE
  nome = VALUES(nome),
  id_assunto_padrao = VALUES(id_assunto_padrao),
  ordem = VALUES(ordem);

-- ===== 3) quiz: metadados ENEM =====
CALL jm_add_column_if_missing('quiz', 'origem', "VARCHAR(20) NOT NULL DEFAULT 'autoral'");
CALL jm_add_column_if_missing('quiz', 'id_area', 'INT NULL');
CALL jm_add_column_if_missing('quiz', 'enem_ano', 'SMALLINT NULL');
CALL jm_add_column_if_missing('quiz', 'enem_indice', 'SMALLINT NULL');
CALL jm_add_column_if_missing('quiz', 'enem_idioma', "VARCHAR(20) NOT NULL DEFAULT ''");
CALL jm_add_column_if_missing('quiz', 'introducao_alternativas', 'TEXT NULL');
CALL jm_add_column_if_missing('quiz', 'ativo', 'TINYINT(1) NOT NULL DEFAULT 1');

CALL jm_add_fk_if_missing('quiz', 'fk_quiz_area', 'id_area', 'area_conhecimento', 'id');
-- Uma questão do ENEM = (ano, nº, idioma). enem_idioma é '' (não NULL) quando não há
-- variante de língua estrangeira, senão o UNIQUE não protegeria (NULL != NULL).
-- Questões autorais têm enem_ano NULL e ficam fora da restrição.
CALL jm_add_index_if_missing('quiz', 'uk_quiz_enem', 'enem_ano, enem_indice, enem_idioma', 1);
CALL jm_add_index_if_missing('quiz', 'idx_quiz_pool', 'campanha, ativo, id_area, dificuldade', 0);

-- ===== 4) alternativa =====
CALL jm_add_column_if_missing('alternativa', 'letra', 'CHAR(1) NULL');
ALTER TABLE alternativa MODIFY COLUMN texto TEXT NOT NULL;
-- NULL permitido várias vezes (alternativas legadas sem letra); preenchido pelo importador.
CALL jm_add_index_if_missing('alternativa', 'uk_alternativa_letra', 'id_quiz, letra', 1);

-- ===== 5) Backfill das questões legadas (campanha "medio") =====
UPDATE quiz SET origem = 'enem' WHERE campanha = 'medio' AND origem = 'autoral';

-- ano e nº vêm da 1ª imagem (ex.: https://enem.dev/2009/questions/136/uuid.jpg).
-- UPDATE IGNORE: se dois legados caírem na mesma chave, o segundo é pulado
-- em vez de quebrar a migration (o importador resolve depois).
UPDATE IGNORE quiz SET
  enem_ano    = CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(files, '$[0]')), 'enem.dev/', -1), '/', 1) AS UNSIGNED),
  enem_indice = CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(files, '$[0]')), '/questions/', -1), '/', 1) AS UNSIGNED)
WHERE origem = 'enem'
  AND enem_ano IS NULL
  AND JSON_UNQUOTE(JSON_EXTRACT(files, '$[0]')) REGEXP '^https://enem[.]dev/[0-9]{4}/questions/[0-9]+/';

-- O seed 009 gravou como "explicação" só o título da questão
-- (ex.: 'Questão do ENEM — Questão 136 - ENEM 2009'). Sem feedback, o
-- historicoController cai no texto padrão ("Correto!" / "Resposta incorreta…").
DELETE FROM feedback WHERE explicacao LIKE 'Questão do ENEM — %';

DROP PROCEDURE IF EXISTS jm_add_column_if_missing;
DROP PROCEDURE IF EXISTS jm_add_index_if_missing;
DROP PROCEDURE IF EXISTS jm_add_fk_if_missing;
