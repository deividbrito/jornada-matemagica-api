-- ============================================================
-- 013_desativa_questoes_imagem_ausente.sql
-- Desativa as questões do ENEM cuja imagem não existe na origem.
--
-- O dataset do enem.dev usa https://enem.dev/broken-image.svg como
-- marcador quando a figura da prova se perdeu. Nessas questões a figura
-- é essencial (charge, cartaz, foto, fórmula): sem ela o enunciado fica
-- incompleto. Ex.: a 2023/44 ficou só com "Essa campanha publicitária do
-- Ministério da Saúde visa".
--
-- Como achar essas questões no banco:
--   * seed 009: a 2408 (Aldrin) traz o marcador em `files`;
--   * scripts/import-enem.js: remove imagens em Markdown do enunciado,
--     então o marcador some e a questão só é reconhecível por
--     (ano, nº, idioma). Lista levantada varrendo api.enem.dev/v1 em
--     2026-12: todas de 2023.
--
-- O import-enem.js passou a pular essas questões, então uma nova
-- importação não as reativa.
--
-- Soft-delete (ativo = 0): historico_resposta aponta para quiz.
-- Idempotente.
-- ============================================================

UPDATE quiz
   SET ativo = 0
 WHERE ativo = 1
   AND (
        id = 2408
     OR CAST(files AS CHAR) LIKE '%enem.dev/broken-image.svg%'
     OR (enem_ano = 2023 AND enem_indice IN (44, 56, 65, 129) AND enem_idioma = '')
     OR (enem_ano = 2023 AND enem_indice = 1 AND enem_idioma = 'espanhol')
   );

UPDATE quiz q
  JOIN alternativa a ON a.id_quiz = q.id
   SET q.ativo = 0
 WHERE q.ativo = 1
   AND a.file LIKE '%enem.dev/broken-image.svg%';
