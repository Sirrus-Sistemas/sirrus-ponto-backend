USE ponto_web;

-- O login de suporte (CPF do técnico + senha diária, ver suporteService.js)
-- não passa pela tabela `usuarios` — então desativar o login normal de um
-- funcionário não impede que ele entre por essa porta, com privilégio admin,
-- e edite ponto/ocorrência de qualquer um, inclusive o próprio. Esta coluna
-- deixa bloquear isso especificamente para a(s) empresa(s) que precisarem
-- (ex.: a própria Sirrus Sistemas), sem tirar o CPF do técnico de
-- SUPORTE_CPFS — ele continua podendo dar suporte às empresas clientes.
ALTER TABLE empresas
  ADD COLUMN bloquear_suporte_tecnico TINYINT(1) NOT NULL DEFAULT 0
    COMMENT '1 = login de suporte (CPF + senha diária) não pode entrar nesta empresa'
    AFTER ativa;

UPDATE empresas SET bloquear_suporte_tecnico = 1 WHERE id = 4;
