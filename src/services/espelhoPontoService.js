import { MarcacaoRepository } from '../repositories/marcacaoRepository.js';
import { FeriadoRepository } from '../repositories/feriadoRepository.js';
import { FuncionarioRepository } from '../repositories/funcionarioRepository.js';
import { EmpresaRepository } from '../repositories/empresaRepository.js';
import { OcorrenciaRepository } from '../repositories/ocorrenciaRepository.js';
import { buscarPorPeriodo, buscarPrimeiraDataEscala } from './escalaService.js';
import { toIsoDataHoraUtc } from '../utils/dataHoraIso.js';
import { query } from '../config/database.js';

const TIPO_LABEL = {
  manual: 'Manual',
  geo: 'GEO',
  rep: 'REP',
  online: 'WEB',
};

/**
 * Deduplica marcações que têm o mesmo minuto (HH:MM) NO HORÁRIO LOCAL da
 * empresa/funcionário. Mantém apenas a primeira batida de cada minuto.
 *
 * `new Date(m.data_hora).getHours()/getMinutes()` (versão anterior) usava o
 * fuso do SERVIDOR (ex.: America/Fortaleza, UTC-3) e comparava o valor cru
 * de `data_hora` direto — nem reflete o fuso real da empresa (pode ser
 * qualquer UTC-X configurado) nem sabe que 'rep' grava hora local pura
 * enquanto manual/online/geo grava UTC de verdade (ver ajustarBatidaParaFronteira).
 * Duas batidas de tipos diferentes podiam cair no mesmo HH:MM só por
 * coincidência dessas duas contas erradas somadas — uma sendo descartada
 * como "duplicata" sem ser, fazendo a contagem de batidas do dia ficar ímpar
 * e o dia virar "Inconsistente" mesmo com todas as batidas reais presentes.
 *
 * @param {Array} items  Marcações (cada uma com `data_hora` e `tipo`), ordenadas cronologicamente.
 * @param {number} tzOffsetMs  Fuso da empresa/funcionário, em ms (ver parseTzOffsetMs).
 * @returns {Array}      Marcações deduplicadas por HH:MM local.
 */
function deduplicateByHHMM(items, tzOffsetMs) {
  const seenTimes = new Set();
  return items.filter(m => {
    const localMs = ajustarBatidaParaFronteira(m, tzOffsetMs) + tzOffsetMs;
    const d = new Date(localMs);
    const key = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
    if (seenTimes.has(key)) return false;
    seenTimes.add(key);
    return true;
  });
}

/**
 * Distribui marcações em 8 slots posicionais respeitando slot_override.
 * Retorna array esparso de tamanho 8 (null onde não há batida).
 * Mesma lógica do buildSlots do frontend — mantém consistência entre tela e relatório.
 *
 * @param {Array} items  Marcações já formatadas para saída (com campo slot_override).
 * @returns {Array}      Array de tamanho 8 com nulls nos slots vazios.
 */
function applySlotOverride(items) {
  const hasOverride = items.some(m => m.slot_override !== null && m.slot_override !== undefined);
  if (!hasOverride) return items; // sem override: retorna ordem cronológica original

  const slots = new Array(8).fill(null);
  const overridden = items
    .filter(m => m.slot_override !== null && m.slot_override !== undefined)
    .sort((a, b) => a.slot_override - b.slot_override);
  const normal = items
    .filter(m => m.slot_override === null || m.slot_override === undefined);
  // normal já vem em ordem cronológica (raw foi ordenado por data_hora ASC)

  for (const m of overridden) {
    const pos = m.slot_override;
    if (pos < 8 && slots[pos] === null) slots[pos] = m;
  }

  let ni = 0;
  for (let i = 0; i < 8 && ni < normal.length; i++) {
    if (slots[i] === null) slots[i] = normal[ni++];
  }

  return slots.filter(m => m !== null);
}

function fmtTime(val) {
  if (!val) return null;
  return String(val).slice(0, 5); // "HH:MM:SS" → "HH:MM"
}

function buildTurnoHorario(func) {
  const e = fmtTime(func.turno_entrada);
  const si = fmtTime(func.turno_saida_intervalo);
  const ri = fmtTime(func.turno_retorno_intervalo);
  const s = fmtTime(func.turno_saida);
  if (!e && !s) return null;
  if (si && ri) return `${e}-${si}/${ri}-${s}`;
  return `${e}-${s}`;
}


function pad2(n) {
  return String(n).padStart(2, '0');
}

function cargaHorariaParaMinutos(val) {
  if (val == null || val === '') return null;
  if (typeof val === 'string') {
    const parts = val.split(':');
    const h = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    if (Number.isFinite(h) && Number.isFinite(m)) return h * 60 + m;
  }
  return null;
}

function parseBatidaTimesJson(json) {
  if (!json) return null;
  try {
    const arr = JSON.parse(json);
    return Array.isArray(arr) ? arr : null;
  } catch {
    return null;
  }
}

/**
 * Horários previstos do dia (pra alinhar as colunas do grid/ficha) — mesma
 * limitação encontrada no cálculo de carga diária (ver cadastros.js): o
 * modelo legado de 4 campos (entrada/saida_intervalo/retorno_intervalo/
 * saida) só representa 1 intervalo, então um turno com 3-4 períodos virava
 * só 4 horários previstos, enquanto as batidas reais eram 6-8. Isso fazia o
 * algoritmo de casamento (buildSlots, no frontend) sobrar 2 batidas reais do
 * MEIO da jornada sem previsto correspondente, jogando-as pras colunas
 * seguintes (E3/S3) fora de ordem cronológica — a "ficha com a ordem
 * errada" que o cliente via.
 *
 * `batida_times_json` do turno tem a jornada completa (todos os períodos) —
 * usa ele no lugar dos 4 campos legados sempre que o dia em questão está no
 * horário PADRÃO do turno (sem customização por dia da semana); um dia
 * genuinamente customizado (ex.: sábado mais curto) só tem mesmo os 4 campos
 * legados pra oferecer, então cai nesse caso normalmente.
 */
function horariosPrevistosDoDia({ entrada, saida_intervalo, retorno_intervalo, saida }, turnoRow) {
  const hhmm = (v) => (v ? String(v).slice(0, 5) : null);
  const diaAtual = { entrada: hhmm(entrada), saida_intervalo: hhmm(saida_intervalo), retorno_intervalo: hhmm(retorno_intervalo), saida: hhmm(saida) };
  const turnoDefault = {
    entrada: hhmm(turnoRow?.turno_entrada_padrao),
    saida_intervalo: hhmm(turnoRow?.turno_saida_intervalo_padrao),
    retorno_intervalo: hhmm(turnoRow?.turno_retorno_intervalo_padrao),
    saida: hhmm(turnoRow?.turno_saida_padrao),
  };
  const ehHorarioPadrao = diaAtual.entrada === turnoDefault.entrada
    && diaAtual.saida_intervalo === turnoDefault.saida_intervalo
    && diaAtual.retorno_intervalo === turnoDefault.retorno_intervalo
    && diaAtual.saida === turnoDefault.saida;

  const turnoTimes = parseBatidaTimesJson(turnoRow?.batida_times_json);
  if (ehHorarioPadrao && Array.isArray(turnoTimes) && turnoTimes.length > 4) {
    return turnoTimes.map((h) => String(h).slice(0, 5));
  }
  return [entrada, saida_intervalo, retorno_intervalo, saida].filter(Boolean).map((h) => String(h).slice(0, 5));
}

function eachCalendarDay(year, month) {
  const last = new Date(year, month, 0).getDate();
  const days = [];
  for (let d = 1; d <= last; d += 1) {
    days.push(`${year}-${pad2(month)}-${pad2(d)}`);
  }
  return days;
}

function minutosTrabalhadosPar(punches, dataStr, tzOffsetMs, calcularParesSemData = false) {
  if (!punches.length) return { minutos: 0, incompleto: false };

  if (calcularParesSemData) {
    // Para turnos noturnos: usa o horário do relógio de cada batida (não a data real),
    // pois dia_referencia pode juntar num mesmo dia de relatório batidas cuja data_hora
    // real cai em dias diferentes — subtrair os timestamps absolutos geraria durações
    // de dezenas de horas entre batidas que no relógio estão a poucos minutos.
    const times = virtualPunchTimestamps(punches, dataStr, tzOffsetMs);
    let minutos = 0;
    for (let i = 0; i + 1 < times.length; i += 2) {
      minutos += Math.round((times[i + 1] - times[i]) / 60000);
    }
    return { minutos, incompleto: punches.length % 2 === 1 };
  }

  // Ordena pelo horário ajustado por tipo (ver timestampsAjustadosOrdenados) —
  // necessário em dias com mistura de tipos (ex.: 3 batidas rep + 1 lançamento
  // manual/justificativa cobrindo a 4ª), senão a ordem crua pode inverter dois
  // eventos e formar pares errados.
  const times = timestampsAjustadosOrdenados(punches, tzOffsetMs);
  let minutos = 0;
  for (let i = 0; i + 1 < times.length; i += 2) {
    minutos += Math.round((times[i + 1] - times[i]) / 60000);
  }
  return { minutos, incompleto: times.length % 2 === 1 };
}

