import { query } from '../config/database.js';
import { EspelhoPontoService } from './espelhoPontoService.js';

/** Meses (ano, mês) cobertos pelo período — mesma lógica de mte/dados.js. */
function mesesDoPeriodo(inicio, fim) {
  const meses = [];
  let [y, m] = inicio.slice(0, 7).split('-').map(Number);
  const [yf, mf] = fim.slice(0, 7).split('-').map(Number);
  while (y < yf || (y === yf && m <= mf)) {
    meses.push([y, m]);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return meses;
}

/**
 * Relatório de horas extras (50%/100%) por período, escopado por empresa
 * inteira, uma lotação ou um único funcionário.
 *
 * Reusa o mesmo cálculo diário do Espelho de Ponto (buildEspelho) em vez do
 * banco_horas: o banco só grava saldo no fechamento mensal (um lançamento
 * por mês, já líquido de débito) e só existe pra quem tem usa_banco_horas=1
 * — não serve pra um período arbitrário nem pro detalhamento por data que
 * o modo "individual" pede. buildEspelho é mensal, então períodos que
 * cruzam mês são montados juntando os dias de cada mês coberto (mesma
 * técnica de mte/dados.js::carregarContexto).
 */
export async function gerarRelatorioHorasExtras({ empresaId, filialId, lotacaoId, funcionarioId, inicio, fim }) {
  const params = [empresaId];
  let filtro = '';
  if (filialId) { filtro += ' AND f.filial_id = ?'; params.push(filialId); }
  if (lotacaoId) { filtro += ' AND f.lotacao_id = ?'; params.push(lotacaoId); }
  if (funcionarioId) { filtro += ' AND f.id = ?'; params.push(funcionarioId); }
  params.push(inicio, fim);

  const funcs = await query(
    `SELECT f.id, f.nome, f.matricula, f.filial_id, fi.nome AS filial_nome,
            f.lotacao_id, lo.nome AS lotacao_nome
       FROM funcionarios f
       LEFT JOIN filiais fi ON fi.id = f.filial_id
       LEFT JOIN lotacoes lo ON lo.id = f.lotacao_id
      WHERE f.empresa_id = ? AND f.controla_ponto = 1${filtro}
        AND (f.ativo = 1 OR EXISTS (
              SELECT 1 FROM marcacoes m
               WHERE m.funcionario_id = f.id
                 AND COALESCE(m.dia_referencia, DATE(m.data_hora)) BETWEEN ? AND ?))
      ORDER BY f.nome`,
    params,
  );

  const meses = mesesDoPeriodo(inicio, fim);
  const colaboradores = [];
  let totalGeral50 = 0;
  let totalGeral100 = 0;

  for (const f of funcs) {
    let total50 = 0;
    let total100 = 0;
    const dias = [];
    for (const [ano, mes] of meses) {
      const esp = await EspelhoPontoService.buildEspelho(f.id, empresaId, ano, mes);
      for (const d of esp.dias) {
        if (d.data < inicio || d.data > fim) continue;
        const e50 = d.extras_50pct_minutos || 0;
        const e100 = d.extras_100pct_minutos || 0;
        total50 += e50;
        total100 += e100;
        if (e50 > 0 || e100 > 0) {
          dias.push({ data: d.data, extras_50pct_minutos: e50, extras_100pct_minutos: e100 });
        }
      }
    }
    totalGeral50 += total50;
    totalGeral100 += total100;
    colaboradores.push({
      funcionario_id: f.id,
      nome: f.nome,
      matricula: f.matricula,
      filial_nome: f.filial_nome,
      lotacao_nome: f.lotacao_nome,
      total_extras_50pct_minutos: total50,
      total_extras_100pct_minutos: total100,
      total_extras_minutos: total50 + total100,
      dias,
    });
  }

  return {
    periodo: { inicio, fim },
    colaboradores,
    total_geral: {
      extras_50pct_minutos: totalGeral50,
      extras_100pct_minutos: totalGeral100,
      extras_minutos: totalGeral50 + totalGeral100,
    },
  };
}
