USE ponto_web;

-- Trava dura de período: existência de uma linha aqui bloqueia lançar, editar,
-- excluir ou (des)considerar batida, lançar/editar/excluir ocorrência e aprovar
-- batida/ocorrência do mobile, pro escopo+mês cobertos. Apagar a linha reabre.
-- Resolução em cascata: funcionário > lotação > empresa (ver fechamentoService.js).
CREATE TABLE IF NOT EXISTS fechamentos_periodo (
  id              INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  empresa_id      INT UNSIGNED NOT NULL,
  escopo_tipo     ENUM('empresa','lotacao','funcionario') NOT NULL,
  -- 0 quando escopo_tipo = empresa (não pode ser NULL: MySQL trata NULL como
  -- sempre distinto na UNIQUE KEY abaixo, o que deixaria fechar a empresa
  -- duas vezes pro mesmo mês sem erro nenhum).
  escopo_id       INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '0 quando escopo_tipo = empresa; lotacao_id ou funcionario_id nos outros casos',
  mes_referencia  CHAR(7) NOT NULL COMMENT 'YYYY-MM',
  fechado_por     INT UNSIGNED NULL,
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_fp_empresa FOREIGN KEY (empresa_id) REFERENCES empresas(id) ON DELETE CASCADE,
  CONSTRAINT fk_fp_fechado_por FOREIGN KEY (fechado_por) REFERENCES funcionarios(id) ON DELETE SET NULL,
  UNIQUE KEY uk_fp_escopo (empresa_id, escopo_tipo, escopo_id, mes_referencia)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
