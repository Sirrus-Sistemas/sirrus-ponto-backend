/**
 * Integração com o Sirrus Ponto Mobile.
 *
 * Cada filial (CNPJ próprio) é tratada como uma "empresa" na API mobile.
 *
 * Vars de ambiente necessárias:
 *   PONTOMOBILE_URL    — base URL da API PHP (ex.: http://192.168.1.10)
 *   PONTOMOBILE_CPF    — CPF do usuário admin na API mobile
 *   PONTOMOBILE_SENHA  — senha do usuário admin
 */

import { query } from '../config/database.js';
import { resolverParaFuncionario } from './cercaService.js';
import { PONTO_DUPLICATA_JANELA_SEG } from '../config/constants.js';
import { OcorrenciaRepository } from '../repositories/ocorrenciaRepository.js';
import { avaliarBatidaAutomatica } from './aprovacaoAutomaticaService.js';
import crypto from 'crypto';

const BASE_URL = (process.env.PONTOMOBILE_URL || '').replace(/\/$/, '');

// 'I' (Integral) e 'T1'..'T4' são os valores do enum `turno` na API do Ponto
// Mobile (migration add_option_enum_table_ocorrencia) — mapeia pro enum local.
const TURNO_MOBILE_PARA_LOCAL = {
  I: 'integral',
  T1: '1_periodo',
  T2: '2_periodo',
  T3: '3_periodo',
  T4: '4_periodo',
};

// ── Token cache (memória; reinicia junto com o processo) ─────────────────────
let _token = null;
let _tokenExpiry = 0;

/**
 * A API mobile normalmente responde JSON, mas um erro de infra (proxy fora do ar,
 * fatal error do PHP, etc.) pode devolver HTML — JSON.parse cru quebraria com uma
 * exceção genérica que mascara o motivo real. Aqui devolve null nesse caso, pra
 * quem chama usar o texto bruto como detalhe do erro.
 */
function _parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function _request(method, path, body = null, retries = 3) {
  if (!BASE_URL) throw new Error('PONTOMOBILE_URL não configurada.');
  const token = await _getToken();
  const opts = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${BASE_URL}/api/v1${path}`, opts);
  const text = await res.text();

  if (res.status === 429 && retries > 0) {
    const retryAfter = Number(res.headers.get('Retry-After') || 0) || 60;
    await new Promise((r) => setTimeout(r, retryAfter * 1000));
    return _request(method, path, body, retries - 1);
  }

  const json = _parseJsonSafe(text);
  if (!res.ok) {
    const detalhe = json?.message ?? (text ? text.slice(0, 300) : res.statusText || `HTTP ${res.status}`);
    // Erros de validação (422) do Laravel trazem um `errors` por campo além da
    // mensagem genérica ("The given data was invalid.") — sem isso não dá pra
    // saber qual campo/motivo real sem adivinhar.
    const camposInvalidos = json?.errors
      ? Object.entries(json.errors).map(([campo, msgs]) => `${campo}: ${[].concat(msgs).join('; ')}`).join(' | ')
      : null;
    const erro = new Error(`Mobile API ${res.status}: ${detalhe}${camposInvalidos ? ` (${camposInvalidos})` : ''}`);
    // Recusas de regra de negócio da API mobile (registro não encontrado,
    // e-mail já usado, validação) viram 409 aqui para a mensagem chegar à tela
    // — sem statusCode o errorHandler troca tudo por "Erro interno do servidor".
    // 401/403 ficam de fora de propósito: repassá-los faria o front deslogar.
    if ([404, 409, 422].includes(res.status)) erro.statusCode = 409;
    throw erro;
  }
  return json ?? {};
}

async function _getToken() {
  if (_token && Date.now() < _tokenExpiry) return _token;
  if (!process.env.PONTOMOBILE_CPF || !process.env.PONTOMOBILE_SENHA) {
    throw new Error('PONTOMOBILE_CPF / PONTOMOBILE_SENHA não configurados.');
  }
  const res = await fetch(`${BASE_URL}/api/v1/app/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      username: process.env.PONTOMOBILE_CPF,
      password: process.env.PONTOMOBILE_SENHA,
    }),
  });
  const text = await res.text();
  const json = _parseJsonSafe(text);
  if (!res.ok) {
    const detalhe = json?.message ?? (text ? text.slice(0, 300) : `HTTP ${res.status}`);
    throw new Error(`Login mobile falhou: ${detalhe}`);
  }
  if (!json?.access_token) throw new Error('Login mobile: resposta sem access_token.');
  _token = json.access_token;
  _tokenExpiry = Date.now() + 50 * 60 * 1000; // 50 min
  return _token;
}

/**
 * Tenta descobrir o funcionario_id mobile de um CPF fazendo login como ele.
 * A API mobile retorna o array de funcionários vinculados ao usuário no login.
 * Retorna null se não conseguir encontrar.
 */
