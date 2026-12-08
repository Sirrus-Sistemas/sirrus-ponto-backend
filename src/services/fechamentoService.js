import { query } from '../config/database.js';
import { FechamentoPeriodoRepository } from '../repositories/fechamentoPeriodoRepository.js';
import { RelogioMarcacaoRepository } from '../repositories/relogioMarcacaoRepository.js';
import { EspelhoPontoService } from './espelhoPontoService.js';
import { listarPendentesAprovacao, listarOcorrenciasPendentes } from './pontoMobileService.js';

function ultimoDiaMes(ano, mes) {
  return new Date(ano, mes, 0).getDate();
}

/** 'YYYY-MM' -> { ano, mes, dataInicio, dataFim } */
function partesMes(mesReferencia) {
  const [ano, mes] = mesReferencia.split('-').map(Number);
  const dia = String(ultimoDiaMes(ano, mes)).padStart(2, '0');
  return { ano, mes, dataInicio: `${mesReferencia}-01`, dataFim: `${mesReferencia}-${dia}` };
}

/**
 * Fechamento ativo (se houver) que cobre este funcionário neste mês, já
 * resolvendo a cascata funcionário > lotação > empresa. `null` = aberto.
 */
export async function periodoFechado(funcionarioId, data) {
  const [func] = await query(
    'SELECT empresa_id, lotacao_id FROM funcionarios WHERE id = ?',
    [funcionarioId],
  );
  if (!func) return null;
  const mesReferencia = String(data).slice(0, 7);
  const [fechamento] = await FechamentoPeriodoRepository.buscarAtivos(
    func.empresa_id, funcionarioId, func.lotacao_id, mesReferencia,
  );
  return fechamento || null;
}

function erroFechado(fechamento) {
  const escopo = fechamento.escopo_tipo === 'empresa'
    ? 'toda a empresa'
    : fechamento.escopo_tipo === 'lotacao'
      ? 'a lotação deste funcionário'
      : 'este funcionário';
  const err = new Error(
    `O período ${fechamento.mes_referencia} já foi fechado para ${escopo}. Reabra o fechamento antes de editar.`,
  );
  err.statusCode = 423; // Locked
  err.code = 'PERIODO_FECHADO';
  return err;
}

/** Lança (com statusCode 423) se o dia informado estiver num período fechado. */
export async function assertPeriodoAberto(funcionarioId, data) {
  const fechamento = await periodoFechado(funcionarioId, data);
  if (fechamento) throw erroFechado(fechamento);
}

/**
 * Mesma checagem, mas para um intervalo (ocorrências cobrem data_inicio..data_fim,
 * podendo atravessar mais de um mês) — testa todo mês distinto do intervalo.
 */
export async function assertPeriodoAbertoRange(funcionarioId, dataInicio, dataFim) {
  const mesesVistos = new Set();
  const cursor = new Date(`${String(dataInicio).slice(0, 10)}T00:00:00`);
  const fim = new Date(`${String(dataFim).slice(0, 10)}T00:00:00`);
  while (cursor <= fim) {
    const mes = cursor.toISOString().slice(0, 7);
    if (!mesesVistos.has(mes)) {
      mesesVistos.add(mes);
      await assertPeriodoAberto(funcionarioId, cursor.toISOString().slice(0, 10));
    }
    cursor.setMonth(cursor.getMonth() + 1, 1);
  }
}

export async function listarFechamentos(empresaId, mesReferencia) {
  return FechamentoPeriodoRepository.listar(empresaId, mesReferencia);
}

export async function fecharPeriodo({ empresaId, escopoTipo, escopoId, mesReferencia, usuarioId }) {
  if (escopoTipo !== 'empresa') {
    const tabela = escopoTipo === 'lotacao' ? 'lotacoes' : 'funcionarios';
    const [row] = await query(`SELECT id FROM ${tabela} WHERE id = ? AND empresa_id = ?`, [escopoId, empresaId]);
    if (!row) {
      const err = new Error(escopoTipo === 'lotacao' ? 'Lotação não encontrada.' : 'Funcionário não encontrado.');
      err.statusCode = 404;
      throw err;
    }
  }
  return FechamentoPeriodoRepository.criar({
    empresaId, escopoTipo, escopoId: escopoTipo === 'empresa' ? null : escopoId, mesReferencia, fechadoPor: usuarioId,
  });
}