function diaSemanaPt(dataStr) {
  const [y, m, d] = dataStr.split('-').map(Number);
  return new Date(y, m - 1, d).getDay();
}

function calcMinutosEscala(e) {
  function diff(entrada, saida) {
    if (!entrada || !saida) return 0;
    const [eh, em] = String(entrada).slice(0, 5).split(':').map(Number);
    const [sh, sm] = String(saida).slice(0, 5).split(':').map(Number);
    let d = (sh * 60 + sm) - (eh * 60 + em);
    if (d < 0) d += 24 * 60; // turno que passa da meia-noite
    return d;
  }
  return (
    diff(e.entrada1, e.saida1) +
    diff(e.entrada2, e.saida2) +
    diff(e.entrada3, e.saida3) +
    diff(e.entrada4, e.saida4)
  );
}

function toIsoDate(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * Formata uma coluna DATE do banco (ex.: funcionarios.data_admissao) como
 * "YYYY-MM-DD". O mysql2 devolve coluna DATE como objeto Date ancorado em
 * UTC 00:00 — usa os getters UTC (não os locais, que aplicam o fuso do
 * servidor e podem voltar um dia) pra recuperar a data calendário real.
 */
function formatarDataAdmissao(val) {
  if (!val) return null;
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return null;
    return `${val.getUTCFullYear()}-${pad2(val.getUTCMonth() + 1)}-${pad2(val.getUTCDate())}`;
  }
  return String(val).slice(0, 10);
}

const DIAS_PT = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

function normalizarBatidasEsperadas(val) {
  const n = parseInt(val, 10);
  if (!Number.isFinite(n) || n < 2 || n > 24 || n % 2 !== 0) return 8;
  return n;
}

function batidasEsperadasDoDia(th) {
  if (!th || !th.trabalha) return null;
  // Count non-null time slots: each filled slot is one expected punch
  let count = 0;
  if (th.entrada)           count++;
  if (th.saida_intervalo)   count++;
  if (th.retorno_intervalo) count++;
  if (th.saida)             count++;
  return count >= 2 ? count : 2;
}

// ── Adicional Noturno ─────────────────────────────────────────────────────────
const DAY_MS = 24 * 60 * 60000;
const NOTURNO_FIM_MIN = 5 * 60; // 05:00 — fixed by CLT

function localMidnightUtcMs(dataStr, tzOffsetMs) {
  const [y, m, d] = dataStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d) - tzOffsetMs;
}

/**
 * Batidas tipo='rep' guardam data_hora já em horário LOCAL do relógio de ponto
 * (migration 035_rep_data_hora_local.sql) — nunca passam por conversão de fuso,
 * ao contrário de manual/online/geo, que são UTC de verdade. As contas de
 * adicional noturno abaixo (fronteiras 22:00/05:00 e meia-noite) presumem que
 * todo data_hora é UTC de verdade e somam tzOffsetMs por cima; para tipo='rep'
 * isso aplica o fuso uma segunda vez, deslocando o horário e "vazando" pra
 * dentro da janela noturna mesmo num turno totalmente diurno (ex.: fuso
 * -04:00 desloca uma batida real das 08:09 pra 04:09, dentro de [00:00,05:00)).
 * Pré-compensa subtraindo o mesmo tzOffsetMs só para rep, cancelando a soma
 * que as funções abaixo já fazem — resultado: rep fica com o horário literal
 * gravado, sem deslocamento nenhum; os demais tipos continuam convertidos
 * normalmente.
 */
function ajustarBatidaParaFronteira(p, tzOffsetMs) {
  const utcMs = new Date(p.data_hora).getTime();
  return p.tipo === 'rep' ? utcMs - tzOffsetMs : utcMs;
}

/**
 * Timestamps ajustados por tipo (ver ajustarBatidaParaFronteira acima), já
 * ORDENADOS pelo valor ajustado — nunca pelo data_hora cru. Ordenar antes de
 * ajustar mistura as duas convenções de armazenamento (rep é hora local pura;
 * manual/online/geo é UTC de verdade) e pode inverter a ordem real de duas
 * batidas do mesmo dia: ex. uma rep às 18:01 local, gravada sem fuso, tem
 * valor cru numericamente MAIOR que uma manual às 14:04 local (gravada em UTC
 * verdadeiro, bem menor em valor cru) — comparar os crus as coloca na ordem
 * errada, formando pares trocados (duração absurda, ou um dia inteiro
 * calculado como falta mesmo com a Jornada Realizada mostrando batidas
 * completas e corretas).
 */
function timestampsAjustadosOrdenados(punches, tzOffsetMs) {
  return punches
    .map((p) => ajustarBatidaParaFronteira(p, tzOffsetMs))
    .sort((a, b) => a - b);
}

/**
 * Converte as batidas de um dia em timestamps "virtuais": preserva o horário do
 * relógio de cada uma e avança 24h sempre que a sequência retrocede no horário,
 * em vez de usar a data_hora real. dia_referencia pode reatribuir uma batida a um
 * dia de relatório diferente da sua data real (turno que cruza a meia-noite), e
 * nesse caso a diferença entre timestamps absolutos não reflete a duração real
 * do turno.
 *
 * Usa ajustarBatidaParaFronteira (tipo-aware) antes de somar tzOffsetMs — não o
 * data_hora cru direto. rep grava hora local pura; manual/online/geo é UTC de
 * verdade. Somar tzOffsetMs direto no cru day certo só por coincidência quando
 * todas as batidas do dia são do mesmo tipo (o deslocamento erra igual pra
 * todas e cancela na subtração); um dia com rep + manual misturados (comum:
 * REP bateu 3, faltou 1 e foi completado manualmente) dá horário virtual
 * errado pra cada tipo por um deslocamento diferente, resultando num total
 * de horas completamente absurdo mesmo em turno comercial normal, sem
 * atravessar meia-noite nenhuma.
 */
function virtualPunchTimestamps(punches, dataStr, tzOffsetMs) {
  const baseUtcMs = localMidnightUtcMs(dataStr, tzOffsetMs);
  let prevTod = null;
  let dayOffset = 0;
  return punches.map((p) => {
    const utcMs = ajustarBatidaParaFronteira(p, tzOffsetMs);
    const tod = (((utcMs + tzOffsetMs) % DAY_MS) + DAY_MS) % DAY_MS;
    if (prevTod !== null && tod < prevTod) dayOffset += 1;
    prevTod = tod;
    return baseUtcMs + dayOffset * DAY_MS + tod;
  });
}

/**
 * Converte string de offset ("-03:00", "UTC-05:00", "+00:00") para milissegundos.
 * Padrão: -03:00 (Brazil SE).
 */
export function parseTzOffsetMs(str) {
  const s = String(str || '-03:00').replace(/^UTC/, '');
  const m = s.match(/^([+-])(\d{2}):(\d{2})$/);
  if (!m) return -180 * 60000;
  return (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10)) * 60000;
}

/**
 * Converte fuso_horario do município para offset SQL ("-05:00"). Aceita tanto
 * "UTC-05:00" (os 2 municípios cadastrados manualmente pela tela) quanto
 * "-05:00" sem prefixo (os 5.563 municípios da importação IBGE — a grande
 * maioria) — o "UTC" antes do sinal é opcional, não obrigatório. Sem essa
 * tolerância, todo município importado do IBGE (ou seja, quase todos) caía
 * silenciosamente no padrão abaixo em vez do fuso real.
 * Padrão: "-03:00".
 */
export function fusoHorarioToTzOffset(fusoHorario) {
  const m = String(fusoHorario || '').match(/(?:UTC)?([+-]\d{2}:\d{2})/);
  return m ? m[1] : (process.env.APP_TZ_OFFSET || '-03:00');
}

const TURNO_OCORRENCIA_PERIODO = {
  '1_periodo': 1,
  '2_periodo': 2,
  '3_periodo': 3,
  '4_periodo': 4,
};

/**
 * Minutos previstos de um período específico (1º = entrada→saída do
 * intervalo, 2º = retorno do intervalo→saída) a partir da Tabela de
 * Horários do turno. 3º/4º período não têm janela configurada em lugar
 * nenhum do sistema (turno_horarios só tem essas 4 colunas de horário) —
 * retorna null nesse caso, e quem chama trata como "sem previsto".
 */
function periodoPrevistoMinutos(turnoHorariosMap, dow, periodoNum) {
  const th = turnoHorariosMap.get(dow);
  if (!th) return null;
  const horaMin = (v) => {
    if (!v) return null;
    const [h, m] = String(v).slice(0, 5).split(':').map(Number);
    return h * 60 + m;
  };
  if (periodoNum === 1) {
    const a = horaMin(th.entrada), b = horaMin(th.saida_intervalo);
    return a != null && b != null ? Math.max(0, b - a) : null;
  }
  if (periodoNum === 2) {
    const a = horaMin(th.retorno_intervalo), b = horaMin(th.saida);
    return a != null && b != null ? Math.max(0, b - a) : null;
  }
  return null;
}