async function _resolverMobileIdPorCpf(cpf, senhasTentativa) {
  for (const senha of senhasTentativa) {
    try {
      const res = await fetch(`${BASE_URL}/api/v1/app/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ username: cpf, password: senha }),
      });
      if (!res.ok) continue;
      const json = await res.json();
      const funcs = json.funcionarios ?? [];
      if (funcs.length > 0) return funcs[0].id;
    } catch {}
  }
  return null;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Converte "UTC-05:00" ou "-05:00" (sem prefixo — formato da importação IBGE,
 * usado por 5.563 dos 5.565 municípios) → -5; "UTC-03:30" → -3.5. Padrão: -3.
 * O "UTC" é opcional: exigi-lo fazia o fuso real de quase todo município
 * cair silenciosamente no padrão.
 */
function fusoHorarioToNumber(fusoHorario) {
  const m = String(fusoHorario || '').match(/(?:UTC)?([+-])(\d{2}):(\d{2})/);
  if (!m) return -3;
  const sign = m[1] === '+' ? 1 : -1;
  return sign * (Number(m[2]) + Number(m[3]) / 60);
}

/**
 * Converte marcacao_at da API mobile para UTC.
 * Aceita três formatos:
 *   "2026-05-09 19:00:00"          → sem fuso, aplica offset do campo fuso
 *   "2026-05-09T19:00:00-03:00"    → já tem fuso embutido, converte direto
 *   "2026-05-09T19:00:00Z"         → já em UTC
 */
function marcacaoAtToUtc(marcacaoAt, fuso) {
  if (!marcacaoAt) throw new Error('marcacao_at ausente');
  const normalized = String(marcacaoAt).replace(' ', 'T');

  // Se já tem fuso embutido (+HH:MM, -HH:MM ou Z), parseia direto
  if (/([+-]\d{2}:\d{2}|Z)$/.test(normalized)) {
    const ms = new Date(normalized).getTime();
    if (isNaN(ms)) throw new Error(`Data inválida: ${marcacaoAt}`);
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  }

  // Sem fuso: trata como horário local e converte usando o campo fuso
  const localMs = new Date(`${normalized}Z`).getTime();
  if (isNaN(localMs)) throw new Error(`Data inválida: ${marcacaoAt}`);
  const fusoMs = Number(fuso ?? -3) * 3600000;
  return new Date(localMs - fusoMs).toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Procura, na API mobile, a empresa já cadastrada com este CNPJ — usado
 * quando criar uma nova dá "CNPJ já está cadastrado" (o vínculo local
 * pontomobile_id se perdeu, mas o registro do lado de lá continua existindo).
 * A API não filtra por CNPJ via query string, então pagina a listagem
 * inteira comparando no cliente (só roda nesse caso raro de link perdido).
 */
async function _buscarEmpresaPorCnpj(cnpjDigits) {
  let path = '/admin/empresas';
  while (path) {
    const res = await _request('GET', path);
    const achada = (res.data || []).find((e) => String(e.cnpj || '').replace(/\D/g, '') === cnpjDigits);
    if (achada) return achada;
    path = res.next_page_url ? res.next_page_url.replace(`${BASE_URL}/api/v1`, '') : null;
  }
  return null;
}

// ── Sincronização de Filial (= "empresa" no mobile) ──────────────────────────

export async function syncFilial(filialId) {
  const [fil] = await query(
    `SELECT fi.id, fi.nome, fi.cnpj, fi.pontomobile_id,
            e.razao_social AS empresa_razao_social
       FROM filiais fi
       JOIN empresas e ON fi.empresa_id = e.id
      WHERE fi.id = ? LIMIT 1`,
    [filialId],
  );
  if (!fil) throw new Error('Filial não encontrada.');

  const body = {
    cnpj: String(fil.cnpj || '').replace(/\D/g, ''),
    nome_fantasia: fil.nome || '',
    razao_social: fil.nome || fil.empresa_razao_social || '',
  };

  let mobileId = fil.pontomobile_id;
  if (mobileId) {
    await _request('PUT', `/admin/empresas/${mobileId}`, body);
  } else {
    try {
      // A API mobile grava `ocultar_turnos` como NULL quando o campo não vem no
      // payload (o INSERT do Laravel passa null explícito, o que sobrepõe o
      // DEFAULT 'N' da coluna) — só manda isso na criação, nunca no PUT acima,
      // pra não sobrescrever à força um valor alterado depois direto no mobile.
      const res = await _request('POST', '/admin/empresas', { ...body, ocultar_turnos: 'N' });
      mobileId = res.id;
    } catch (e) {
      // "CNPJ já está cadastrado": o vínculo local (pontomobile_id) se perdeu,
      // mas a empresa já existe do lado do mobile — acha pelo CNPJ e reaproveita
      // o id, em vez de falhar exigindo correção manual no banco.
      if (!/cnpj.*cadastrado/i.test(e.message)) throw e;
      const existente = await _buscarEmpresaPorCnpj(body.cnpj);
      if (!existente) throw e;
      mobileId = existente.id;
    }
    await query('UPDATE filiais SET pontomobile_id = ? WHERE id = ?', [mobileId, filialId]);
  }
  return mobileId;
}

// ── Sincronização de Lotação ─────────────────────────────────────────────────

export async function syncLotacao(lotacaoId, mobileEmpresaId) {
  const [lot] = await query(
    'SELECT id, nome, pontomobile_id FROM lotacoes WHERE id = ? LIMIT 1',
    [lotacaoId],
  );
  if (!lot) throw new Error('Lotação não encontrada.');

  let mobileId = lot.pontomobile_id;
  if (mobileId) {
    await _request('PUT', `/admin/lotacoes/${mobileId}`, { nome: lot.nome, empresa_id: mobileEmpresaId });
  } else {
    const res = await _request('POST', '/admin/lotacoes', { nome: lot.nome, empresa_id: mobileEmpresaId });
    mobileId = res.id;
    await query('UPDATE lotacoes SET pontomobile_id = ? WHERE id = ?', [mobileId, lotacaoId]);
  }
  return mobileId;
}

// ── Sincronização de Funcionário ─────────────────────────────────────────────

/** Campos de cerca eletrônica no formato da API do Ponto Mobile. */
function corpoCerca({ validaLocalizacao, locais }) {
  const principal = locais[0];
  return {
    valida_localizacao: validaLocalizacao ? 'S' : 'N',
    locais: locais.map((l) => ({
      latitude: l.latitude,
      longitude: l.longitude,
      raio: l.raio_metros,
      descricao: l.descricao,
    })),
    // Campos legados (local único) — a API ainda grava; ficam com o 1º local.
    latitude: principal?.latitude ?? 0,
    longitude: principal?.longitude ?? 0,
    raio: principal?.raio_metros ?? 0,
  };
}

/**
 * `enviarSenha`: só quando o admin redefiniu a senha do app (ver
 * redefinirSenhaMobile). Fora isso a senha vai apenas na criação do usuário no
 * Ponto Mobile — a API só troca a senha quando ela vem preenchida, e reenviar
 * a cada sincronização desfazia a troca que o funcionário fez no próprio app.
 */
export async function syncFuncionario(funcionarioId, { mobileEmpresaId: cachedEmpresaId, mobileLotacaoId: cachedLotacaoId, enviarSenha = false } = {}) {
  const [func] = await query(
    `SELECT f.id, f.nome, f.cpf, f.email, f.ativo, f.lotacao_id,
            f.pontomobile_id, f.filial_id, f.senha_mobile, f.admin_ponto_mobile
       FROM funcionarios f WHERE f.id = ? LIMIT 1`,
    [funcionarioId],
  );
  if (!func) throw new Error('Funcionário não encontrado.');
  if (!func.filial_id) throw new Error('Funcionário sem filial não pode ser sincronizado com o mobile.');

  // 1. Usa cache do lote se disponível, senão sincroniza agora
  const mobileEmpresaId = cachedEmpresaId ?? await syncFilial(func.filial_id);

  // 2. Usa cache do lote se disponível, senão sincroniza agora
  let mobileLotacaoId = cachedLotacaoId ?? null;
  if (mobileLotacaoId === null && func.lotacao_id) {
    mobileLotacaoId = await syncLotacao(func.lotacao_id, mobileEmpresaId);
  }

  // 3. Monta payload
  const cpfClean = String(func.cpf || '').replace(/\D/g, '');
  const senhaMobile = func.senha_mobile || cpfClean;

  // No Ponto Mobile o e-mail é único por usuário. Quando o mesmo e-mail está
  // em mais de um funcionário (comum: e-mail genérico da empresa), manda o
  // e-mail técnico pelo CPF — senão a API recusa (ou, nas versões antigas,
  // sobrescrevia a conta do outro funcionário que já tinha esse e-mail).
  let emailMobile = String(func.email || '').trim();
  if (emailMobile) {
    const [compartilhado] = await query(
      'SELECT id FROM funcionarios WHERE email = ? AND id != ? LIMIT 1',
      [emailMobile, func.id],
    );
    if (compartilhado) emailMobile = '';
  }

  const body = {
    nome: func.nome,
    cpf: cpfClean,
    empresa_id: mobileEmpresaId,
    email: emailMobile || `${cpfClean}@pontomobile.local`,
    ativo: func.ativo === 1,
    admin: func.admin_ponto_mobile === 1 ? 'S' : 'N',
    ...(mobileLotacaoId != null ? { lotacao_id: mobileLotacaoId } : {}),
    // Cerca eletrônica (filial + lotação + funcionário, ver cercaService). Vai
    // SEMPRE: a API apaga os locais e zera valida_localizacao quando eles não
    // vêm na requisição — antes, todo sync desfazia a cerca configurada.
    ...corpoCerca(await resolverParaFuncionario(func.id)),
  };

  // Atualização: sem `senha`, a API mantém a senha atual do app.
  const bodyAtualizacao = enviarSenha ? { ...body, senha: senhaMobile } : body;

  let mobileId = func.pontomobile_id;
  if (mobileId) {
    await _request('PUT', `/admin/users_funcionarios/new/${mobileId}`, bodyAtualizacao);
  } else {
    try {
      const res = await _request('POST', '/admin/users_funcionarios', { ...body, senha: senhaMobile });
      mobileId = res.id;
    } catch (err) {
      // CPF já existe no mobile — descobre o ID fazendo login como o funcionário
      const isDuplicate = err.message.includes('422') || err.message.toLowerCase().includes('duplicate');
      if (!isDuplicate) throw err;

      const senhas = [...new Set([senhaMobile, cpfClean.substring(0, 6), cpfClean])];
      mobileId = await _resolverMobileIdPorCpf(cpfClean, senhas);
      if (!mobileId) {
        const e = new Error(`Funcionário já existe no mobile mas não foi possível descobrir o ID. CPF: ${cpfClean}`);
        e.statusCode = 409;
        throw e;
      }

      // Atualiza dados no mobile agora que temos o ID — a senha que ele já usa
      // no app (achada no login acima) fica como está.
      await _request('PUT', `/admin/users_funcionarios/new/${mobileId}`, bodyAtualizacao);
    }

    // pontomobile_id é a chave do funcionário no banco do Ponto Mobile — dois
    // funcionários locais vinculados ao mesmo id fazem o sistema misturar as
    // batidas de pessoas diferentes (uma vira "dona" do id dependendo da
    // ordem de leitura, sem garantia nenhuma — foi exatamente isso que
    // aconteceu com CPFs duplicados/parecidos resolvidos via login por CPF
    // acima). Trava aqui em vez de vincular silenciosamente.
    const [conflito] = await query(
      'SELECT id, nome FROM funcionarios WHERE pontomobile_id = ? AND id != ? AND ativo = 1 LIMIT 1',
      [mobileId, funcionarioId],
    );
    if (conflito) {
      const e = new Error(
        `Este funcionário já está vinculado no mobile ao mesmo cadastro de "${conflito.nome}" ` +
        `(id ${conflito.id}, pontomobile_id ${mobileId}). Confira CPF ou e-mail duplicado ` +
        `antes de sincronizar — as batidas dos dois ficariam misturadas.`,
      );
      e.statusCode = 409;
      throw e;
    }

    await query('UPDATE funcionarios SET pontomobile_id = ? WHERE id = ?', [mobileId, funcionarioId]);
  }
  return mobileId;
}

/**
 * Importa para cá a cerca eletrônica que cada funcionário já tem no Ponto
 * Mobile (GET /admin/empresas/:id/cercas), como cerca do próprio funcionário.
 * Só para quem ainda não tem cerca configurada aqui — nunca sobrescreve. Feito
 * para rodar antes de este sistema passar a gerenciar as cercas: a partir daí
 * toda sincronização envia a cerca daqui e substitui a do app.
 */
export async function importarCercasDoMobile(empresaId) {
  const filiais = await query(
    'SELECT id, pontomobile_id FROM filiais WHERE empresa_id = ? AND pontomobile_id IS NOT NULL',
    [empresaId],
  );
  const resultado = { importados: 0, ja_configurados: 0, sem_cerca: 0, nao_encontrados: 0, erros: [] };

  for (const filial of filiais) {
    let itens;
    try {
      const res = await _request('GET', `/admin/empresas/${filial.pontomobile_id}/cercas`);
      itens = Array.isArray(res) ? res : (res?.data ?? []);
    } catch (err) {
      resultado.erros.push({ filial_id: filial.id, error: err.message });
      continue;
    }

    for (const item of itens) {
      const locais = (item.locais?.length ? item.locais : (item.local_legado ? [item.local_legado] : []))
        .filter((l) => Number(l.latitude) && Number(l.longitude) && Number(l.raio) > 0);
      const valida = item.valida_localizacao === 'S';
      if (!valida && locais.length === 0) { resultado.sem_cerca += 1; continue; }

      const [func] = await query(
        'SELECT id, valida_localizacao FROM funcionarios WHERE empresa_id = ? AND pontomobile_id = ? LIMIT 1',
        [empresaId, item.funcionario_id],
      );
      if (!func) { resultado.nao_encontrados += 1; continue; }

      const [{ total }] = await query(
        "SELECT COUNT(*) AS total FROM cerca_locais WHERE escopo = 'funcionario' AND referencia_id = ?",
        [func.id],
      );
      if (func.valida_localizacao !== null || Number(total) > 0) { resultado.ja_configurados += 1; continue; }

      await query('UPDATE funcionarios SET valida_localizacao = ? WHERE id = ?', [valida ? 1 : 0, func.id]);
      for (const l of locais) {
        await query(
          `INSERT INTO cerca_locais (empresa_id, escopo, referencia_id, descricao, latitude, longitude, raio_metros)
           VALUES (?, 'funcionario', ?, ?, ?, ?, ?)`,
          [empresaId, func.id, l.descricao || 'Importado do Ponto Mobile', l.latitude, l.longitude, Math.round(l.raio)],
        );
      }
      resultado.importados += 1;
    }
  }
  return resultado;
}

/**
 * Redefine a senha do funcionário no app Ponto Mobile (admin). Grava em
 * senha_mobile e, se o funcionário já existe no app, envia na hora; senão
 * vai junto na criação, na próxima sincronização.
 * Retorna true quando a senha já foi aplicada no app.
 */
export async function redefinirSenhaMobile(funcionarioId, senha) {
  await query('UPDATE funcionarios SET senha_mobile = ? WHERE id = ?', [senha, funcionarioId]);
  const [func] = await query('SELECT pontomobile_id FROM funcionarios WHERE id = ? LIMIT 1', [funcionarioId]);
  if (!func?.pontomobile_id) return false;
  await syncFuncionario(funcionarioId, { enviarSenha: true });
  return true;
}

// ── Sincronização em lote de funcionários ────────────────────────────────────

/**
 * @param {(progresso: { total?: number, processados?: number, sincronizados?: number, erros?: object[] }) => void} [onProgress]
 *   Chamado a cada lote processado — usado por iniciarSyncAllFuncionarios para acompanhar o job em background.
 */
export async function syncAllFuncionarios(empresaId, { filialId = null, lotacaoId = null } = {}, onProgress = null) {
  let sql = 'SELECT id, filial_id, lotacao_id FROM funcionarios WHERE empresa_id = ? AND ativo = 1 AND controla_ponto = 1';
  const params = [empresaId];
  if (filialId) {
    sql += ' AND filial_id = ?';
    params.push(filialId);
  }
  if (lotacaoId) {
    sql += ' AND lotacao_id = ?';
    params.push(lotacaoId);
  }
  const funcs = await query(sql, params);
  onProgress?.({ total: funcs.length });

  // Pré-sincroniza filiais em paralelo
  const filialIds = [...new Set(funcs.map((f) => f.filial_id).filter(Boolean))];
  const filialCache = new Map();
  await Promise.allSettled(
    filialIds.map(async (fid) => {
      try { filialCache.set(fid, await syncFilial(fid)); } catch { /* será reportado por funcionário */ }
    })
  );

  // Pré-sincroniza lotações em paralelo
  const lotacaoIds = [...new Set(funcs.map((f) => f.lotacao_id).filter(Boolean))];
  const lotacaoCache = new Map();
  await Promise.allSettled(
    lotacaoIds.map(async (lid) => {
      const mobileEmpresaId = filialCache.get(funcs.find((f) => f.lotacao_id === lid)?.filial_id);
      if (mobileEmpresaId) {
        try { lotacaoCache.set(lid, await syncLotacao(lid, mobileEmpresaId)); } catch { /* idem */ }
      }
    })
  );

  // Sincroniza funcionários em paralelo (lotes de 10 para não sobrecarregar a API mobile)
  let sincronizados = 0;
  const erros = [];
  // Resultado por funcionário (não só a contagem) — pra tela "Sincronizar todos"
  // poder mostrar o mesmo status por linha que o sync individual já mostra,
  // em vez de só um contador agregado de erros sem indicar quem falhou.
  const sucessos = [];
  const CONCURRENCY = 10;

  for (let i = 0; i < funcs.length; i += CONCURRENCY) {
    const lote = funcs.slice(i, i + CONCURRENCY);
    const resultados = await Promise.allSettled(lote.map((f) => syncFuncionario(f.id, {
      mobileEmpresaId: filialCache.get(f.filial_id),
      mobileLotacaoId: f.lotacao_id ? lotacaoCache.get(f.lotacao_id) : null,
    })));
    for (let j = 0; j < lote.length; j++) {
      if (resultados[j].status === 'fulfilled') {
        sincronizados++;
        sucessos.push({ funcionario_id: lote[j].id, pontomobile_id: resultados[j].value });
      } else {
        erros.push({ funcionario_id: lote[j].id, error: resultados[j].reason?.message });
      }
    }
    onProgress?.({ processados: Math.min(i + CONCURRENCY, funcs.length), sincronizados, erros: [...erros], sucessos: [...sucessos] });
  }

  return { sincronizados, erros, sucessos };
}

// ── Job em background da sincronização em lote ───────────────────────────────
// syncAllFuncionarios pode demorar minutos (centenas de funcionários × chamadas
// de rede pra API mobile externa) — rodar isso preso a uma requisição HTTP
// estoura o proxy_read_timeout do nginx antes do Node terminar. Por isso o
// endpoint só dispara o job aqui e retorna na hora; o front consulta o
// progresso separadamente (getSyncJobStatus).
const _syncJobs = new Map(); // jobId → { status, empresaId, total, processados, sincronizados, erros, erroGeral, iniciadoEm, finalizadoEm }
const _JOB_TTL_MS = 60 * 60 * 1000; // limpa jobs concluídos há mais de 1h

export function iniciarSyncAllFuncionarios(empresaId, { filialId = null, lotacaoId = null } = {}) {
  for (const [id, job] of _syncJobs) {
    if (job.empresaId === empresaId && job.status === 'em_andamento') {
      return { jobId: id, jaEmAndamento: true };
    }
  }

  const jobId = crypto.randomBytes(8).toString('hex');
  const job = {
    status: 'em_andamento',
    empresaId,
    total: 0,
    processados: 0,
    sincronizados: 0,
    erros: [],
    sucessos: [],
    erroGeral: null,
    iniciadoEm: Date.now(),
    finalizadoEm: null,
  };
  _syncJobs.set(jobId, job);

  syncAllFuncionarios(empresaId, { filialId, lotacaoId }, (progresso) => Object.assign(job, progresso))
    .then((resultado) => {
      job.status = 'concluido';
      job.sincronizados = resultado.sincronizados;
      job.erros = resultado.erros;
      job.sucessos = resultado.sucessos;
      job.processados = job.total;
      job.finalizadoEm = Date.now();
    })
    .catch((err) => {
      job.status = 'erro';
      job.erroGeral = err.message;
      job.finalizadoEm = Date.now();
    });

  return { jobId, jaEmAndamento: false };
}

export function getSyncJobStatus(jobId, empresaId) {
  const job = _syncJobs.get(jobId);
  if (!job || job.empresaId !== empresaId) return null;

  if (job.finalizadoEm) {
    for (const [id, j] of _syncJobs) {
      if (j.finalizadoEm && Date.now() - j.finalizadoEm > _JOB_TTL_MS) _syncJobs.delete(id);
    }
  }

  return job;
}

// ── Helpers: Detecção e bloqueio de duplicatas ────────────────────────────────

/**
 * Detecta grupos de 2+ batidas próximas (mesma funcionário, até PONTO_DUPLICATA_JANELA_SEG)
 * Retorna Map { grupo_id → [item1, item2, ...] }
 */
function detectarGruposDuplicatas(items, funcMap) {
  const grupos = new Map(); // grupo_id → [item1, item2, ...]
  const processados = new Set();

  for (let i = 0; i < items.length; i++) {
    if (processados.has(i)) continue;

    const item = items[i];
    const funcEntry = funcMap.get(Number(item.funcionario_id));
    if (!funcEntry) continue;

    const grupo = [item];
    const ts1 = new Date(item.marcacao_at).getTime();

    for (let j = i + 1; j < items.length; j++) {
      if (processados.has(j)) continue;
      const item2 = items[j];
      const funcEntry2 = funcMap.get(Number(item2.funcionario_id));
      if (!funcEntry2 || funcEntry2.id !== funcEntry.id) continue;

      const ts2 = new Date(item2.marcacao_at).getTime();
      const diffSeg = Math.abs(ts1 - ts2) / 1000;

      if (diffSeg <= PONTO_DUPLICATA_JANELA_SEG) {
        grupo.push(item2);
        processados.add(j);
      }
    }

    if (grupo.length >= 2) {
      // Gera grupo_id: hash do funcionário + primeiro timestamp do grupo
      const grupoId = crypto
        .createHash('md5')
        .update(`${funcEntry.id}-${Math.min(...grupo.map((i) => new Date(i.marcacao_at).getTime()))}`)
        .digest('hex')
        .substring(0, 12);
      grupos.set(grupoId, grupo);
      processados.add(i);
    }
  }

  return grupos;
}

/**
 * Bloqueia um grupo de duplicatas em marcacoes_bloqueadas
 */
async function bloquearGrupoDuplicatas(empresaId, grupo, grupoId, motivo, funcMap) {
  let bloqueadas = 0;
  for (const item of grupo) {
    try {
      const funcEntry = funcMap.get(Number(item.funcionario_id));
      // marcacao_at vem da API mobile em ISO 8601 (ex.: "...T21:55:24.000000Z"),
      // formato que o MySQL rejeita direto — precisa passar por marcacaoAtToUtc
      // (mesma conversão usada ao inserir em `marcacoes`) antes de gravar.
      const fusoEfetivo = item.fuso != null ? item.fuso : fusoHorarioToNumber(funcEntry?.fusoHorario);
      const dataHoraUtc = marcacaoAtToUtc(item.marcacao_at, fusoEfetivo);
      await query(
        `INSERT INTO marcacoes_bloqueadas
           (empresa_id, funcionario_id, data_hora, tipo, mobile_ref_id, grupo_id, motivo_bloqueio)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          empresaId,
          Number(item.funcionario_id),
          dataHoraUtc,
          item.origem === 'REP' ? 'rep' : 'online',
          Number(item.id),
          grupoId,
          motivo,
        ],
      );
      bloqueadas++;
    } catch (err) {
      console.error(`[bloquearGrupoDuplicatas] Erro ao bloquear item ${item.id}:`, err.message);
    }
  }
  return bloqueadas;
}

