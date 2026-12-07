import { query, transaction } from '../config/database.js';

// Só funcionário ativo que bate ponto fica no relógio. Inativo ou "não bate
// ponto" (controla_ponto = 0, que normalmente nem tem PIS) não tem por que
// ser cadastrado/atualizado no equipamento — antes toda edição do cadastro
// enfileirava 'atualizar' pra todo mundo, e o relógio respondia "Usuário não
// encontrado" / "sem pis cadastrado", enchendo a Comunicação de erros falsos.
// 'excluir' é a exceção: tirar alguém do relógio vale em qualquer situação.
const ITEM_VALIDO_SQL = "(f.operacao = 'excluir' OR (func.ativo = 1 AND func.controla_ponto = 1))";

export function deveEstarNoRelogio(funcionario) {
  return Number(funcionario?.ativo) === 1 && Number(funcionario?.controla_ponto) === 1;
}

export const RelogioSyncRepository = {
  async enqueue(relogioId, funcionarioId, operacao) {
    await query(
      `INSERT INTO relogio_sync_fila (relogio_id, funcionario_id, operacao)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
         operacao      = VALUES(operacao),
         status        = 'pendente',
         tentativas    = 0,
         erro_msg      = NULL,
         processado_em = NULL`,
      [relogioId, funcionarioId, operacao],
    );
  },

  async enqueueForAllRelogios(empresaId, funcionarioId, operacao) {
    const relogios = await query(
      'SELECT id FROM relogios_ponto WHERE empresa_id = ? AND ativo = 1 AND usa_afd = 0',
      [empresaId],
    );
    for (const r of relogios) {
      await this.enqueue(r.id, funcionarioId, operacao);
    }
    return relogios.length;
  },

  /**
   * Enfileira o funcionário nos relógios da empresa conforme o cadastro
   * atual. `anterior` é o cadastro antes da edição (null num cadastro novo):
   * quem acabou de passar a bater ponto (ou foi reativado) vai como 'inserir',
   * porque ainda não existe no relógio — o sistema de coleta já cai pra
   * atualização sozinho se ele existir. Quem não deve estar no relógio não é
   * enfileirado, e itens antigos dele que ainda não foram enviados são
   * descartados por estarem obsoletos.
   */
  async enfileirarConformeCadastro(empresaId, funcionarioId, anterior = null) {
    const [atual] = await query('SELECT ativo, controla_ponto FROM funcionarios WHERE id = ?', [funcionarioId]);
    if (!deveEstarNoRelogio(atual)) {
      await query(
        `DELETE FROM relogio_sync_fila
          WHERE funcionario_id = ? AND operacao <> 'excluir' AND status IN ('pendente', 'erro')`,
        [funcionarioId],
      );
      return 0;
    }
    const operacao = anterior && deveEstarNoRelogio(anterior) ? 'atualizar' : 'inserir';
    return this.enqueueForAllRelogios(empresaId, funcionarioId, operacao);
  },

  // Para o sistema de coleta local
  //
  // LIMIT é interpolado direto na SQL, não parametrizado: o mysql2 falha
  // com "Incorrect arguments to mysqld_stmt_execute" (ER_WRONG_ARGUMENTS)
  // ao usar `LIMIT ?` via prepared statement (.execute()), independente
  // do valor. Seguro aqui porque limit nunca vem de entrada do usuário —
  // é sempre o default ou um inteiro passado internamente.
  async findPendingByRelogio(relogioId, limit = 200) {
    const limiteSeguro = Number.isInteger(limit) ? limit : 200;
    return query(
      `SELECT f.id AS fila_id, f.funcionario_id, f.operacao, f.tentativas,
              func.nome, func.cpf, func.pis, func.ativo
       FROM relogio_sync_fila f
       JOIN funcionarios func ON func.id = f.funcionario_id
       WHERE f.relogio_id = ? AND f.status = 'pendente' AND ${ITEM_VALIDO_SQL}
       ORDER BY f.criado_em
       LIMIT ${limiteSeguro}`,
      [relogioId],
    );
  },

  async ack(filaId, status, erroMsg = null) {
    await query(
      `UPDATE relogio_sync_fila
       SET status        = ?,
           erro_msg      = ?,
           processado_em = NOW(),
           tentativas    = tentativas + 1
       WHERE id = ?`,
      [status, erroMsg, filaId],
    );
  },

  // Para o frontend
  async findByRelogio(relogioId, { status, search } = {}) {
    const conditions = ['f.relogio_id = ?', ITEM_VALIDO_SQL];
    const params = [relogioId];
    if (status) { conditions.push('f.status = ?'); params.push(status); }
    if (search) { conditions.push('func.nome LIKE ?'); params.push(`%${search}%`); }

    return query(
      `SELECT f.id, f.funcionario_id, f.operacao, f.status, f.tentativas,
              f.erro_msg, f.criado_em, f.processado_em, f.atualizado_em,
              func.nome, func.cpf, func.pis, func.cargo,
              l.nome AS lotacao_nome, d.nome AS departamento_nome
       FROM relogio_sync_fila f
       JOIN funcionarios func ON func.id = f.funcionario_id
       LEFT JOIN lotacoes     l ON l.id = func.lotacao_id
       LEFT JOIN departamentos d ON d.id = func.departamento_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY
         CASE f.status WHEN 'pendente' THEN 0 WHEN 'erro' THEN 1 ELSE 2 END,
         f.atualizado_em DESC
       LIMIT 500`,
      params,
    );
  },

  async countPendingByEmpresa(empresaId) {
    return query(
      `SELECT f.relogio_id,
              SUM(f.status = 'pendente') AS total_pendente,
              SUM(f.status = 'erro')     AS total_erro
       FROM relogio_sync_fila f
       JOIN relogios_ponto r ON r.id = f.relogio_id
       JOIN funcionarios func ON func.id = f.funcionario_id
       WHERE r.empresa_id = ? AND ${ITEM_VALIDO_SQL}
       GROUP BY f.relogio_id`,
      [empresaId],
    );
  },

  async retryErrors(relogioId) {
    const result = await query(
      `UPDATE relogio_sync_fila f
       JOIN funcionarios func ON func.id = f.funcionario_id
       SET f.status = 'pendente', f.erro_msg = NULL, f.processado_em = NULL
       WHERE f.relogio_id = ? AND f.status = 'erro' AND ${ITEM_VALIDO_SQL}`,
      [relogioId],
    );
    return result.affectedRows;
  },

  async remove(filaId, relogioId) {
    const result = await query(
      'DELETE FROM relogio_sync_fila WHERE id = ? AND relogio_id = ?',
      [filaId, relogioId],
    );
    return result.affectedRows;
  },

  // ── Heartbeat / saúde ──────────────────────────────────────────────

  /**
   * Registra o heartbeat de um sistema de coleta. Uma empresa pode ter vários
   * (um Sync por loja, cada um marcado só com os relógios da sua rede), então
   * a lista de relógios é MESCLADA por id em vez de substituída — senão o
   * Sync da loja A apagaria o status dos relógios da loja B a cada ciclo.
   * Cada item recebe o próprio `recebido_em`, para a tela saber quando um
   * relógio específico parou de ser reportado (Sync daquela loja caiu).
   * Itens de relógios removidos/inativados são descartados no merge.
   */
  async upsertHeartbeat(empresaId, { versao, status, ultimo_sync, relogios }) {
    const agora = new Date().toISOString();
    const recebidos = Array.isArray(relogios) ? relogios : [];

    await transaction(async (conn) => {
      await conn.execute(
        'INSERT IGNORE INTO relogio_sistema_saude (empresa_id, relogios) VALUES (?, ?)',
        [empresaId, '[]'],
      );
      const [[atual]] = await conn.execute(
        'SELECT relogios FROM relogio_sistema_saude WHERE empresa_id = ? FOR UPDATE',
        [empresaId],
      );
      const [ativos] = await conn.execute(
        'SELECT id FROM relogios_ponto WHERE empresa_id = ? AND ativo = 1',
        [empresaId],
      );
      const idsAtivos = new Set(ativos.map((r) => r.id));

      let anteriores = [];
      try { anteriores = JSON.parse(atual?.relogios || '[]'); } catch { anteriores = []; }
      if (!Array.isArray(anteriores)) anteriores = [];

      const porId = new Map();
      for (const r of anteriores) {
        if (r && idsAtivos.has(Number(r.id))) porId.set(Number(r.id), r);
      }
      for (const r of recebidos) {
        if (r && idsAtivos.has(Number(r.id))) porId.set(Number(r.id), { ...r, id: Number(r.id), recebido_em: agora });
      }

      await conn.execute(
        `UPDATE relogio_sistema_saude
            SET versao = ?, status = ?, ultimo_sync = ?, relogios = ?, recebido_em = NOW()
          WHERE empresa_id = ?`,
        [versao ?? null, status ?? null, ultimo_sync ?? null, JSON.stringify([...porId.values()]), empresaId],
      );
    });
  },

  async getSaude(empresaId) {
    const rows = await query(
      'SELECT * FROM relogio_sistema_saude WHERE empresa_id = ?',
      [empresaId],
    );
    const row = rows[0] ?? null;
    if (row?.relogios) {
      try { row.relogios = JSON.parse(row.relogios); } catch { row.relogios = []; }
    }
    return row;
  },
};