function parseHoraMin(val) {
  if (!val) return 22 * 60;
  const [h, mi] = String(val).slice(0, 5).split(':').map(Number);
  return (h || 0) * 60 + (mi || 0);
}

function minutosNocturnosIntervalo(startUtcMs, endUtcMs, noturnoInicioMin, tzOffsetMs) {
  const startLocal = startUtcMs + tzOffsetMs;
  const endLocal   = endUtcMs   + tzOffsetMs;
  const inicioMs   = noturnoInicioMin * 60000;
  const fimMs      = NOTURNO_FIM_MIN  * 60000;
  let total = 0;
  const startDay = Math.floor(startLocal / DAY_MS) * DAY_MS;
  const endDay   = Math.floor((endLocal - 1) / DAY_MS) * DAY_MS;
  for (let day = startDay; day <= endDay; day += DAY_MS) {
    // Late-night segment: [day+22:00, day+24:00)
    const i1s = Math.max(startLocal, day + inicioMs);
    const i1e = Math.min(endLocal,   day + DAY_MS);
    if (i1e > i1s) total += i1e - i1s;
    // Early-morning segment: [day+00:00, day+05:00)
    const i2s = Math.max(startLocal, day);
    const i2e = Math.min(endLocal,   day + fimMs);
    if (i2e > i2s) total += i2e - i2s;
  }
  return Math.round(total / 60000);
}

function minutosNocturnosPar(punches, noturnoInicioMin, tzOffsetMs, dataStr, calcularParesSemData = false) {
  if (!punches.length) return 0;

  if (calcularParesSemData) {
    // Para turnos noturnos: usa o horário do relógio de cada batida (ver virtualPunchTimestamps)
    const times = virtualPunchTimestamps(punches, dataStr, tzOffsetMs);
    let total = 0;
    for (let i = 0; i + 1 < times.length; i += 2) {
      total += minutosNocturnosIntervalo(times[i], times[i + 1], noturnoInicioMin, tzOffsetMs);
    }
    return total;
  }

  // Ordena pelo horário ajustado por tipo (ver timestampsAjustadosOrdenados)
  // antes de formar os pares da janela noturna.
  const times = timestampsAjustadosOrdenados(punches, tzOffsetMs);
  let total = 0;
  for (let i = 0; i + 1 < times.length; i += 2) {
    total += minutosNocturnosIntervalo(times[i], times[i + 1], noturnoInicioMin, tzOffsetMs);
  }
  return total;
}

/** Returns the UTC ms timestamp for midnight local at the END of shiftDateStr (= start of next local day). */
function endOfShiftDayMs(shiftDateStr, tzOffsetMs) {
  const [y, m, d] = shiftDateStr.split('-').map(Number);
  // UTC-safe: next day 00:00 UTC + abs(tz offset) = next day 00:00 local
  return Date.UTC(y, m - 1, d + 1) - tzOffsetMs;
}

/** Minutes worked strictly after local midnight of shiftDateStr. */
function minutosAposMeiaNoite(punches, shiftDateStr, tzOffsetMs, calcularParesSemData = false) {
  const midnightMs = endOfShiftDayMs(shiftDateStr, tzOffsetMs);

  if (calcularParesSemData) {
    // Para turnos noturnos: usa o horário do relógio de cada batida (ver virtualPunchTimestamps)
    const times = virtualPunchTimestamps(punches, shiftDateStr, tzOffsetMs);
    let total = 0;
    for (let i = 0; i + 1 < times.length; i += 2) {
      const end = times[i + 1];
      if (end > midnightMs) total += end - Math.max(times[i], midnightMs);
    }
    return Math.round(total / 60000);
  }

  // Ordena pelo horário ajustado por tipo (ver timestampsAjustadosOrdenados)
  // antes de comparar com a meia-noite.
  const times = timestampsAjustadosOrdenados(punches, tzOffsetMs);
  let total = 0;
  for (let i = 0; i + 1 < times.length; i += 2) {
    const inicio = times[i];
    const fim = times[i + 1];
    if (fim > midnightMs) total += fim - Math.max(inicio, midnightMs);
  }
  return Math.round(total / 60000);
}