// ── Importar Marcações ───────────────────────────────────────────────────────

/**
 * Busca marcações da API mobile no período e monta o mapa mobileFuncionarioId → funcionário
 * local ({ id, nome, fusoHorario }). Compartilhado entre pullMarcacoes e a tela de aprovação.
 */
async function _buscarEMapear(filialId, dataInicio, dataFim, lotacaoId = null, funcionarioId = null) {
  const [fil] = await query(
    'SELECT id, empresa_id, pontomobile_id FROM filiais WHERE id = ? LIMIT 1',
    [filialId],
  );
  if (!fil?.pontomobile_id) throw new Error('Filial não sincronizada com o mobile. Sincronize a filial primeiro.');

  const mobileEmpresaId = fil.pontomobile_id;

  // A API mobile trata data_fim como exclusiva; somamos 1 dia para torná-la inclusiva.
  const dataFimInclusiva = new Date(new Date(dataFim).getTime() + 86400000)
    .toISOString()
    .slice(0, 10);

  const data = await _request(
    'GET',
    `/admin/empresas/${mobileEmpresaId}/marcacoes/between/${dataInicio}/${dataFimInclusiva}`,
  );

  const items = Array.isArray(data) ? data : (data?.data ?? []);

  // Auto-sincroniza funcionários sem pontomobile_id
  if (funcionarioId) {
    const [naoSync] = await query(
      'SELECT id FROM funcionarios WHERE id = ? AND filial_id = ? AND ativo = 1 AND pontomobile_id IS NULL LIMIT 1',
      [funcionarioId, filialId],
    );
    if (naoSync) await syncFuncionario(funcionarioId).catch(() => {});
  } else {
    const naoSincronizados = await query(
      `SELECT id FROM funcionarios WHERE filial_id = ? AND ativo = 1 AND pontomobile_id IS NULL${lotacaoId ? ' AND lotacao_id = ?' : ''}`,
      lotacaoId ? [filialId, lotacaoId] : [filialId],
    );
    if (naoSincronizados.length > 0) {
      const CONCURRENCY = 10;
      for (let i = 0; i < naoSincronizados.length; i += CONCURRENCY) {
        const lote = naoSincronizados.slice(i, i + CONCURRENCY);
        await Promise.allSettled(lote.map((f) => syncFuncionario(f.id)));
      }
    }
  }

  // Mapa mobileFuncionarioId → { id, nome, fusoHorario } (filtra por filial, lotação e/ou funcionário específico)
  const mobileIds = [...new Set(items.map((i) => Number(i.funcionario_id)).filter(Boolean))];
  const funcMap = new Map();
  const conflitos = [];
  if (mobileIds.length) {
    const placeholders = mobileIds.map(() => '?').join(',');
    const conditions = [
      'f.filial_id = ?',
      lotacaoId ? 'f.lotacao_id = ?' : null,
      funcionarioId ? 'f.id = ?' : null,
      `f.pontomobile_id IN (${placeholders})`,
    ].filter(Boolean).join(' AND ');
    const params = [
      filialId,
      ...(lotacaoId ? [lotacaoId] : []),
      ...(funcionarioId ? [funcionarioId] : []),
      ...mobileIds,
    ];
    const funcs = await query(
      `SELECT f.id, f.nome, f.pontomobile_id, m.fuso_horario
         FROM funcionarios f
         LEFT JOIN municipios m ON m.CODMUNICIPIO = f.municipio_id
        WHERE ${conditions}`,
      params,
    );
    // pontomobile_id deveria ser único (é a chave do funcionário no banco do
    // Ponto Mobile), mas dados antigos podem ter dois funcionários locais
    // apontando pro mesmo id (ver guarda em syncFuncionario, que impede isso
    // dali em diante). Preencher o Map às cegas faria o segundo sobrescrever
    // o primeiro, misturando as batidas de duas pessoas diferentes — em vez
    // disso, nenhum dos dois entra no mapa (fica pendente/ignorado) e o
    // conflito é reportado pra aparecer na tela de sincronização.
    const porPontomobileId = new Map();
    for (const f of funcs) {
      const pmId = Number(f.pontomobile_id);
      const lista = porPontomobileId.get(pmId) ?? [];
      lista.push(f);
      porPontomobileId.set(pmId, lista);
    }
    for (const [pmId, lista] of porPontomobileId) {
      if (lista.length > 1) {
        conflitos.push({
          pontomobile_id: pmId,
          funcionarios: lista.map((f) => ({ id: f.id, nome: f.nome })),
        });
        continue;
      }
      const f = lista[0];
      funcMap.set(pmId, { id: f.id, nome: f.nome, fusoHorario: f.fuso_horario });
    }
  }

  return { fil, items, funcMap, conflitos };
}