export async function reabrirPeriodo(id, empresaId) {
  const ok = await FechamentoPeriodoRepository.excluir(id, empresaId);
  if (!ok) {
    const err = new Error('Fechamento não encontrado.');
    err.statusCode = 404;
    throw err;
  }
}

/**
 * Funcionários ativos dentro do escopo pedido — usado tanto pro resumo de
 * pendências quanto futuramente por quem for fechar "todos" de uma lotação.
 */
async function funcionariosDoEscopo(empresaId, escopoTipo, escopoId) {
  const condicoes = ['empresa_id = ?', 'ativo = 1', 'suporte_sirrus = 0'];
  const params = [empresaId];
  if (escopoTipo === 'lotacao') { condicoes.push('lotacao_id = ?'); params.push(escopoId); }
  else if (escopoTipo === 'funcionario') { condicoes.push('id = ?'); params.push(escopoId); }
  return query(
    `SELECT id, filial_id FROM funcionarios WHERE ${condicoes.join(' AND ')}`,
    params,
  );
}

const CONCURRENCY = 5;
async function emLotes(itens, fn) {
  const resultados = [];
  for (let i = 0; i < itens.length; i += CONCURRENCY) {
    const lote = itens.slice(i, i + CONCURRENCY);
    resultados.push(...await Promise.all(lote.map(fn)));
  }
  return resultados;
}

/**
 * Resumo de pendências do período pros passos 1–4 do assistente de
 * fechamento. Aproxima por filial (batidas/ocorrências do mobile são por
 * filial, não por lotação/funcionário) — num escopo mais estreito que a
 * empresa inteira, filtra o resultado de cada filial pelos funcionários do
 * escopo depois de buscar.
 */
export async function resumoPendencias({ empresaId, escopoTipo, escopoId, mesReferencia }) {
  const { dataInicio, dataFim, ano, mes } = partesMes(mesReferencia);
  const funcionarios = await funcionariosDoEscopo(empresaId, escopoTipo, escopoId);
  const funcionarioIds = new Set(funcionarios.map((f) => f.id));
  const filialIds = [...new Set(funcionarios.map((f) => f.filial_id).filter(Boolean))];

  let batidasPendentes = 0;
  let ocorrenciasPendentes = 0;
  for (const filialId of filialIds) {
    try {
      const pendentes = await listarPendentesAprovacao(filialId, dataInicio, dataFim);
      batidasPendentes += pendentes.filter((p) => funcionarioIds.has(Number(p.funcionario_id))).length;
    } catch { /* filial sem sync com o mobile — sem pendência a contar */ }
    try {
      const ocorrencias = await listarOcorrenciasPendentes(filialId);
      ocorrenciasPendentes += ocorrencias.filter((o) => funcionarioIds.has(Number(o.funcionario_id))).length;
    } catch { /* idem */ }
  }

  // Marcações pendentes de vínculo não têm filtro por lotação/funcionário
  // hoje — reporta sempre o total da empresa (mesmo num escopo mais estreito).
  const { total: marcacoesPendentesVinculo } = await RelogioMarcacaoRepository.listarPendentes(empresaId, { limit: 1, offset: 0 });

  const espelhos = await emLotes(funcionarios, (f) => EspelhoPontoService.buildEspelho(f.id, empresaId, ano, mes));
  const diasInconsistentes = espelhos.reduce((soma, e) => soma + (e?.resumo?.dias_incompletos ?? 0), 0);

  return {
    batidas_pendentes: batidasPendentes,
    ocorrencias_pendentes: ocorrenciasPendentes,
    marcacoes_pendentes_vinculo: marcacoesPendentesVinculo,
    dias_inconsistentes: diasInconsistentes,
    funcionarios_considerados: funcionarios.length,
  };
}