function nextDateStr(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`;
}

function diaPrevistoDeTrabalho(usaEscala, escalaEntry, hasTurnoHorarios, turnoHorariosMap, dow) {
  if (usaEscala && escalaEntry) return escalaEntry.tipo !== 'folga';
  if (hasTurnoHorarios) return turnoHorariosMap.get(dow)?.trabalha === 1;
  return dow !== 0; // CLT fallback
}

function feriadoAfetaFuncionario(feriado, funcionario) {
  if (!feriado) return false;
  if (feriado.tipo === 'nacional' || feriado.tipo === 'empresa') return true;
  if (feriado.tipo === 'estadual') {
    if (!funcionario.municipio_id) return false; // sem cidade cadastrada, estado desconhecido
    return funcionario.municipio_estado === feriado.uf;
  }
  if (feriado.tipo === 'municipal') {
    if (!funcionario.municipio_id) return false; // sem cidade cadastrada, município desconhecido
    return String(funcionario.municipio_ibge) === String(feriado.municipio_ibge);
  }
  return false;
}

function resolverIgual(tipo, lotacao) {
  if (tipo === 'igual_domingo') return lotacao.domingo_tipo;
  if (tipo === 'igual_feriado') return lotacao.feriado_tipo;
  return tipo;
}

/**
 * Minutos de excedente elegíveis a bônus, conforme o tipo configurado —
 * SEMPRE em minutos crus (a taxa de 1,5x/2x é aplicada depois, na folha,
 * igual ao resto do sistema já faz pra hora extra de dia normal). '50pct'
 * antes vinha dividido por 2 aqui — ficava consistente só quando (por engano)
 * caía direto no bucket de 100%, mas é a mesma unidade "minutos crus" que
 * extras_50pct_minutos usa em todo o resto do arquivo.
 */
function aplicarTipo(tipo, minutos_trabalhados, minutos_previstos) {
  switch (tipo) {
    case 'nao_calcular': return 0;
    case '50pct':        return Math.max(0, minutos_trabalhados - (minutos_previstos || 0));
    case '100pct_extra': return Math.max(0, minutos_trabalhados - (minutos_previstos || 0));
    case '100pct_total': return minutos_trabalhados;
    default:             return 0;
  }
}

/**
 * Resolve o tipo de tratamento (feriado > domingo > dia não previsto) e os
 * minutos de bônus daquele dia. Devolve o `tipo` junto pra quem chama decidir
 * em qual bucket (50% ou 100%) o valor entra — antes isso sempre ia pro
 * bucket de 100%, mesmo quando o tipo configurado era '50pct'.
 */
function calcExtrasDiaEspecial({ feriado, dow, lotacao, marcacoes, minutos_trabalhados, minutos_previstos, diaPrevisto }) {
  if (!lotacao || marcacoes.length === 0) return { tipo: 'nao_calcular', minutos: 0 };

  let tipo;
  if (feriado) {
    tipo = lotacao.feriado_tipo;
  } else if (dow === 0) {
    tipo = diaPrevisto
      ? lotacao.domingo_tipo
      : resolverIgual(lotacao.domingo_nao_previsto_tipo, lotacao);
  } else if (!diaPrevisto) {
    tipo = resolverIgual(lotacao.dia_nao_previsto_tipo, lotacao);
  } else {
    return { tipo: 'nao_calcular', minutos: 0 };
  }

  return { tipo, minutos: aplicarTipo(tipo, minutos_trabalhados, minutos_previstos) };
}

export const EspelhoPontoService = {
  async buildEspelho(funcionarioId, empresaId, year, month) {
    const dataInicio = `${year}-${pad2(month)}-01`;
    const dataFim = `${year}-${pad2(month)}-${pad2(new Date(year, month, 0).getDate())}`;

    // Carrega funcionário e empresa em paralelo para resolver o fuso:
    // 1º município do funcionário, 2º município da empresa, 3º APP_TZ_OFFSET
    const [funcionario, empresa] = await Promise.all([
      FuncionarioRepository.findById(funcionarioId),
      EmpresaRepository.findById(empresaId),
    ]);
    const tzOffset = fusoHorarioToTzOffset(
      funcionario?.fuso_horario ?? empresa?.municipio_fuso_horario
    );
    const tzOffsetMs = parseTzOffsetMs(tzOffset);

    const mesReferencia = `${year}-${pad2(month)}`;

    const [rows, feriadosRows, turnoRow, ocorrencias, diasBloqRows, bancoHorasAnteriorRows, bancoHorasManualMesRows] = await Promise.all([
      MarcacaoRepository.findByFuncionarioMonth(funcionarioId, year, month, tzOffset, funcionario?.turno_entrada, funcionario?.turno_saida),
      FeriadoRepository.listByEmpresaMonth(empresaId, year, month),
      FuncionarioRepository.findTurnoJornada(funcionarioId, dataFim),
      OcorrenciaRepository.findByFuncionarioMonth(funcionarioId, year, month),
      query(
        `SELECT DATE_FORMAT(data, '%Y-%m-%d') AS data
           FROM marcacoes_dia_bloqueado
          WHERE funcionario_id = ? AND data BETWEEN ? AND ?`,
        [funcionarioId, dataInicio, dataFim],
      ),
      query(
        `SELECT COALESCE(SUM(CASE WHEN tipo = 'credito' THEN minutos ELSE -minutos END), 0) AS saldo
           FROM banco_horas
          WHERE funcionario_id = ? AND mes_referencia < ?`,
        [funcionarioId, mesReferencia],
      ),
      // Lançamentos manuais feitos PARA este mesmo mês (ex.: ajuste retroativo
      // lançado pelo RH) — não entram no saldo_anterior (mes_referencia não é
      // < este mês) nem no cálculo automático de extras/débito (que vem só da
      // ficha), então sem isso o lançamento existia na tabela mas sumia da
      // ficha até o mês seguinte. Só 'manual': o fechamento automático
      // ('fechamento_mensal') já É o espelho do extras/débito abaixo — somar
      // os dois contaria a mesma coisa em dobro depois que o mês é fechado.
      query(
        `SELECT tipo_hora, COALESCE(SUM(CASE WHEN tipo = 'credito' THEN minutos ELSE -minutos END), 0) AS saldo
           FROM banco_horas
          WHERE funcionario_id = ? AND mes_referencia = ? AND origem = 'manual'
          GROUP BY tipo_hora`,
        [funcionarioId, mesReferencia],
      ),
    ]);

    // Saldo transportado de meses anteriores: consolidado num único número,
    // já somando as carteiras 50%/100% — só as horas GERADAS no mês (extras/
    // débito deste mês) continuam detalhadas por percentual (padrão Ponto
    // Velox). Ver uso em banco_horas_saldo_anterior_minutos/_atual_minutos.
    const bancoHorasSaldoAnterior = Number(bancoHorasAnteriorRows[0]?.saldo ?? 0);
    const bancoHorasAjusteManual50pct = Number(
      bancoHorasManualMesRows.find((r) => r.tipo_hora === '50pct')?.saldo ?? 0,
    );
    const bancoHorasAjusteManual100pct = Number(
      bancoHorasManualMesRows.find((r) => r.tipo_hora === '100pct')?.saldo ?? 0,
    );

    const bloqueadoSet = new Set(diasBloqRows.map((d) => d.data));

    // Load per-day turno hours and lotação rules in parallel
    const turnoHorariosMap = new Map();
    const [thRows, lotRows] = await Promise.all([
      turnoRow?.turno_id
        ? query(
            `SELECT dia_semana, trabalha, carga_minutos,
                    entrada, saida_intervalo, retorno_intervalo, saida
               FROM turno_horarios WHERE turno_id = ?`,
            [turnoRow.turno_id],
          )
        : Promise.resolve([]),
      funcionario?.lotacao_id
        ? query('SELECT feriado_tipo, domingo_tipo, domingo_nao_previsto_tipo, dia_nao_previsto_tipo, hora_inicio_adicional_noturno, dividir_extras_50_100, calcula_pares_sequenciais_noturno, nao_calcular_extras_debito, converter_falta_folha_ponto, nao_calcular_adicional_noturno, dobrar_100pct_trabalhado FROM lotacoes WHERE id = ?', [funcionario.lotacao_id])
        : Promise.resolve([]),
    ]);
    for (const r of thRows) turnoHorariosMap.set(Number(r.dia_semana), r);
    const lotacao = lotRows[0] || null;
    const hasTurnoHorarios = turnoHorariosMap.size > 0;
    // Lotação configurada para nunca calcular hora extra nem débito/falta —
    // vale tanto pro relatório quanto pra ficha de ponto, já que os dois
    // consomem este mesmo cálculo.
    const naoCalcularExtrasDebito = Number(lotacao?.nao_calcular_extras_debito) === 1;
    // Falta integral (sem nenhuma batida): com esta flag o dia deixa de contar
    // como 'falta' (ficha, relatórios, dashboard) e fica 'presente' com débito
    // da jornada, igual meia falta já é tratada. O MTE/eSocial usa `ausencia_nao_justificada`, não o
    // status exibido, então continua registrando certo independente disso.
    const faltaViraDebito = Number(lotacao?.converter_falta_folha_ponto) === 1;
    // Falta integral NÃO debita horas por padrão: o dia é descontado em folha
    // como falta, e debitar também as horas da jornada descontava duas vezes.
    // Débito de horas por falta só com acordo da empresa — via ocorrência de
    // débito lançada no dia, ou ligando um dos parâmetros de conversão da
    // lotação (folha do ponto ou banco de horas).
    const faltaDebitaHoras = faltaViraDebito || Number(lotacao?.converter_falta_banco_horas) === 1;

    const usaEscala = Number(funcionario?.usa_escala) === 1;

    const escalaMap = new Map();
    // `usa_escala` é um flag único, sem data — virar ele pra 1 ao gerar uma
    // escala nova não deveria recalcular meses anteriores à primeira data que
    // essa escala realmente cobre (ex.: gerar 5x2 a partir de dezembro não
    // pode fazer novembro, calculado até então pela Tabela de Horários, virar
    // "sem escala"). `primeiraDataEscala` marca esse corte.
    let primeiraDataEscala = null;
    if (usaEscala) {
      const [escalaDias, primeira] = await Promise.all([
        buscarPorPeriodo(funcionarioId, dataInicio, dataFim),
        buscarPrimeiraDataEscala(funcionarioId),
      ]);
      for (const e of escalaDias) {
        escalaMap.set(String(e.data).slice(0, 10), e);
      }
      primeiraDataEscala = primeira;
    }

    // Expand ocorrência date ranges into per-day entries. Um dia pode ter mais de
    // uma ocorrência simultânea (ex.: atestado no 1º período + folga compensativa
    // no 2º), desde que sejam de turnos diferentes — o lançamento bloqueia turno
    // repetido ou 'integral' coexistindo com outro turno (ver existeConflito), então
    // aqui não precisa revalidar isso, só agrupar.
    const ocorrenciaMap = new Map();
    for (const oc of ocorrencias) {
      let t = new Date(String(oc.data_inicio).slice(0, 10) + 'T12:00:00');
      const end = new Date(String(oc.data_fim).slice(0, 10) + 'T12:00:00');
      while (t <= end) {
        const d = toIsoDate(t);
        if (!ocorrenciaMap.has(d)) ocorrenciaMap.set(d, []);
        ocorrenciaMap.get(d).push(oc);
        t = new Date(t.getTime() + 86400000);
      }
    }

    const today = toIsoDate(new Date());
    const minutosPrevistoDia = cargaHorariaParaMinutos(turnoRow?.carga);
    const turnoNome = turnoRow?.turno_nome || null;
    const toleranciaAtraso = Number(turnoRow?.tolerancia_atraso_min) || 0;
    const toleranciaExtra  = Number(turnoRow?.tolerancia_extra_min)  || 0;
    const batidasEsperadasDia =
      turnoRow?.turno_id != null ? normalizarBatidasEsperadas(turnoRow?.batidas_esperadas_dia) : null;

    const feriadosMap = new Map();
    for (const f of feriadosRows) {
      feriadosMap.set(String(f.dia).slice(0, 10), { descricao: f.descricao, tipo: f.tipo, uf: f.uf || null, municipio_ibge: f.municipio_ibge || null });
    }

    const byDay = new Map();
    for (const row of rows) {
      const dia = String(row.dia).slice(0, 10);
      if (!byDay.has(dia)) byDay.set(dia, []);
      byDay.get(dia).push(row);
    }

    let minutosMes = 0;
    let diasComMarcacao = 0;
    let diasIncompletos = 0;
    let saldoMes = 0;
    let diasPresentes = 0;
    let diasFalta = 0;
    let diasFolga = 0;
    let diasOcorrencia = 0;
    let totalExtras100pct = 0;
    let totalExtras50pct = 0;
    let totalDebitoMinutos = 0;
    let totalDebito100pctMinutos = 0;
    let totalMinutosNoturno = 0;
    // "Resumo de Ocorrências" do rodapé: soma quantas horas cada ocorrência
    // DECLAROU (previsto do dia/período quando cobre inteiro, ou a quantidade
    // de horas informada quando há batida parcial), agrupado pelo tipo do
    // lançamento — não é o efeito líquido no saldo (que pode divergir, ex.:
    // ocorrência de período só debita o que não está coberto por batida).
    // Informativa nunca soma aqui, por definição.
    let totalOcorrenciaDebitoMinutos = 0;
    let totalOcorrenciaCreditoMinutos = 0;
    const noturnoInicioMin = parseHoraMin(lotacao?.hora_inicio_adicional_noturno);

    const dias = eachCalendarDay(year, month).map((data) => {
      const doDia = byDay.get(data) || [];
      // Batida desconsiderada (relógio/app — não pode ser apagada) fica fora de
      // todo o cálculo e do tratamento; só volta separada no payload para a
      // coluna "Marcações REP" do espelho e para poder ser reconsiderada.
      // Ordena pela hora VERDADEIRA de cada batida, não pelo data_hora cru do
      // banco: 'rep' grava hora local pura e online/manual/geo gravam UTC (ver
      // ajustarBatidaParaFronteira). Na ordem crua, uma batida web às 12:16
      // local (16:16 UTC) caía depois de uma rep às 13:58 — a ordem dos pares
      // virava 07:59–13:58 / 12:16–18:42 no cálculo de pares sequenciais e na
      // Jornada Realizada (ex.: 12:25 trabalhadas, 04:25 de extra falso), até
      // alguém reorganizar as batidas à mão na manutenção.
      const raw = doDia
        .filter((r) => Number(r.desconsiderada) !== 1)
        .sort((a, b) => ajustarBatidaParaFronteira(a, tzOffsetMs) - ajustarBatidaParaFronteira(b, tzOffsetMs));
      const desconsideradas = doDia
        .filter((r) => Number(r.desconsiderada) === 1)
        .map((r) => ({
          id: r.id,
          data_hora: toIsoDataHoraUtc(r.data_hora),
          data_hora_local: r.data_hora_local ?? toIsoDataHoraUtc(r.data_hora),
          tipo: r.tipo,
          tipo_label: TIPO_LABEL[r.tipo] || r.tipo,
        }));
      const marcacoesRaw = raw.map((r) => ({
        id: r.id,
        data_hora: toIsoDataHoraUtc(r.data_hora),
        data_hora_local: r.data_hora_local ?? toIsoDataHoraUtc(r.data_hora),
        tipo: r.tipo,
        tipo_label: TIPO_LABEL[r.tipo] || r.tipo,
        motivo_edicao: r.motivo_edicao || null,
        original: Number(r.original),
        slot_override: r.slot_override !== undefined ? r.slot_override : null,
      }));
      // Aplica slot_override: garante que relatório e tela usem a mesma ordem de exibição.
      // raw (order by data_hora) continua sendo usado para cálculos de minutos.
      const marcacoesComOverride = applySlotOverride(marcacoesRaw);
      // Deduplica por HH:MM local (consciente de fuso e de tipo — ver deduplicateByHHMM)
      const marcacoes = deduplicateByHHMM(marcacoesComOverride, tzOffsetMs);

      // Deduplica raw também para cálculo de minutos
      const rawDedup = deduplicateByHHMM(raw, tzOffsetMs);

      // Calcula minutos com base nas batidas deduplica das
      const calcularSemData = Number(lotacao?.calcula_pares_sequenciais_noturno) === 1;
      // Para turno noturno com pares sequenciais: usa a ordem de exibição (slot_override) em vez
      // da ordem cronológica real. Uma batida pode ter sido reatribuída a este dia via
      // dia_referencia preservando sua posição lógica na sequência (ex.: 7º evento do turno),
      // e não sua data_hora real — pareando pela data_hora real ela "salta" para o início.
      const punchesParaCalculo = calcularSemData ? applySlotOverride(rawDedup) : rawDedup;
      const { minutos } = minutosTrabalhadosPar(punchesParaCalculo, data, tzOffsetMs, calcularSemData);
      const intervaloAberto = rawDedup.length > 0 && rawDedup.length % 2 === 1;
      const dow = diaSemanaPt(data);
      const feriadoRaw = feriadosMap.get(data) || null;
      const feriado = feriadoAfetaFuncionario(feriadoRaw, funcionario) ? feriadoRaw : null;
      const isFuturo = data > today;
      const ocorrenciasDoDia = ocorrenciaMap.get(data) || [];
      const ocorrenciaIntegral = ocorrenciasDoDia.find((o) => o.turno === 'integral') || null;
      // Dia com 0 ou 1 ocorrência (ou uma 'integral', que nunca coexiste com outra —
      // ver existeConflito) segue o caminho original. Entra o cálculo por período
      // mais abaixo quando há 2+ ocorrências de período específico no mesmo dia
      // (ex.: 1º e 2º período) — ou UMA só de período, sem quantidade de horas,
      // num dia com batidas: no caminho original ela só somava quantidade_horas
      // (vazia), não tinha efeito nenhum e o período coberto virava débito (ex.:
      // atestado do 2º período, batidas só de manhã → débito de 4h).
      const ocorrencia = ocorrenciaIntegral || ocorrenciasDoDia[0] || null;
      const unicaPeriodoSemHoras = !ocorrenciaIntegral
        && ocorrenciasDoDia.length === 1
        && ocorrencia.quantidade_horas == null
        && Number(ocorrencia.informativa) !== 1
        && TURNO_OCORRENCIA_PERIODO[ocorrencia.turno] != null
        && byDay.get(data)?.some((r) => Number(r.desconsiderada) !== 1);
      const multiplasOcorrenciasPeriodo = !ocorrenciaIntegral && (ocorrenciasDoDia.length > 1 || unicaPeriodoSemHoras);

      const escalaEntry = usaEscala ? escalaMap.get(data) : null;
      // Dia anterior à primeira data que a escala realmente cobre: ainda não
      // "usa escala" nesse ponto do tempo, mesmo com o flag ligado hoje — cai
      // no mesmo caminho de antes de ligar (Tabela de Horários/CLT), em vez
      // de virar "sem escala".
      const usaEscalaNesteDia = usaEscala && primeiraDataEscala != null && data >= primeiraDataEscala;
      const diaPrevisto = diaPrevistoDeTrabalho(usaEscalaNesteDia, escalaEntry, hasTurnoHorarios, turnoHorariosMap, dow);

      const modifiers = [];
      if (feriado) modifiers.push('feriado');

      let status;
      let ehDiaTrabalho = false;
      // Falta integral de verdade (viraria status 'falta' sem o parâmetro da
      // lotação) — exposta à parte do `status` exibido pra o MTE/eSocial
      // continuar registrando a ausência não justificada mesmo quando a
      // lotação pede pra tratar como débito em vez de falta.
      let ausenciaNaoJustificada = false;
      const statusTrabalho = (temBatida) => {
        if (temBatida) return 'presente';
        ausenciaNaoJustificada = true;
        return faltaViraDebito ? 'presente' : 'falta';
      };

      if (ocorrenciasDoDia.length > 0) {
        // Ocorrência lançada com antecedência (ex.: atestado de 15 dias entregue hoje,
        // cobrindo dias futuros) vale mesmo pra dias ainda não vividos — do contrário
        // ficava soterrada pelo status 'futuro' e nunca aparecia na ficha até o dia chegar.
        status = 'ocorrencia';
        // A ocorrência só explica o dia — não transforma em dia de trabalho um
        // feriado ou um dia de folga do turno/escala. Antes era sempre true:
        // férias cobrindo o 07/09 davam previsto 480 e débito de 8h num
        // feriado. Trabalho registrado nesses dias segue a regra de dia
        // especial da lotação (calcExtrasDiaEspecial), como sem ocorrência.
        ehDiaTrabalho = diaPrevisto && !feriado;
      } else if (isFuturo) {
        status = 'futuro';
      } else if (feriado) {
        // Feriado: repouso remunerado pela CLT — ausência não é falta.
        // Se houver batidas, é 'presente' com 100% sobre tudo; sem batidas, é 'folga'.
        if (marcacoes.length > 0) {
          status = 'presente';
          ehDiaTrabalho = false; // saldo zerado abaixo; não gera débito
        } else {
          status = 'folga';
        }
      } else if (usaEscalaNesteDia) {
        if (!escalaEntry) {
          status = 'sem_escala';
          modifiers.push('escala_ausente');
        } else if (escalaEntry.tipo === 'folga') {
          status = 'folga';
        } else {
          ehDiaTrabalho = true;
          status = statusTrabalho(marcacoes.length > 0);
        }
      } else if (hasTurnoHorarios) {
        const th = turnoHorariosMap.get(dow);
        if (!th || !th.trabalha) {
          status = 'folga';
        } else {
          ehDiaTrabalho = true;
          status = statusTrabalho(marcacoes.length > 0);
        }
      } else {
        // CLT fallback: Dom(0) = folga; Seg–Sáb = dia de trabalho
        if (dow === 0) {
          status = 'folga';
        } else {
          ehDiaTrabalho = true;
          status = statusTrabalho(marcacoes.length > 0);
          modifiers.push('sem_regime');
        }
      }

      // trabalho_em_folga: marcações em dia não previsto (exceto futuro e ocorrencia)
      if (!diaPrevisto && !isFuturo && status !== 'ocorrencia' && marcacoes.length > 0) {
        modifiers.push('trabalho_em_folga');
      }

      // incompleto: apenas dias de trabalho com marcações e batidas ímpares
      if (ehDiaTrabalho && marcacoes.length > 0 && marcacoes.length % 2 !== 0) {
        modifiers.push('incompleto');
      }

      if (status === 'presente') diasPresentes += 1;
      else if (status === 'falta') diasFalta += 1;
      else if (status === 'folga') diasFolga += 1;
      else if (status === 'ocorrencia') diasOcorrencia += 1;

      // Ocorrência sem nenhuma batida real: ela sozinha define a jornada do
      // dia (ex.: atestado do dia inteiro). Ocorrência lançada num dia que
      // também tem batidas reais é tratada mais abaixo como complemento
      // (crédito) ou redução (débito) do que foi trabalhado — não substitui
      // a jornada esperada do dia inteiro.
      const ocorrenciaSemBatidas = status === 'ocorrencia' && marcacoes.length === 0;
      // Ocorrência "informativa" (marcada no lançamento): só serve pra explicar
      // o motivo no Motivo da ficha — não entra na conta de jeito nenhum. O dia
      // calcula exatamente como se não houvesse ocorrência (batidas cruas vs
      // previsto), diferente da ocorrência normal de crédito/débito.
      //
      // Exceção: crédito do dia inteiro sem batida nenhuma (férias, atestado...)
      // não tem "débito natural" a preservar — marcado como informativa, virava
      // falta e debitava a jornada inteira todo dia (ex.: férias de 15 dias =
      // −104h). Nesse caso o crédito vale normalmente.
      const creditoIntegralSemBatidas = ocorrenciaSemBatidas
        && ocorrencia?.turno === 'integral'
        && ocorrencia?.tipo_lancamento === 'credito';
      const ocorrenciaInformativa = status === 'ocorrencia'
        && Number(ocorrencia?.informativa) === 1
        && !creditoIntegralSemBatidas;

      let minutos_previstos = null;
      let saldo_minutos = null;
      // Total "oficial" do dia pra exibição — igual às batidas quando não há
      // ocorrência de crédito/débito; ajustado por ela quando há (ver abaixo).
      // Sem isso, o relatório mostrava só o cru das batidas (ex.: 07:48) mesmo
      // quando uma ocorrência de +00:11 já tinha sido somada no saldo/débito,
      // dando a impressão de que a ocorrência não fez nada.
      let minutos_trabalhados_ajustado = minutos;
      if (ehDiaTrabalho) {
        // For occurrence-only days, respect quantidade_horas when specified;
        // otherwise fall back to turno's carga for 'integral', or full day for other periods.
        if (!multiplasOcorrenciasPeriodo && ocorrenciaSemBatidas && !ocorrenciaInformativa && ocorrencia?.quantidade_horas != null) {
          minutos_previstos = Math.round(Number(ocorrencia.quantidade_horas) * 60);
        } else if (usaEscalaNesteDia && escalaEntry && escalaEntry.tipo === 'trabalho') {
          // Use the scheduled time pairs; fall back to turno when escala has no times
          const mins = calcMinutosEscala(escalaEntry);
          minutos_previstos = mins > 0
            ? mins
            : (hasTurnoHorarios
                ? (turnoHorariosMap.get(dow)?.carga_minutos ?? null)
                : minutosPrevistoDia);
        } else if (hasTurnoHorarios) {
          const th = turnoHorariosMap.get(dow);
          minutos_previstos = th?.carga_minutos ?? null;
        } else {
          minutos_previstos = minutosPrevistoDia;
        }
        if (minutos_previstos != null) {
          if (naoCalcularExtrasDebito) {
            saldo_minutos = 0;
          } else if (multiplasOcorrenciasPeriodo) {
            // Cada ocorrência do dia afeta só o período (par de batidas) que ela
            // declara — 1º período = E1/S1, 2º = E2/S2 (janela vem da Tabela de
            // Horários do turno). 3º/4º período não têm previsto configurado em
            // lugar nenhum do sistema, então só têm efeito se a ocorrência
            // especificar quantidade de horas; sem isso, ficam só informativos,
            // igual a uma ocorrência marcada 'informativa'.
            let previstoEfetivo = minutos_previstos;
            let minutosEfetivos = minutos;
            for (const oc of ocorrenciasDoDia) {
              if (Number(oc.informativa) === 1) continue;
              const periodoNum = TURNO_OCORRENCIA_PERIODO[oc.turno] ?? null;
              const indiceInicio = periodoNum != null ? (periodoNum - 1) * 2 : 0;
              const temBatidasNoPeriodo = rawDedup.length > indiceInicio;
              const qtdMin = oc.quantidade_horas != null ? Math.round(Number(oc.quantidade_horas) * 60) : null;
              // Horas declaradas por esta ocorrência (pro "Resumo de Ocorrências"),
              // independente do efeito líquido calculado acima/abaixo.
              let ocDeclaradoMin = 0;
              if (temBatidasNoPeriodo) {
                // Período já tem batida real: ocorrência só soma quantidade
                // declarada por cima, mesma regra do dia inteiro com batidas.
                if (qtdMin != null) { minutosEfetivos += qtdMin; ocDeclaradoMin = qtdMin; }
                if (oc.tipo_lancamento === 'credito') totalOcorrenciaCreditoMinutos += ocDeclaradoMin;
                else if (oc.tipo_lancamento === 'debito') totalOcorrenciaDebitoMinutos += ocDeclaradoMin;
                continue;
              }
              const periodoPrevisto = periodoNum != null && periodoNum <= 2
                ? periodoPrevistoMinutos(turnoHorariosMap, dow, periodoNum)
                : null;
              if (periodoPrevisto != null) {
                if (oc.tipo_lancamento === 'credito') {
                  // Crédito cobre a exigência daquele período — reduz o previsto
                  // do dia pra não gerar débito por tempo legitimamente coberto.
                  previstoEfetivo -= periodoPrevisto;
                }
                // Débito: nada a fazer — a ausência de batida nesse período já
                // reduz minutosEfetivos naturalmente contra o previsto do dia
                // inteiro, que já conta como o débito esperado.
                ocDeclaradoMin = periodoPrevisto;
              } else if (qtdMin != null) {
                minutosEfetivos += oc.tipo_lancamento === 'credito' ? qtdMin : -qtdMin;
                ocDeclaradoMin = qtdMin;
              }
              if (oc.tipo_lancamento === 'credito') totalOcorrenciaCreditoMinutos += ocDeclaradoMin;
              else if (oc.tipo_lancamento === 'debito') totalOcorrenciaDebitoMinutos += ocDeclaradoMin;
            }
            minutos_trabalhados_ajustado = minutosEfetivos;
            let raw = minutosEfetivos - previstoEfetivo;
            if (raw < 0 && Math.abs(raw) <= toleranciaAtraso) raw = 0;
            if (raw > 0 && raw <= toleranciaExtra) raw = 0;
            saldo_minutos = raw;
            saldoMes += saldo_minutos;
          } else if (ocorrenciaInformativa) {
            let raw = minutos - minutos_previstos;
            if (raw < 0 && Math.abs(raw) <= toleranciaAtraso) raw = 0;
            if (raw > 0 && raw <= toleranciaExtra) raw = 0;
            saldo_minutos = raw;
            saldoMes += saldo_minutos;
          } else if (ocorrenciaSemBatidas) {
            // Ocorrência de débito sem nenhuma batida (ex.: folga compensativa
            // que ainda não foi de fato compensada) vale como falta — deve o
            // dia inteiro. Crédito (atestado, férias etc.) cobre a jornada
            // esperada sem gerar débito nem sobra.
            if (ocorrencia?.tipo_lancamento === 'debito') {
              saldo_minutos = -minutos_previstos;
              saldoMes += saldo_minutos;
              totalOcorrenciaDebitoMinutos += minutos_previstos;
            } else {
              saldo_minutos = 0;
              totalOcorrenciaCreditoMinutos += minutos_previstos;
            }
          } else {
            // Ocorrência num dia com batidas reais: SOMA ao que foi efetivamente
            // trabalhado, cobrindo o período que faltou (ex.: folga compensativa
            // só do 2º período, o resto do dia foi batido normalmente) — crédito
            // e débito se comportam igual aqui, sempre somando. A diferença entre
            // os dois só importa quando não há batida nenhuma no dia (ver acima,
            // onde débito vira falta completa e crédito cobre a jornada).
            let minutosEfetivos = minutos;
            if (status === 'ocorrencia' && ocorrencia?.quantidade_horas != null) {
              const ocorrenciaMin = Math.round(Number(ocorrencia.quantidade_horas) * 60);
              minutosEfetivos = minutos + ocorrenciaMin;
              if (ocorrencia?.tipo_lancamento === 'credito') totalOcorrenciaCreditoMinutos += ocorrenciaMin;
              else if (ocorrencia?.tipo_lancamento === 'debito') totalOcorrenciaDebitoMinutos += ocorrenciaMin;
            }
            minutos_trabalhados_ajustado = minutosEfetivos;
            let raw = minutosEfetivos - minutos_previstos;
            // Zero out saldo when within configured tolerance
            if (raw < 0 && Math.abs(raw) <= toleranciaAtraso) raw = 0;
            if (raw > 0 && raw <= toleranciaExtra) raw = 0;
            // Falta integral sem ocorrência: conta só como dia de falta (desconto
            // em folha), sem débito de horas — ver faltaDebitaHoras.
            if (ausenciaNaoJustificada && !faltaDebitaHoras) raw = 0;
            saldo_minutos = raw;
            saldoMes += saldo_minutos;
          }
        }
      }

      // Campo `batidas_esperadas` do dia (exibido) e também usado abaixo pra
      // decidir "incompleto". Quando o turno tem tabela por dia da semana
      // (turno_horarios), a contagem específica do dia tem prioridade sobre o
      // padrão fixo do turno; este só entra como fallback quando o dia não tem
      // configuração própria (ex.: batidasEsperadasDoDia retorna null em folga).
      const batidasEsperadasHoje = hasTurnoHorarios
        ? (batidasEsperadasDoDia(turnoHorariosMap.get(dow)) ?? batidasEsperadasDia)
        : batidasEsperadasDia;

      // incompleto: batida sem par (número ímpar, ex.: entrada sem saída
      // correspondente) OU menos batidas do que o esperado pro turno, mesmo em
      // número par — ex.: só bateu entrada/saída da manhã (2 batidas, par),
      // mas o turno espera 4 (manhã + tarde). A jornada não está completa só
      // porque as batidas que existem formam pares certinhos.
      if (intervaloAberto && ehDiaTrabalho && marcacoes.length > 0) {
        if (!modifiers.includes('incompleto')) modifiers.push('incompleto');
      }
      if (ehDiaTrabalho && marcacoes.length > 0 && batidasEsperadasHoje != null && marcacoes.length < batidasEsperadasHoje) {
        if (!modifiers.includes('incompleto')) modifiers.push('incompleto');
      }
      const incompleto = modifiers.includes('incompleto');

      if (marcacoes.length) diasComMarcacao += 1;
      if (incompleto && marcacoes.length) diasIncompletos += 1;
      minutosMes += minutos;

      // Reference minutes = what the employee would normally work on this weekday,
      // regardless of feriado/folga status (used as baseline for 100pct_extra rule).
      let minutos_referencia;
      if (hasTurnoHorarios) {
        const th = turnoHorariosMap.get(dow);
        minutos_referencia = th?.trabalha ? (th.carga_minutos ?? minutosPrevistoDia ?? 0) : 0;
      } else {
        minutos_referencia = minutosPrevistoDia ?? 0;
      }
      let extras_100pct_minutos = 0;
      if (!naoCalcularExtrasDebito) {
        const especial = calcExtrasDiaEspecial({
          feriado,
          dow,
          lotacao,
          marcacoes,
          minutos_trabalhados: minutos,
          minutos_previstos: minutos_referencia,
          diaPrevisto,
        });
        if (especial.tipo === '50pct') {
          // Feriado/domingo/dia não previsto trabalhado com regra de 50%: soma no
          // mesmo saldo_minutos que um dia normal usaria, pra Total/Débito da
          // ficha e o saldo do mês contarem certo — sem isso ficava só no
          // resumo, sem aparecer em lugar nenhum da ficha em si.
          saldo_minutos = (saldo_minutos ?? 0) + especial.minutos;
          saldoMes += especial.minutos;
        } else {
          extras_100pct_minutos = especial.minutos;
        }
      }
      // Caso geral: saldo positivo do dia é hora extra 50% (mesmo fallback que o
      // relatório impresso já usava por dia — aqui só alimenta o total do
      // resumo, que ficava sempre em 00:00 por nunca ter essa atribuição).
      let extras_50pct_minutos = (!naoCalcularExtrasDebito && saldo_minutos != null && saldo_minutos > 0)
        ? saldo_minutos
        : 0;

      // dividir_extras_50_100: when a regular-day shift crosses midnight into a 100%-day
      // (Sunday or holiday), split at midnight — after-midnight hours = 100%, before = 50%.
      if (!naoCalcularExtrasDebito && lotacao?.dividir_extras_50_100 && rawDedup.length >= 2) {
        const minutosApos = minutosAposMeiaNoite(punchesParaCalculo, data, tzOffsetMs, calcularSemData);
        if (minutosApos > 0) {
          const nextDay = nextDateStr(data);
          const nextDow = (dow + 1) % 7;
          const nextFeriadoRaw = feriadosMap.get(nextDay) || null;
          const isNextFeriado = feriadoAfetaFuncionario(nextFeriadoRaw, funcionario);
          let tipoNextDay = null;
          if (isNextFeriado) tipoNextDay = lotacao.feriado_tipo;
          else if (nextDow === 0) tipoNextDay = lotacao.domingo_tipo;

          if (tipoNextDay && tipoNextDay !== 'nao_calcular' && tipoNextDay !== '50pct') {
            const minutosAntes = minutos - minutosApos;
            if (tipoNextDay === '100pct_total') {
              extras_100pct_minutos += minutosApos;
            } else if (tipoNextDay === '100pct_extra') {
              // Normal schedule is consumed first by before-midnight hours
              const normalUsadoAntes = Math.min(minutosAntes, minutos_referencia);
              const normalRestante = Math.max(0, minutos_referencia - normalUsadoAntes);
              extras_100pct_minutos += Math.max(0, minutosApos - normalRestante);
            }
            extras_50pct_minutos = Math.max(0, minutosAntes - minutos_referencia);
          }
        }
      }

      // Ocorrência lançada com tipo_hora = 'hora_100': o crédito/débito dela vai
      // pra carteira 100% do banco de horas (foi isso que o usuário escolheu no
      // lançamento), em vez de cair no buraco genérico de 50% que toda falta/
      // atraso/ocorrência comum usa. Sem isso o tipo_hora ficava só decorativo,
      // nunca lido em lugar nenhum do cálculo.
      // Em dia com múltiplas ocorrências de período, basta UMA não-informativa
      // marcada 'hora_100' pra rotear o saldo do dia inteiro pra carteira 100% —
      // o saldo já é calculado no nível do dia (não por período), então não dá
      // pra separar qual fração veio de qual ocorrência com essa granularidade.
      const ocorrenciaHora100 = status === 'ocorrencia' && !naoCalcularExtrasDebito
        && (multiplasOcorrenciasPeriodo
              ? ocorrenciasDoDia.some((o) => Number(o.informativa) !== 1 && o.tipo_hora === 'hora_100')
              : !ocorrenciaInformativa && ocorrencia?.tipo_hora === 'hora_100');
      if (ocorrenciaHora100 && extras_50pct_minutos > 0) {
        extras_100pct_minutos += extras_50pct_minutos;
        extras_50pct_minutos = 0;
      }

      totalExtras100pct += extras_100pct_minutos;
      totalExtras50pct  += extras_50pct_minutos;
      if (saldo_minutos != null && saldo_minutos < 0) {
        if (ocorrenciaHora100) totalDebito100pctMinutos += Math.abs(saldo_minutos);
        else totalDebitoMinutos += Math.abs(saldo_minutos);
      }

      // Noturno: count minutes in [noturnoInicio, 05:00) local; applies on any day with punches.
      // Lotação pode ter convenção/acordo coletivo que dispensa o adicional noturno —
      // nesse caso nem calcula (zera também o acréscimo da hora reduzida, que depende
      // deste valor — ver total_minutos_noturno/totalAcrescimoMin no resumo e na ficha).
      const naoCalcularAdicionalNoturno = Number(lotacao?.nao_calcular_adicional_noturno) === 1;
      const minutos_noturno = (!naoCalcularAdicionalNoturno && rawDedup.length >= 2)
        ? minutosNocturnosPar(punchesParaCalculo, noturnoInicioMin, tzOffsetMs, data, calcularSemData)
        : 0;
      totalMinutosNoturno += minutos_noturno;

      // Build expected punch times for justificativa automática
      let horarios_previstos = [];
      if (usaEscalaNesteDia && escalaEntry && escalaEntry.tipo === 'trabalho') {
        const campos = ['entrada1','saida1','entrada2','saida2','entrada3','saida3','entrada4','saida4'];
        horarios_previstos = campos.map((c) => escalaEntry[c]).filter(Boolean).map((h) => String(h).slice(0, 5));
      } else if (hasTurnoHorarios) {
        const th = turnoHorariosMap.get(dow);
        if (th && th.trabalha) {
          horarios_previstos = horariosPrevistosDoDia(th, turnoRow);
        }
      } else if (funcionario) {
        horarios_previstos = horariosPrevistosDoDia(
          {
            entrada: funcionario.turno_entrada,
            saida_intervalo: funcionario.turno_saida_intervalo,
            retorno_intervalo: funcionario.turno_retorno_intervalo,
            saida: funcionario.turno_saida,
          },
          turnoRow,
        );
      }

      // horarios_previstos vai SEMPRE com a jornada completa do dia (não só os
      // que faltam) — quem casa cada batida real com o previsto mais próximo e
      // decide o que falta é o frontend (previstosSemBatida em
      // batidaDataHora.ts), com um algoritmo por distância que lida bem com
      // faltar qualquer posição (não só a última). Cortar aqui pela CONTAGEM de
      // batidas já feitas (como esta função fazia antes) ficou incompatível com
      // esse algoritmo: um dia com 3 das 4 batidas feitas mandava só 1 previsto
      // pro frontend, que por sua vez comparava as 3 batidas reais contra esse
      // único previsto restante e concluía (errado) que não sobrava nada pra
      // lançar — "Todos os horários previstos já estão preenchidos" mesmo
      // faltando bater o ponto.

      return {
        data,
        dia_semana: dow,
        dia_semana_label: DIAS_PT[dow],
        status,
        modifiers,
        ausencia_nao_justificada: ausenciaNaoJustificada,
        dia_trabalho: ehDiaTrabalho,
        bloqueado: bloqueadoSet.has(data),
        feriado,
        horarios_previstos,
        // `ocorrencia` (singular): mantido por compatibilidade — é a primeira (ou a
        // 'integral', quando existe) do dia. `ocorrencias` (plural): todas as do dia,
        // pra telas que precisam mostrar mais de uma (ex.: 1º e 2º período no mesmo
        // dia) — ver multiplasOcorrenciasPeriodo acima.
        ocorrencia: ocorrencia
          ? {
              id: ocorrencia.id,
              tipo: ocorrencia.tipo,
              descricao: ocorrencia.descricao || null,
              tipo_ocorrencia_descricao: ocorrencia.tipo_ocorrencia_descricao || null,
              tipo_lancamento: ocorrencia.tipo_lancamento || null,
              turno: ocorrencia.turno || null,
              quantidade_horas: ocorrencia.quantidade_horas != null ? Number(ocorrencia.quantidade_horas) : null,
              informativa: Number(ocorrencia.informativa) === 1,
            }
          : null,
        marcacoes_desconsideradas: desconsideradas,
        ocorrencias: ocorrenciasDoDia.map((oc) => ({
          id: oc.id,
          tipo: oc.tipo,
          // Período inteiro da ocorrência — excluir pelo menu de um dia apaga
          // todos os dias dela, e a tela avisa isso na confirmação.
          data_inicio: String(oc.data_inicio).slice(0, 10),
          data_fim: String(oc.data_fim).slice(0, 10),
          descricao: oc.descricao || null,
          tipo_ocorrencia_descricao: oc.tipo_ocorrencia_descricao || null,
          tipo_lancamento: oc.tipo_lancamento || null,
          turno: oc.turno || null,
          quantidade_horas: oc.quantidade_horas != null ? Number(oc.quantidade_horas) : null,
          informativa: Number(oc.informativa) === 1,
        })),
        marcacoes,
        batidas_esperadas: batidasEsperadasHoje ?? null,
        minutos_trabalhados: minutos,
        minutos_trabalhados_ajustado,
        minutos_previstos,
        saldo_minutos,
        extras_100pct_minutos,
        extras_50pct_minutos,
        minutos_noturno,
        incompleto,
      };
    });

    // Dobra as horas de 100% quando a lotação pede: o cliente paga em dobro o
    // trabalho que cai no balde de 100% (feriado/domingo/dia não previsto). Só
    // o total do resumo e o banco de horas dobram — a coluna 100% de cada dia e
    // os arquivos MTE (que leem o valor cru por dia) ficam com a hora real.
    // O débito de 100% não dobra (dívida não vira em dobro).
    const totalExtras100pctFinal = lotacao?.dobrar_100pct_trabalhado
      ? totalExtras100pct * 2
      : totalExtras100pct;

    return {
      ano: year,
      mes: month,
      meta: {
        funcionario_id: Number(funcionarioId),
        tz_offset: tzOffset,
        funcionario_nome: funcionario?.nome || null,
        funcionario_cargo: funcionario?.cargo || null,
        funcionario_matricula: funcionario?.matricula || null,
        funcionario_pis: funcionario?.pis || null,
        funcionario_cpf: funcionario?.cpf || null,
        // `data_admissao` vem do mysql2 como objeto Date (coluna DATE, âncorada
        // em UTC 00:00). String(dateObj) chama .toString(), que usa o fuso
        // LOCAL do servidor — além de produzir texto tipo "Tue Jul 14 2026...",
        // .slice(0,10) ainda cortava isso como se fosse "YYYY-MM-DD", virando
        // lixo tipo "Tue Jul 14" na ficha. E como .toString() já aplica o fuso
        // do servidor, o dia também saía errado (14 em vez do 15 real, com
        // servidor em UTC-3). Usa os getters UTC pra ler a data calendário
        // real, sem depender do fuso do servidor nem de formatação de texto.
        funcionario_data_admissao: formatarDataAdmissao(funcionario?.data_admissao),
        usa_banco_horas: Number(funcionario?.usa_banco_horas) === 1,
        empresa_razao_social: empresa?.razao_social || null,
        empresa_cnpj: empresa?.cnpj || null,
        empresa_endereco: empresa?.endereco || null,
        empresa_cidade: empresa?.cidade || null,
        empresa_uf: empresa?.uf || null,
        usa_escala: usaEscala ? 1 : 0,
        turno_id: turnoRow?.turno_id || null,
        turno_nome: turnoNome,
        turno_horario: buildTurnoHorario(funcionario || {}),
        minutos_previsto_dia_referencia: minutosPrevistoDia,
        // Filtra pela localidade do funcionário (mesma regra usada dia a dia —
        // ver feriadoAfetaFuncionario) — sem isso, "Total Feriados" no rodapé
        // contava todo feriado do calendário da empresa (de qualquer cidade/
        // estado cadastrado em alguma filial), em vez de só os que realmente
        // afetam esse funcionário específico.
        dias_feriado_calendario: feriadosRows.filter((f) => feriadoAfetaFuncionario(f, funcionario)).length,
        batidas_esperadas_dia: batidasEsperadasDia,
        // Tolerância do turno (minutos) — hoje só aplicada ao saldo agregado do
        // dia aqui dentro; exposta pra quem precisar comparar batida a batida
        // (ex.: relatório de pontualidade), sem ter que reler o turno de novo.
        tolerancia_atraso_min: toleranciaAtraso,
        tolerancia_extra_min: toleranciaExtra,
      },
      dias,
      resumo: {
        minutos_trabalhados_mes: minutosMes,
        dias_com_marcacao: diasComMarcacao,
        dias_incompletos: diasIncompletos,
        total_marcacoes: rows.length,
        saldo_mes_minutos: minutosPrevistoDia != null ? saldoMes : null,
        dias_presentes: diasPresentes,
        dias_falta: diasFalta,
        dias_folga: diasFolga,
        dias_ocorrencia: diasOcorrencia,
        total_extras_100pct_minutos: totalExtras100pctFinal,
        total_extras_50pct_minutos: totalExtras50pct,
        total_debito_minutos: totalDebitoMinutos,
        total_debito_100pct_minutos: totalDebito100pctMinutos,
        total_minutos_noturno: totalMinutosNoturno,
        // "Resumo de Ocorrências" do rodapé — horas declaradas por ocorrência
        // lançada (não o efeito líquido no saldo, ver totalOcorrencia* acima).
        total_ocorrencia_debito_minutos: totalOcorrenciaDebitoMinutos,
        total_ocorrencia_credito_minutos: totalOcorrenciaCreditoMinutos,
        // Banco de horas: saldo acumulado ANTES deste mês (soma de todo lançamento —
        // manual ou fechamento — com mes_referencia anterior) e o saldo "atual" já
        // projetando o líquido deste mês (mesma conta que o fechamento gravaria).
        // Líquido do mês soma as duas carteiras (extras − débito de cada
        // tipo_hora) antes de somar ao saldo anterior — já consolidado, sem
        // separação por percentual (padrão Ponto Velox). Sem jornada prevista
        // no dia de referência não dá pra apurar o líquido do mês, então o
        // saldo atual fica igual ao anterior (mesma guarda de saldo_mes_minutos).
        banco_horas_saldo_anterior_minutos: bancoHorasSaldoAnterior,
        // Ajuste manual lançado para este mês (ver bancoHorasManualMesRows acima)
        // — soma no "Horas do Mês" de cada carteira pra aparecer refletido na
        // ficha assim que lançado, em vez de só no mês seguinte.
        banco_horas_ajuste_manual_50pct_minutos: bancoHorasAjusteManual50pct,
        banco_horas_ajuste_manual_100pct_minutos: bancoHorasAjusteManual100pct,
        banco_horas_saldo_atual_minutos:
          minutosPrevistoDia != null
            ? bancoHorasSaldoAnterior
              + (totalExtras50pct - totalDebitoMinutos + bancoHorasAjusteManual50pct)
              + (totalExtras100pctFinal - totalDebito100pctMinutos + bancoHorasAjusteManual100pct)
            : bancoHorasSaldoAnterior + bancoHorasAjusteManual50pct + bancoHorasAjusteManual100pct,
      },
    };
  },
};