/**
 * Funcionários ativos da empresa que compartilham o mesmo pontomobile_id —
 * a chave do funcionário no banco do Ponto Mobile, que nunca deveria se
 * repetir. Usado pela tela de sincronização pra alertar e permitir corrigir
 * antes que mais batidas sejam importadas pro cadastro errado.
 */
export async function listarConflitosPontomobileId(empresaId) {
  const rows = await query(
    `SELECT f.id, f.nome, f.cpf, f.pontomobile_id
       FROM funcionarios f
      WHERE f.empresa_id = ? AND f.ativo = 1 AND f.pontomobile_id IS NOT NULL
        AND f.pontomobile_id IN (
          SELECT pontomobile_id FROM funcionarios
           WHERE empresa_id = ? AND ativo = 1 AND pontomobile_id IS NOT NULL
           GROUP BY pontomobile_id HAVING COUNT(*) > 1
        )
      ORDER BY f.pontomobile_id, f.nome`,
    [empresaId, empresaId],
  );

  const porId = new Map();
  for (const r of rows) {
    const lista = porId.get(r.pontomobile_id) ?? [];
    lista.push({ id: r.id, nome: r.nome, cpf: r.cpf });
    porId.set(r.pontomobile_id, lista);
  }
  return [...porId.entries()].map(([pontomobile_id, funcionarios]) => ({ pontomobile_id, funcionarios }));
}

