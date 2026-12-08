import { query } from '../config/database.js';

export const FechamentoPeriodoRepository = {
  /**
   * Fechamentos ativos que cobrem este funcionário neste mês, em ordem de
   * precedência (funcionário primeiro, depois lotação, depois empresa) — quem
   * chama só precisa olhar o primeiro resultado pra saber se está fechado e
   * por qual escopo.
   */
  async buscarAtivos(empresaId, funcionarioId, lotacaoId, mesReferencia) {
    return query(
      `SELECT id, escopo_tipo, escopo_id, mes_referencia, fechado_por, created_at
         FROM fechamentos_periodo
        WHERE empresa_id = ? AND mes_referencia = ?
          AND (
                (escopo_tipo = 'funcionario' AND escopo_id = ?)
             OR (escopo_tipo = 'lotacao' AND escopo_id = ?)
             OR (escopo_tipo = 'empresa')
              )
        ORDER BY FIELD(escopo_tipo, 'funcionario', 'lotacao', 'empresa')
        LIMIT 1`,
      [empresaId, mesReferencia, funcionarioId, lotacaoId ?? 0],
    );
  },

  async listar(empresaId, mesReferencia) {
    return query(
      `SELECT f.id, f.escopo_tipo, f.escopo_id, f.mes_referencia, f.created_at,
              u.nome AS fechado_por_nome,
              CASE f.escopo_tipo
                WHEN 'lotacao' THEN l.nome
                WHEN 'funcionario' THEN fn.nome
                ELSE NULL
              END AS escopo_nome
         FROM fechamentos_periodo f
         LEFT JOIN funcionarios u ON u.id = f.fechado_por
         LEFT JOIN lotacoes l ON f.escopo_tipo = 'lotacao' AND l.id = f.escopo_id
         LEFT JOIN funcionarios fn ON f.escopo_tipo = 'funcionario' AND fn.id = f.escopo_id
        WHERE f.empresa_id = ? AND f.mes_referencia = ?
        ORDER BY FIELD(f.escopo_tipo, 'empresa', 'lotacao', 'funcionario'), escopo_nome`,
      [empresaId, mesReferencia],
    );
  },

  async buscarPorId(id, empresaId) {
    const [row] = await query(
      'SELECT * FROM fechamentos_periodo WHERE id = ? AND empresa_id = ?',
      [id, empresaId],
    );
    return row || null;
  },

  async criar({ empresaId, escopoTipo, escopoId, mesReferencia, fechadoPor }) {
    const result = await query(
      `INSERT INTO fechamentos_periodo (empresa_id, escopo_tipo, escopo_id, mes_referencia, fechado_por)
       VALUES (?, ?, ?, ?, ?)`,
      [empresaId, escopoTipo, escopoId ?? 0, mesReferencia, fechadoPor],
    );
    return result.insertId;
  },

  async excluir(id, empresaId) {
    const result = await query(
      'DELETE FROM fechamentos_periodo WHERE id = ? AND empresa_id = ?',
      [id, empresaId],
    );
    return result.affectedRows > 0;
  },
};
