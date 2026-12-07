USE ponto_web;

-- Remove da fila de comunicação com o relógio os itens ainda não enviados de
-- funcionários que não devem estar no equipamento (inativos ou "não bate
-- ponto"). Eram enfileirados como 'atualizar' a cada edição do cadastro e
-- falhavam no relógio ("Usuário não encontrado" / "sem pis cadastrado").
-- 'excluir' é mantido: tirar alguém do relógio vale em qualquer situação.
DELETE f FROM relogio_sync_fila f
  JOIN funcionarios func ON func.id = f.funcionario_id
 WHERE f.operacao <> 'excluir'
   AND f.status IN ('pendente', 'erro')
   AND (func.ativo <> 1 OR func.controla_ponto <> 1);