export async function pullMarcacoes(filialId, dataInicio, dataFim, lotacaoId = null, funcionarioId = null, adminFuncionarioId = null) {
  const { fil, items, funcMap, conflitos } = await _buscarEMapear(filialId, dataInicio, dataFim, lotacaoId, funcionarioId);
  const empresa = await query('SELECT aprovacao_mobile_ativa, aprovacao_mobile_automatica FROM empresas WHERE id = ?', [fil.empresa_id]);
  const aprovacaoAtiva = Number(empresa[0]?.aprovacao_mobile_ativa) === 1;
  // Só avalia aprovação automática se houver um admin disparando o pull (atribuído como avaliador no Ponto Mobile).
  const aprovacaoAutomatica = aprovacaoAtiva && Number(empresa[0]?.aprovacao_mobile_automatica) === 1 && !!adminFuncionarioId;
  const candidatosAutoAprovacao = [];
  const cacheEspelho = new Map();

  // A API mobile trata data_fim como exclusiva; somamos 1 dia para torná-la inclusiva
  // (necessário aqui de novo só para o cálculo de bloqueados abaixo).
  const dataFimInclusiva = new Date(new Date(dataFim).getTime() + 86400000)
    .toISOString()
    .slice(0, 10);

  // Busca dias bloqueados para todos os funcionários locais no período.
  // Usa a mesma janela noturna de 5h do sistema: o dia de referência de uma batida
  // é DATE(data_hora_utc - 5h), então consultamos com uma margem de 1 dia extra.
  const localFuncIds = [...funcMap.values()].map((f) => f.id);
  const bloqueados = new Set(); // "funcionario_id-YYYY-MM-DD"
  if (localFuncIds.length > 0) {
    const ph = localFuncIds.map(() => '?').join(',');
    const diasBloq = await query(
      `SELECT funcionario_id, DATE_FORMAT(data, '%Y-%m-%d') AS data
         FROM marcacoes_dia_bloqueado
        WHERE funcionario_id IN (${ph})
          AND data BETWEEN DATE_SUB(?, INTERVAL 1 DAY) AND DATE_ADD(?, INTERVAL 1 DAY)`,
      [...localFuncIds, dataInicio, dataFimInclusiva],
    );
    for (const d of diasBloq) bloqueados.add(`${d.funcionario_id}-${d.data}`);
  }

  // Detecta grupos de duplicatas antes de processar
  const gruposDuplicatas = detectarGruposDuplicatas(items, funcMap);
  const itensEmGrupo = new Set();
  for (const grupo of gruposDuplicatas.values()) {
    for (const item of grupo) {
      itensEmGrupo.add(Number(item.id));
    }
  }

  let importados = 0;
  let ignorados = 0;
  let bloqueados_count = 0;
  let duplicatas_bloqueadas = 0;
  const erros = [];

  // Bloqueia todos os grupos de duplicatas
  for (const [grupoId, grupo] of gruposDuplicatas) {
    const horariosStr = grupo
      .map((i) => {
        const d = new Date(i.marcacao_at);
        return d.toTimeString().substring(0, 8);
      })
      .join(', ');
    const motivo = `Grupo de duplicatas: ${horariosStr}`;
    const nBloqueadas = await bloquearGrupoDuplicatas(fil.empresa_id, grupo, grupoId, motivo, funcMap);
    duplicatas_bloqueadas += nBloqueadas;
  }

  for (const item of items) {
    try {
      // Ignora items que foram bloqueados como parte de um grupo
      if (itensEmGrupo.has(Number(item.id))) continue;

      const mobileRefId = Number(item.id);
      const mobileFuncId = Number(item.funcionario_id);
      const funcEntry = funcMap.get(mobileFuncId);

      if (!funcEntry) {
        ignorados++;
        continue;
      }

      // Com o parâmetro de aprovação ligado, só entram batidas já confirmadas ('C');
      // pendentes ('A') ficam de fora, exceto quando a aprovação automática está
      // ligada — nesse caso são avaliadas (cerca + tolerância) em lote logo abaixo.
      // Negadas ('N') nunca são aprovadas automaticamente.
      if (aprovacaoAtiva && item.status !== 'C') {
        if (aprovacaoAutomatica && item.status === 'A') {
          candidatosAutoAprovacao.push({ item, funcEntry });
        } else {
          ignorados++;
        }
        continue;
      }

      const localFuncId = funcEntry.id;
      // Usa fuso da API mobile se disponível; caso contrário usa o fuso configurado no município do funcionário
      const fusoEfetivo = item.fuso != null ? item.fuso : fusoHorarioToNumber(funcEntry.fusoHorario);
      const dataHoraUtc = marcacaoAtToUtc(item.marcacao_at, fusoEfetivo);
      const tipo = item.origem === 'REP' ? 'rep' : 'online';

      const diaRef = _diaReferencia(dataHoraUtc, funcEntry.fusoHorario);
      if (bloqueados.has(`${localFuncId}-${diaRef}`)) {
        bloqueados_count++;
        continue;
      }

      const result = await _inserirMarcacaoMobile({
        funcionarioId: localFuncId,
        dataHoraUtc,
        tipo,
        observacao: item.observacao,
        mobileRefId,
      });
      if (result.affectedRows > 0) importados++;
      else ignorados++;
    } catch (e) {
      erros.push({ id: item.id, error: e.message });
    }
  }

  // Avalia os candidatos a aprovação automática (cerca eletrônica + tolerância do
  // turno) e aprova em lote, reutilizando decidirMarcacoesMobile (grava local e
  // confirma no Ponto Mobile na mesma ordem já usada na aprovação manual).
  let autoAprovados = 0;
  if (candidatosAutoAprovacao.length > 0) {
    const aprovar = [];
    for (const { item, funcEntry } of candidatosAutoAprovacao) {
      try {
        const fusoEfetivo = item.fuso != null ? item.fuso : fusoHorarioToNumber(funcEntry.fusoHorario);
        const dataHoraUtc = marcacaoAtToUtc(item.marcacao_at, fusoEfetivo);
        const avaliacao = await avaliarBatidaAutomatica({
          empresaId: fil.empresa_id,
          funcionarioId: funcEntry.id,
          dataHoraUtc,
          fusoHoras: fusoEfetivo,
          latitude: item.loc_latitude,
          longitude: item.loc_longitude,
        }, cacheEspelho);
        if (avaliacao.aprovado) {
          aprovar.push({
            mobile_id: Number(item.id),
            funcionario_id: funcEntry.id,
            data_hora_utc: dataHoraUtc,
            observacao: item.observacao,
          });
        } else {
          ignorados++;
        }
      } catch (e) {
        erros.push({ id: item.id, error: e.message });
      }
    }
    if (aprovar.length > 0) {
      const resultado = await decidirMarcacoesMobile({
        itens: aprovar,
        status: 'C',
        adminFuncionarioId,
        empresaId: fil.empresa_id,
      });
      autoAprovados = resultado.processados;
      importados += resultado.processados;
      ignorados += aprovar.length - resultado.processados;
      erros.push(...resultado.erros);
    }
  }

  if (erros.length > 0) {
    console.error(`[pullMarcacoes] ${erros.length} erro(s). Primeiro:`, erros[0]);
  }

  return {
    importados,
    ignorados,
    bloqueados: bloqueados_count,
    duplicatas_bloqueadas,
    erros,
    conflitos_pontomobile_id: conflitos,
    auto_aprovados: autoAprovados,
  };
}

