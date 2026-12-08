-- Parâmetro por empresa: se ligado (e aprovacao_mobile_ativa também ligado),
-- batidas do app mobile dentro da cerca eletrônica e da tolerância do turno
-- são aprovadas automaticamente ao importar (pull); as demais continuam
-- pendentes para aprovação manual.
ALTER TABLE empresas
  ADD COLUMN aprovacao_mobile_automatica TINYINT(1) NOT NULL DEFAULT 0
  COMMENT 'Aprova automaticamente batidas mobile dentro da cerca eletrônica e tolerância do turno'
  AFTER aprovacao_mobile_ativa;
