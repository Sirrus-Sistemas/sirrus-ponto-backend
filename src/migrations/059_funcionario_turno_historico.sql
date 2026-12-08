USE ponto_web;

-- `funcionarios.turno_id` é um campo único "atual" — trocar a Tabela de
-- Horários de alguém recalculava TODOS os meses passados com o turno novo
-- (ex.: mudar o turno hoje reescrevia o cálculo de novembro inteiro). Esta
-- tabela guarda a partir de quando cada turno valeu, pra buildEspelho
-- resolver qual turno estava em vigor no mês que está calculando, não o
-- turno de hoje. `funcionarios.turno_id` continua sendo o "atual" (cadastro,
-- listagens) — esta tabela só serve de histórico pro cálculo.
CREATE TABLE IF NOT EXISTS funcionario_turno_historico (
  id              INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  funcionario_id  INT UNSIGNED NOT NULL,
  turno_id        INT UNSIGNED NULL COMMENT 'NULL = sem turno a partir desta data',
  vigencia_inicio DATE NOT NULL,
  created_by      INT UNSIGNED NULL,
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT fk_fth_funcionario
    FOREIGN KEY (funcionario_id) REFERENCES funcionarios(id)
    ON DELETE CASCADE,
  CONSTRAINT fk_fth_turno
    FOREIGN KEY (turno_id) REFERENCES turnos(id)
    ON DELETE SET NULL,

  UNIQUE KEY uk_fth_func_data (funcionario_id, vigencia_inicio)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Backfill: quem já tem turno_id hoje passa a valer "desde sempre" (admissão,
-- ou 2000-01-01 se não tiver admissão cadastrada) — preserva o cálculo de
-- todo o histórico já existente exatamente como estava.
INSERT IGNORE INTO funcionario_turno_historico (funcionario_id, turno_id, vigencia_inicio)
SELECT id, turno_id, COALESCE(data_admissao, '2000-01-01')
  FROM funcionarios
 WHERE turno_id IS NOT NULL;