/**
 * Dia de referência de uma batida (mesma fórmula usada na ficha/espelho):
 * DATE(CONVERT_TZ(DATE_SUB(data_hora_utc, INTERVAL 5 HOUR), '+00:00', tzOffset)).
 * Usa o fuso do funcionário (município), não o `fuso` que a API mobile manda no item.
 */
function _diaReferencia(dataHoraUtc, fusoHorarioFuncionario) {
  const utcMs = new Date(dataHoraUtc.replace(' ', 'T') + 'Z').getTime();
  const fusoNum = fusoHorarioToNumber(fusoHorarioFuncionario);
  const localMs = utcMs + fusoNum * 3600000;
  return new Date(localMs - 5 * 3600000).toISOString().slice(0, 10);
}

/**
 * Deduplicata por mobile_ref_id (UNIQUE INDEX) e também por (funcionario_id, data_hora):
 * evita reimportar batidas cujo registro original foi deletado e substituído por
 * correção manual (que fica com mobile_ref_id = NULL e não seria bloqueada pelo índice).
 */
async function _inserirMarcacaoMobile({ funcionarioId, dataHoraUtc, tipo, observacao, mobileRefId }) {
  return query(
    `INSERT IGNORE INTO marcacoes
       (funcionario_id, data_hora, tipo, motivo_edicao, original, mobile_ref_id)
     SELECT ?, ?, ?, ?, 0, ?
     FROM DUAL
     WHERE NOT EXISTS (
       SELECT 1 FROM marcacoes WHERE funcionario_id = ? AND data_hora = ?
     )`,
    [funcionarioId, dataHoraUtc, tipo, observacao || null, mobileRefId, funcionarioId, dataHoraUtc],
  );
}

// ── Aprovação de batidas do app mobile ────────────────────────────────────────

/**
 * Lista batidas do app mobile aguardando aprovação (status 'A' na API PontoMobile) num
 * período/filial, já mapeadas para o funcionário local e com URL de foto pronta pra exibir.
 */
export async function listarPendentesAprovacao(filialId, dataInicio, dataFim, lotacaoId = null, funcionarioId = null) {
  const { items, funcMap } = await _buscarEMapear(filialId, dataInicio, dataFim, lotacaoId, funcionarioId);

  return items
    .filter((i) => i.status === 'A' && funcMap.has(Number(i.funcionario_id)))
    .map((i) => {
      const funcEntry = funcMap.get(Number(i.funcionario_id));
      const fusoEfetivo = i.fuso != null ? i.fuso : fusoHorarioToNumber(funcEntry.fusoHorario);
      return {
        mobile_id: Number(i.id),
        funcionario_id: funcEntry.id,
        funcionario_nome: funcEntry.nome,
        turno: i.turno,
        tipo: i.tipo,
        observacao: i.observacao,
        latitude: i.loc_latitude,
        longitude: i.loc_longitude,
        foto_url: i.foto ? `${BASE_URL}/storage/${i.foto}` : null,
        data_hora_utc: marcacaoAtToUtc(i.marcacao_at, fusoEfetivo),
      };
    })
    .sort((a, b) => a.data_hora_utc.localeCompare(b.data_hora_utc));
}

/**
 * Igual a listarPendentesAprovacao, mas sem filtrar por status — inclui também
 * as já aprovadas ('C') e negadas ('N'). Hoje, assim que uma batida é decidida
 * ela some da tela de pendentes; esta função existe pra dar um jeito de olhar
 * de novo a foto/localização de uma batida já processada (ex.: conferir se a
 * foto bate com o funcionário certo quando se desconfia de uma batida caindo
 * no cadastro errado).
 */
export async function listarHistoricoAprovacao(filialId, dataInicio, dataFim, lotacaoId = null, funcionarioId = null) {
  const { items, funcMap } = await _buscarEMapear(filialId, dataInicio, dataFim, lotacaoId, funcionarioId);

  return items
    .filter((i) => funcMap.has(Number(i.funcionario_id)))
    .map((i) => {
      const funcEntry = funcMap.get(Number(i.funcionario_id));
      const fusoEfetivo = i.fuso != null ? i.fuso : fusoHorarioToNumber(funcEntry.fusoHorario);
      return {
        mobile_id: Number(i.id),
        funcionario_id: funcEntry.id,
        funcionario_nome: funcEntry.nome,
        turno: i.turno,
        tipo: i.tipo,
        status: i.status,
        observacao: i.observacao,
        latitude: i.loc_latitude,
        longitude: i.loc_longitude,
        foto_url: i.foto ? `${BASE_URL}/storage/${i.foto}` : null,
        data_hora_utc: marcacaoAtToUtc(i.marcacao_at, fusoEfetivo),
      };
    })
    .sort((a, b) => a.data_hora_utc.localeCompare(b.data_hora_utc));
}

const ERROS_DE_LOCK = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);

/** Repete a operação quando o MySQL aborta por deadlock/espera de lock (até 3 tentativas). */
async function _comRetentativaDeLock(fn, tentativas = 3) {
  for (let n = 1; ; n++) {
    try {
      return await fn();
    } catch (e) {
      if (!ERROS_DE_LOCK.has(e?.code) || n >= tentativas) throw e;
      await new Promise((r) => setTimeout(r, 100 * n + Math.floor(Math.random() * 100)));
    }
  }
}

/**
 * Traduz a falha de uma batida em algo que o próprio usuário consiga resolver,
 * sem detalhe técnico (o erro original fica no log do servidor).
 */
function _mensagemErroDecisao(e, status) {
  const acao = status === 'C' ? 'aprovar' : 'negar';
  const msg = String(e?.message ?? '');
  if (ERROS_DE_LOCK.has(e?.code) || /deadlock|lock wait timeout/i.test(msg)) {
    return `O sistema estava ocupado gravando outras batidas deste funcionário. Clique em ${acao} novamente nesta batida.`;
  }
  if (/^O dia .* está bloqueado/.test(msg)) return msg;
  const mobile = msg.match(/^Mobile API (\d+)/);
  if (mobile) {
    const code = Number(mobile[1]);
    if (code === 404) return 'Esta batida não foi encontrada no Ponto Mobile — pode ter sido excluída ou já decidida por outra pessoa. Atualize a lista.';
    if (code === 429) return `O Ponto Mobile recebeu muitas solicitações ao mesmo tempo. Aguarde um minuto e clique em ${acao} novamente.`;
    if (code >= 500) return `O Ponto Mobile está indisponível no momento. Tente ${acao} novamente em alguns minutos.`;
    return `O Ponto Mobile recusou a operação. Tente ${acao} novamente; se persistir, contate o suporte.`;
  }
  if (/fetch failed|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|network/i.test(msg)) {
    return `Não foi possível comunicar com o Ponto Mobile. Verifique a conexão e tente ${acao} novamente.`;
  }
  return `Não foi possível ${acao} esta batida. Tente novamente; se persistir, contate o suporte.`;
}

/**
 * Aprova ('C') ou nega ('N') uma ou mais batidas pendentes: atualiza o status na API
 * PontoMobile (mesmo endpoint usado pelo Delphi) e, se aprovada, insere em marcacoes.
 */
