-- ============================================================
-- 012_explicacao_ia.sql
-- Cache das explicações pós-erro geradas pelo LLM.
--
-- A explicação depende da questão E da alternativa errada escolhida,
-- então a chave é (quiz, alternativa, versão do prompt). Cada questão
-- tem no máximo 4-5 alternativas erradas: depois que cada uma foi
-- explicada uma vez, os próximos jogadores recebem a resposta do banco
-- (instantânea e sem custo de API).
--
--   * prompt_versao: ao melhorar os prompts, subir a versão em
--     src/prompts/explicacaoPosErro.js invalida o cache sem apagar nada.
--   * hash_contexto: sha256 do enunciado + alternativas + gabarito. Se a
--     questão for reimportada/corrigida (scripts/import-enem.js), o hash
--     muda e a explicação é regenerada.
--
-- Idempotente (CREATE TABLE IF NOT EXISTS).
-- ============================================================

CREATE TABLE IF NOT EXISTS explicacao_ia (
  id                       INT NOT NULL AUTO_INCREMENT,
  id_quiz                  INT NOT NULL,
  id_alternativa_escolhida INT NOT NULL,
  prompt_versao            VARCHAR(20) NOT NULL,
  hash_contexto            CHAR(64) NOT NULL,
  modelo                   VARCHAR(80) NOT NULL,
  texto                    TEXT NOT NULL,
  tokens_entrada           INT NULL,
  tokens_saida             INT NULL,
  criado_em                DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_explicacao_ia (id_quiz, id_alternativa_escolhida, prompt_versao),
  CONSTRAINT fk_explicacao_ia_quiz
    FOREIGN KEY (id_quiz) REFERENCES quiz (id) ON DELETE CASCADE,
  CONSTRAINT fk_explicacao_ia_alternativa
    FOREIGN KEY (id_alternativa_escolhida) REFERENCES alternativa (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