export async function decidirMarcacoesMobile({ itens, status, adminFuncionarioId, empresaId }) {
  const avaliadorId = await _resolverAvaliadorId(adminFuncionarioId, 'aprovar/negar batidas');

  const bloqueados = new Set();
  if (empresaId) {
    const funcIds = [...new Set(itens.map((i) => i.funcionario_id))];
    if (funcIds.length > 0) {
      const ph = funcIds.map(() => '?').join(',');
      const diasBloq = await query(
        `SELECT funcionario_id, DATE_FORMAT(data, '%Y-%m-%d') AS data
           FROM marcacoes_dia_bloqueado WHERE funcionario_id IN (${ph})`,
        funcIds,
      );
      for (const d of diasBloq) bloqueados.add(`${d.funcionario_id}-${d.data}`);
    }
  }

  const funcFusos = new Map();
  const funcIdsUnicos = [...new Set(itens.map((i) => i.funcionario_id))];
  if (funcIdsUnicos.length > 0) {
    const ph = funcIdsUnicos.map(() => '?').join(',');
    const rows = await query(
      `SELECT f.id, m.fuso_horario FROM funcionarios f LEFT JOIN municipios m ON m.CODMUNICIPIO = f.municipio_id WHERE f.id IN (${ph})`,
      funcIdsUnicos,
    );
    for (const r of rows) funcFusos.set(r.id, r.fuso_horario);
  }

  let processados = 0;
  const erros = [];

  // Batidas do MESMO funcionário são processadas uma de cada vez: inserir
  // várias dele em paralelo fazia o MySQL travar a mesma faixa do índice
  // (funcionario_id, data_hora) em transações concorrentes e abortar com
  // "Deadlock found when trying to get lock" — por isso aprovar uma por uma
  // funcionava e "Aprovar selecionados" não. Funcionários diferentes seguem
  // em paralelo, pra lotes grandes não estourarem o timeout do proxy (nginx).
  const porFuncionario = new Map();
  for (const item of itens) {
    const lista = porFuncionario.get(item.funcionario_id) ?? [];
    lista.push(item);
    porFuncionario.set(item.funcionario_id, lista);
  }
  const filas = [...porFuncionario.values()];
  const CONCURRENCY = 10;

  const decidirItem = async (item) => {
    if (status === 'C') {
      const diaRef = _diaReferencia(item.data_hora_utc, funcFusos.get(item.funcionario_id));
      if (bloqueados.has(`${item.funcionario_id}-${diaRef}`)) {
        throw new Error(`O dia ${diaRef.split('-').reverse().join('/')} está bloqueado para edição na ficha de ponto. Desbloqueie o dia e aprove esta batida novamente.`);
      }
      // Grava local ANTES de confirmar no mobile: se a gravação falhar, a
      // batida continua pendente lá e basta aprovar de novo (o insert é
      // idempotente). Na ordem inversa ela ficava aprovada no mobile sem
      // entrar na ficha.
      await _comRetentativaDeLock(() => _inserirMarcacaoMobile({
        funcionarioId: item.funcionario_id,
        dataHoraUtc: item.data_hora_utc,
        tipo: 'online',
        observacao: item.observacao,
        mobileRefId: item.mobile_id,
      }));
    }
    await _request('PUT', `/admin/marcacoes/${item.mobile_id}/status`, { status, avaliador_id: avaliadorId });
  };

  for (let i = 0; i < filas.length; i += CONCURRENCY) {
    const grupo = filas.slice(i, i + CONCURRENCY);
    await Promise.all(grupo.map(async (fila) => {
      for (const item of fila) {
        try {
          await decidirItem(item);
          processados++;
        } catch (e) {
          console.error(`[decidirMarcacoesMobile] mobile_id=${item.mobile_id}:`, e.message);
          erros.push({ mobile_id: item.mobile_id, error: _mensagemErroDecisao(e, status) });
        }
      }
    }));
  }

  return { processados, erros };
}

/**
 * Desfaz uma decisão já tomada (aprovar/negar), devolvendo a batida para
 * pendente ('A') no Ponto Mobile. Se ela estava aprovada ('C'), também remove
 * a marcação correspondente que havia sido gravada em `marcacoes` — localizada
 * por mobile_ref_id, o mesmo vínculo usado para evitar reimportação duplicada.
 * Negada ('N') nunca teve gravação local, então só reabre no mobile.
 */
export async function desfazerDecisaoMobile({ mobileId, funcionarioId, statusAtual, adminFuncionarioId }) {
  if (statusAtual === 'A') throw new Error('Esta batida já está pendente de aprovação.');

  const avaliadorId = await _resolverAvaliadorId(adminFuncionarioId, 'desfazer decisões de batidas');

  let localRemovida = false;
  if (statusAtual === 'C') {
    const result = await _comRetentativaDeLock(() => query(
      'DELETE FROM marcacoes WHERE funcionario_id = ? AND mobile_ref_id = ?',
      [funcionarioId, mobileId],
    ));
    localRemovida = result.affectedRows > 0;
  }

  await _request('PUT', `/admin/marcacoes/${mobileId}/status`, { status: 'A', avaliador_id: avaliadorId });
  return { ok: true, localRemovida };
}

// ── Gestão de batidas bloqueadas ──────────────────────────────────────────────

export async function listarBloqueadas(empresaId, funcionarioId = null) {
  let sql = `
    SELECT
      b.id, b.funcionario_id, b.data_hora, b.tipo, b.mobile_ref_id,
      b.grupo_id, b.motivo_bloqueio, b.desbloqueado_por, b.desbloqueado_em,
      f.nome AS funcionario_nome
    FROM marcacoes_bloqueadas b
    JOIN funcionarios f ON f.id = b.funcionario_id
    WHERE b.empresa_id = ? AND b.desbloqueado_em IS NULL
  `;
  const params = [empresaId];

  if (funcionarioId) {
    sql += ' AND b.funcionario_id = ?';
    params.push(funcionarioId);
  }

  sql += ' ORDER BY b.grupo_id DESC, b.data_hora ASC';
  return query(sql, params);
}

export async function desbloquearBloqueada(id, usuarioId) {
  const [bloqueada] = await query(
    'SELECT * FROM marcacoes_bloqueadas WHERE id = ?',
    [id],
  );
  if (!bloqueada) throw new Error('Batida bloqueada não encontrada');

  // Move para marcacoes
  await query(
    `INSERT INTO marcacoes (funcionario_id, data_hora, tipo, motivo_edicao, original, mobile_ref_id)
     VALUES (?, ?, ?, ?, 0, ?)`,
    [bloqueada.funcionario_id, bloqueada.data_hora, bloqueada.tipo, null, bloqueada.mobile_ref_id],
  );

  // Marca como desbloqueada
  await query(
    'UPDATE marcacoes_bloqueadas SET desbloqueado_por = ?, desbloqueado_em = NOW() WHERE id = ?',
    [usuarioId, id],
  );

  return { bloqueada, movida: true };
}

// ── Aprovação de ocorrências do app mobile ────────────────────────────────────
//
// Diferente das batidas (aprovar = só muda o status e copia pra `marcacoes`),
// uma ocorrência do app só traz um rótulo livre (`motivo_id` → texto) e uma
// justificativa — não tem tipo_ocorrencia_id/tipo_hora daqui, que são
// obrigatórios pra criar uma ocorrência local (ver POST /ocorrencias). Por
// isso aprovar exige o admin classificar (escolher o Tipo de Ocorrência e
// confirmar turno/tipo de hora) antes: só então vira um lançamento real,
// e o status no mobile muda pra 'C' junto.

/**
 * Pagina `/admin/motivos` (não filtra por empresa) e devolve só os da empresa
 * pedida — usado pra traduzir `motivo_id` num rótulo legível na tela de
 * aprovação. Mesmo estilo de paginação de `_buscarEmpresaPorCnpj`.
 */
async function _buscarMotivosDaEmpresa(mobileEmpresaId) {
  const resultado = [];
  let path = '/admin/motivos';
  while (path) {
    const res = await _request('GET', path);
    const pageItems = res.data ?? [];
    resultado.push(...pageItems.filter((m) => Number(m.empresa_id) === Number(mobileEmpresaId)));
    path = res.next_page_url ? res.next_page_url.replace(`${BASE_URL}/api/v1`, '') : null;
  }
  return resultado;
}

/**
 * Mapa mobileFuncionarioId → { id, nome } dos funcionários locais da filial
 * (e, opcionalmente, lotação/funcionário específico). Mesma guarda de
 * pontomobile_id duplicado usada em `_buscarEMapear` — funcionário com id
 * ambíguo fica fora do mapa (a ocorrência dele não aparece até corrigir).
 */
async function _mapaFuncionariosPorMobileId(filialId, lotacaoId, funcionarioId) {
  const conditions = ['f.filial_id = ?', 'f.ativo = 1', 'f.pontomobile_id IS NOT NULL'];
  const params = [filialId];
  if (lotacaoId) { conditions.push('f.lotacao_id = ?'); params.push(lotacaoId); }
  if (funcionarioId) { conditions.push('f.id = ?'); params.push(funcionarioId); }
  const rows = await query(
    `SELECT f.id, f.nome, f.pontomobile_id FROM funcionarios f WHERE ${conditions.join(' AND ')}`,
    params,
  );

  const porPontomobileId = new Map();
  for (const r of rows) {
    const pmId = Number(r.pontomobile_id);
    const lista = porPontomobileId.get(pmId) ?? [];
    lista.push(r);
    porPontomobileId.set(pmId, lista);
  }
  const mapa = new Map();
  for (const [pmId, lista] of porPontomobileId) {
    if (lista.length > 1) continue; // conflito — já reportado na tela de sincronização
    mapa.set(pmId, { id: lista[0].id, nome: lista[0].nome });
  }
  return mapa;
}

/**
 * Lista ocorrências do app mobile aguardando aprovação (status 'A') numa
 * filial, já mapeadas pro funcionário local e com o rótulo do motivo.
 */
export async function listarOcorrenciasPendentes(filialId, lotacaoId = null, funcionarioId = null) {
  const [fil] = await query(
    'SELECT id, pontomobile_id FROM filiais WHERE id = ? LIMIT 1',
    [filialId],
  );
  if (!fil?.pontomobile_id) throw new Error('Filial não sincronizada com o mobile. Sincronize a filial primeiro.');

  const data = await _request('GET', `/admin/empresas/${fil.pontomobile_id}/ocorrencias/after/0`);
  const items = Array.isArray(data) ? data : (data?.data ?? []);

  const [funcMap, motivos] = await Promise.all([
    _mapaFuncionariosPorMobileId(filialId, lotacaoId, funcionarioId),
    _buscarMotivosDaEmpresa(fil.pontomobile_id),
  ]);
  const motivoLabel = new Map(motivos.map((m) => [Number(m.id), m.descricao]));

  return items
    .filter((i) => i.status === 'A' && funcMap.has(Number(i.funcionario_id)))
    .map((i) => {
      const func = funcMap.get(Number(i.funcionario_id));
      return {
        mobile_id: Number(i.id),
        funcionario_id: func.id,
        funcionario_nome: func.nome,
        data_inicio: String(i.data_inicio).slice(0, 10),
        data_fim: String(i.data_fim).slice(0, 10),
        turno: TURNO_MOBILE_PARA_LOCAL[i.turno] ?? 'integral',
        motivo_label: i.motivo_id != null ? (motivoLabel.get(Number(i.motivo_id)) ?? `Motivo #${i.motivo_id}`) : null,
        justificativa: i.justificativa ?? null,
        horas_app: i.horas != null ? Number(i.horas) : null,
        tem_anexo: !!i.arquivo,
        criada_em: i.created_at ?? null,
      };
    })
    .sort((a, b) => a.data_inicio.localeCompare(b.data_inicio));
}

/**
 * Baixa o anexo de uma ocorrência (armazenado no disco 'local', privado, da
 * API PHP — por isso só dá pra buscar autenticado por aqui e repassar pro
 * navegador, diferente da foto de batida que é servida direto do storage
 * público do mobile).
 */
export async function baixarAnexoOcorrenciaMobile(mobileId) {
  if (!BASE_URL) throw new Error('PONTOMOBILE_URL não configurada.');
  const token = await _getToken();
  const res = await fetch(`${BASE_URL}/api/v1/admin/ocorrencias/${mobileId}/file`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Não foi possível baixar o anexo (HTTP ${res.status}).`);
  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  const buffer = Buffer.from(await res.arrayBuffer());
  return { buffer, contentType };
}

/**
 * Resolve o pontomobile_id do admin que está decidindo — mesma lógica usada
 * em `decidirMarcacoesMobile` (a API mobile exige `avaliador_id`).
 */
async function _resolverAvaliadorId(adminFuncionarioId, acao) {
  let [{ pontomobile_id: avaliadorId } = {}] = await query(
    'SELECT pontomobile_id FROM funcionarios WHERE id = ?',
    [adminFuncionarioId],
  );
  if (!avaliadorId) {
    try {
      avaliadorId = await syncFuncionario(adminFuncionarioId);
    } catch (e) {
      throw new Error(
        `Seu usuário precisa estar sincronizado com o Ponto Mobile para ${acao} (${e.message}). ` +
        `Sincronize-se em "Ponto Mobile" → Funcionários.`,
      );
    }
  }
  return avaliadorId;
}

/**
 * Aprova uma ocorrência pendente do app: cria o lançamento local (com a
 * classificação escolhida pelo admin) e só então marca 'C' no mobile. Se o
 * lançamento local falhar (ex.: conflito com outra ocorrência do período),
 * o status no mobile não muda — fica pendente pra tentar de novo.
 */
export async function aprovarOcorrenciaMobile({
  mobileId, funcionarioId, dataInicio, dataFim,
  tipoOcorrenciaId, turno, tipoHora, quantidadeHoras, informativa, descricao,
  adminFuncionarioId,
}) {
  const avaliadorId = await _resolverAvaliadorId(adminFuncionarioId, 'aprovar ocorrências');

  const conflito = await OcorrenciaRepository.existeConflito(funcionarioId, dataInicio, dataFim, turno);
  if (conflito) {
    throw new Error('Já existe uma ocorrência lançada que colide com esse período para este funcionário — ajuste antes de aprovar.');
  }

  const result = await query(
    `INSERT INTO ocorrencias
       (funcionario_id, data_inicio, data_fim, tipo, tipo_ocorrencia_id,
        turno, tipo_hora, quantidade_horas, informativa, descricao, lancado_por)
     VALUES (?, ?, ?, 'outros', ?, ?, ?, ?, ?, ?, ?)`,
    [
      funcionarioId, dataInicio, dataFim, tipoOcorrenciaId, turno, tipoHora,
      quantidadeHoras ?? null, informativa ? 1 : 0, descricao?.trim() || null, adminFuncionarioId,
    ],
  );

  await _request('PUT', `/admin/ocorrencias/${mobileId}/status`, { status: 'C', avaliador_id: avaliadorId });

  return { ocorrenciaId: result.insertId };
}

/** Nega uma ocorrência pendente do app — não cria nada localmente. */
export async function negarOcorrenciaMobile({ mobileId, adminFuncionarioId }) {
  const avaliadorId = await _resolverAvaliadorId(adminFuncionarioId, 'negar ocorrências');
  await _request('PUT', `/admin/ocorrencias/${mobileId}/status`, { status: 'N', avaliador_id: avaliadorId });
}

// ── Status da configuração ───────────────────────────────────────────────────

/**
 * Assina um arquivo em PKCS#7 (CAdES, conteúdo embutido) com o certificado da
 * Sirrus — rota /admin/assinatura/assinar-pkcs7 da API do Ponto Mobile, a
 * mesma usada pelo legado. Devolve o .p7s.
 */
export async function assinarPkcs7(conteudo, nomeArquivo) {
  if (!BASE_URL) throw new Error('PONTOMOBILE_URL não configurada.');
  const token = await _getToken();
  const form = new FormData();
  form.append('file', new Blob([conteudo]), nomeArquivo);
  const res = await fetch(`${BASE_URL}/api/v1/admin/assinatura/assinar-pkcs7`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    body: form,
  });
  if (!res.ok) {
    const texto = await res.text();
    throw new Error(`Assinatura falhou (${res.status}): ${texto.slice(0, 200)}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

export function isMobileConfigured() {
  return !!(BASE_URL && process.env.PONTOMOBILE_CPF && process.env.PONTOMOBILE_SENHA);
}
