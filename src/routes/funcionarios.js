import { authenticate, authorize, empresaScope } from '../middlewares/auth.js';
import { query } from '../config/database.js';
import { FuncionarioRepository } from '../repositories/funcionarioRepository.js';
import { UsuarioRepository } from '../repositories/usuarioRepository.js';
import { AuthService, motivoSenhaFraca } from '../services/authService.js';
import { cpfValido, onlyCpfDigits, pisValido } from '../utils/cpf.js';
import { parsePagination, paginatedResponse, successResponse } from '../utils/helpers.js';
import { auditar } from '../services/auditService.js';
import { MSG_INATIVAR_PROPRIO_USUARIO } from '../config/constants.js';
import { RelogioSyncRepository } from '../repositories/relogioSyncRepository.js';
import { RelogioMarcacaoRepository } from '../repositories/relogioMarcacaoRepository.js';
import { gerarModeloFuncionarios, importarFuncionarios } from '../services/importFuncionariosService.js';

const createSchema = {
  body: {
    type: 'object',
    required: ['nome', 'email', 'cpf', 'password'],
    properties: {
      nome: { type: 'string', minLength: 3 },
      email: { type: 'string', format: 'email' },
      cpf: { type: 'string', minLength: 11 },
      telefone: { type: 'string' },
      cargo: { type: 'string' },
      matricula: { type: 'string' },
      data_admissao: { type: ['string', 'null'], format: 'date' },
      data_nascimento: { type: ['string', 'null'], format: 'date' },
      pis: { type: 'string' },
      rg: { type: ['string', 'null'], maxLength: 30 },
      filial_id: { type: 'integer' },
      departamento_id: { type: 'integer' },
      turno_id: { type: 'integer' },
      /** A partir de quando este turno vale pro cálculo da ficha (default: data_admissao, ou hoje). */
      turno_vigencia_inicio: { type: ['string', 'null'], format: 'date' },
      lotacao_id: { type: 'integer' },
      gestor_id: { type: 'integer' },
      role: { type: 'string', enum: ['admin', 'gestor', 'funcionario'] },
      usa_escala: { type: 'integer', minimum: 0, maximum: 1 },
      usa_banco_horas: { type: 'integer', minimum: 0, maximum: 1 },
      controla_ponto: { type: 'integer', minimum: 0, maximum: 1 },
      usa_mobile: { type: 'integer', minimum: 0, maximum: 1 },
      admin_ponto_mobile: { type: 'integer', minimum: 0, maximum: 1 },
      password: { type: 'string', minLength: 6 },
      cep: { type: 'string' },
      logradouro: { type: 'string' },
      numero: { type: 'string' },
      complemento: { type: 'string' },
      bairro: { type: 'string' },
      cidade: { type: 'string' },
      estado: { type: 'string', maxLength: 2 },
      municipio_id: { type: 'integer' },
    },
  },
};

const updateSchema = {
  body: {
    type: 'object',
    properties: {
      nome: { type: 'string', minLength: 3 },
      email: { type: 'string', format: 'email' },
      cpf: { type: 'string' },
      telefone: { type: ['string', 'null'] },
      cargo: { type: ['string', 'null'] },
      matricula: { type: ['string', 'null'] },
      pis: { type: ['string', 'null'] },
      rg: { type: ['string', 'null'], maxLength: 30 },
      data_admissao: { type: ['string', 'null'], format: 'date' },
      data_nascimento: { type: ['string', 'null'], format: 'date' },
      filial_id: { type: ['integer', 'null'] },
      departamento_id: { type: ['integer', 'null'] },
      turno_id: { type: ['integer', 'null'] },
      /** A partir de quando este turno vale pro cálculo da ficha (default: hoje). */
      turno_vigencia_inicio: { type: ['string', 'null'], format: 'date' },
      lotacao_id: { type: ['integer', 'null'] },
      gestor_id: { type: ['integer', 'null'] },
      role: { type: 'string', enum: ['admin', 'gestor', 'funcionario'] },
      usa_escala: { type: 'integer', minimum: 0, maximum: 1 },
      usa_banco_horas: { type: 'integer', minimum: 0, maximum: 1 },
      controla_ponto: { type: 'integer', minimum: 0, maximum: 1 },
      usa_mobile: { type: 'integer', minimum: 0, maximum: 1 },
      admin_ponto_mobile: { type: 'integer', minimum: 0, maximum: 1 },
      ativo: { type: 'integer', minimum: 0, maximum: 1 },
      central_ativa: { type: 'integer', minimum: 0, maximum: 1 },
      permitir_geo: { type: 'integer', minimum: 0, maximum: 1 },
      permitir_foto: { type: 'integer', minimum: 0, maximum: 1 },
      permitir_ajuste_ponto: { type: 'integer', minimum: 0, maximum: 1 },
      cep: { type: ['string', 'null'] },
      logradouro: { type: ['string', 'null'] },
      numero: { type: ['string', 'null'] },
      complemento: { type: ['string', 'null'] },
      bairro: { type: ['string', 'null'] },
      cidade: { type: ['string', 'null'] },
      estado: { type: ['string', 'null'], maxLength: 2 },
      municipio_id: { type: ['integer', 'null'] },
      password: { type: 'string', minLength: 6 },
    },
  },
};

/**
 * Regras do cadastro que o JSON schema não cobre. `anterior` é o funcionário
 * atual na edição (null na criação): CPF/PIS só são checados quando mudam —
 * há cadastros antigos com documento inválido que não podem travar a edição
 * de outros campos — e Filial/Turno só quando vêm no corpo (o PUT também é
 * usado para mudanças parciais, ex.: só `ativo`).
 * Retorna a mensagem de erro ou null.
 */
function validarFuncionario(dados, anterior = null) {
  const criando = anterior === null;
  const cpfFinal = dados.cpf !== undefined ? onlyCpfDigits(dados.cpf) : onlyCpfDigits(anterior?.cpf);

  if (dados.cpf !== undefined && (criando || cpfFinal !== onlyCpfDigits(anterior.cpf)) && !cpfValido(cpfFinal)) {
    return 'CPF inválido. Confira os dígitos.';
  }

  const pis = dados.pis ? String(dados.pis).trim() : '';
  if (pis && (criando || pis !== String(anterior.pis ?? '').trim()) && !pisValido(pis, cpfFinal)) {
    return 'PIS inválido. Informe um PIS/PASEP válido ou o CPF do funcionário.';
  }

  if (dados.data_nascimento) {
    const hoje = new Date().toISOString().slice(0, 10);
    if (dados.data_nascimento >= hoje) return 'A data de nascimento precisa estar no passado.';
    if (dados.data_nascimento < '1900-01-01') return 'Data de nascimento inválida.';
  }

  if ((criando || 'filial_id' in dados) && !dados.filial_id) {
    return 'Selecione a filial do funcionário.';
  }

  const controlaPonto = 'controla_ponto' in dados ? dados.controla_ponto : (anterior?.controla_ponto ?? 1);
  if (Number(controlaPonto) !== 0 && (criando || 'turno_id' in dados || 'usa_escala' in dados || 'controla_ponto' in dados)) {
    const turno = 'turno_id' in dados ? dados.turno_id : anterior?.turno_id;
    const escala = 'usa_escala' in dados ? dados.usa_escala : anterior?.usa_escala;
    // Sem turno (e sem escala) o espelho conta falta em todo dia útil. Quem não
    // controla ponto (gerente, art. 62 CLT) não tem jornada — turno dispensado.
    if (!turno && !Number(escala)) return 'Selecione o turno do funcionário (ou marque que ele usa escala).';
  }

  if (dados.password) {
    const motivo = motivoSenhaFraca(dados.password, cpfFinal);
    if (motivo) return motivo;
  }

  return null;
}

export default async function funcionarioRoutes(fastify) {
  // Todos os endpoints precisam de autenticação + escopo da empresa
  fastify.addHook('preHandler', authenticate);
  fastify.addHook('preHandler', empresaScope);

  // ─── GET /funcionarios ────────────────────────────────────────────
  fastify.get('/funcionarios', async (request, reply) => {
    const { page, limit, offset } = parsePagination(request.query);
    const { departamento_id, lotacao_id, turno_id, ativo, controla_ponto, search, filial_id, cargo } = request.query;

    // Gestor e funcionário só veem a própria filial; admin pode filtrar ou ver tudo
    const filialId = request.user.role === 'admin'
      ? (filial_id ? Number(filial_id) : undefined)
      : (request.user.filial_id ?? undefined);

    const { rows, total } = await FuncionarioRepository.findAll(request.empresaId, {
      filialId,
      departamentoId: departamento_id,
      lotacaoId: lotacao_id ? Number(lotacao_id) : undefined,
      turnoId: turno_id ? Number(turno_id) : undefined,
      ativo: ativo !== undefined ? parseInt(ativo) : undefined,
      controlaPonto: controla_ponto !== undefined ? parseInt(controla_ponto) : undefined,
      search,
      cargo,
      limit,
      offset,
    });

    return paginatedResponse(rows, total, page, limit);
  });

  // ─── GET /funcionarios/:id ────────────────────────────────────────
  fastify.get('/funcionarios/:id', async (request, reply) => {
    const func = await FuncionarioRepository.findById(request.params.id);

    if (!func || func.empresa_id !== request.empresaId) {
      return reply.code(404).send({ error: 'Funcionário não encontrado' });
    }

    // Remove campo sensível
    delete func.senha_hash;
    return successResponse(func);
  });

  // ─── POST /funcionarios ───────────────────────────────────────────
  fastify.post('/funcionarios', {
    preHandler: [authorize('admin', 'gestor')],
    schema: createSchema,
  }, async (request, reply) => {
    const erroValidacao = validarFuncionario(request.body);
    if (erroValidacao) return reply.code(400).send({ error: erroValidacao, message: erroValidacao });

    const { password, turno_vigencia_inicio, ...data } = request.body;

    data.empresa_id = request.empresaId;
    data.senha_hash = await AuthService.hashPassword(password);
    data.senha_mobile = password;

    const cpfDigits = onlyCpfDigits(data.cpf);
    if (cpfDigits.length !== 11) {
      return reply.code(400).send({ error: 'CPF inválido', message: 'Informe 11 dígitos do CPF' });
    }
    data.cpf = cpfDigits;

    const [limiteRow] = await query(
      `SELECT e.max_funcionarios, COUNT(f.id) AS total_ativos
       FROM empresas e
       LEFT JOIN funcionarios f ON f.empresa_id = e.id AND f.ativo = 1 AND f.suporte_sirrus = 0
       WHERE e.id = ?
       GROUP BY e.id`,
      [request.empresaId],
    );
    if (limiteRow && limiteRow.total_ativos >= limiteRow.max_funcionarios) {
      return reply.code(422).send({
        message: `Limite de ${limiteRow.max_funcionarios} funcionário(s) ativo(s) atingido. Entre em contato com o suporte Sirrus para ampliar seu plano.`,
        code: 'LIMITE_FUNCIONARIOS',
      });
    }

    const id = await FuncionarioRepository.create(data);
    await UsuarioRepository.insertForFuncionario(id, cpfDigits, data.senha_hash);

    if (data.turno_id) {
      const vigencia = turno_vigencia_inicio || data.data_admissao || new Date().toISOString().slice(0, 10);
      await FuncionarioRepository.registrarHistoricoTurno(id, data.turno_id, vigencia, request.user.id);
    }

    RelogioSyncRepository.enqueueForAllRelogios(data.empresa_id, id, 'inserir').catch(() => {});

    // Reconcilia marcações que já tinham chegado do relógio antes deste
    // funcionário existir no sistema (relógio antigo com histórico prévio,
    // ou o cadastro aqui só aconteceu depois da primeira sincronização).
    RelogioMarcacaoRepository.vincularPendentes(data.empresa_id, id, { cpf: cpfDigits, pis: data.pis ?? null }).catch(() => {});

    const func = await FuncionarioRepository.findById(id);
    delete func.senha_hash;

    auditar({
      acao: 'INSERT',
      tabela: 'funcionarios',
      registro_id: id,
      dados_anteriores: null,
      dados_novos: func,
      usuario_id: request.user.id,
      empresa_id: request.empresaId,
      ip: request.ip,
    });

    return reply.code(201).send(successResponse(func, 'Funcionário criado com sucesso'));
  });

  // ─── PUT /funcionarios/:id ────────────────────────────────────────
  fastify.put('/funcionarios/:id', {
    preHandler: [authorize('admin', 'gestor')],
    schema: updateSchema,
  }, async (request, reply) => {
    const func = await FuncionarioRepository.findById(request.params.id);

    if (!func || func.empresa_id !== request.empresaId) {
      return reply.code(404).send({ error: 'Funcionário não encontrado' });
    }

    if (request.body.ativo === 0 && func.id === request.user.id) {
      return reply.code(422).send({ error: MSG_INATIVAR_PROPRIO_USUARIO, message: MSG_INATIVAR_PROPRIO_USUARIO });
    }

    // Reativar também precisa respeitar o limite do plano — sem isso, dava pra
    // reativar um funcionário desligado à vontade mesmo já no teto, só a
    // criação de um funcionário novo era bloqueada (ver mesma checagem no
    // POST /funcionarios).
    if (request.body.ativo === 1 && func.ativo === 0) {
      const [limiteRow] = await query(
        `SELECT e.max_funcionarios, COUNT(f.id) AS total_ativos
         FROM empresas e
         LEFT JOIN funcionarios f ON f.empresa_id = e.id AND f.ativo = 1 AND f.suporte_sirrus = 0
         WHERE e.id = ?
         GROUP BY e.id`,
        [request.empresaId],
      );
      if (limiteRow && limiteRow.total_ativos >= limiteRow.max_funcionarios) {
        return reply.code(422).send({
          message: `Limite de ${limiteRow.max_funcionarios} funcionário(s) ativo(s) atingido. Entre em contato com o suporte Sirrus para ampliar seu plano.`,
          code: 'LIMITE_FUNCIONARIOS',
        });
      }
    }

    const erroValidacao = validarFuncionario(request.body, func);
    if (erroValidacao) return reply.code(400).send({ error: erroValidacao, message: erroValidacao });

    const { password, turno_vigencia_inicio, ...updateData } = request.body;

    if (password) {
      updateData.senha_hash = await AuthService.hashPassword(password);
      updateData.senha_mobile = password;
    }

    await FuncionarioRepository.update(request.params.id, updateData);

    // Troca de Tabela de Horários: registra a partir de quando o turno novo
    // vale, pra não recalcular o passado com ele (ver findTurnoJornada).
    // Só grava quando o turno realmente muda — reenviar o mesmo turno (ex.:
    // o form reenvia o payload inteiro ao salvar outro campo) não deve criar
    // um novo marco de vigência na data de hoje por engano.
    if ('turno_id' in updateData && updateData.turno_id !== func.turno_id) {
      const vigencia = turno_vigencia_inicio || new Date().toISOString().slice(0, 10);
      await FuncionarioRepository.registrarHistoricoTurno(request.params.id, updateData.turno_id, vigencia, request.user.id);
    }

    // Inativar o funcionário corta o acesso ao sistema junto: antes o usuário
    // continuava "Ativo" em Usuários do Sistema e as sessões abertas seguiam
    // renovando. Reativar NÃO devolve o acesso sozinho — o admin libera de
    // novo em Usuários do Sistema, de propósito.
    if (func.ativo && updateData.ativo === 0) {
      await query('UPDATE usuarios SET ativo = 0 WHERE funcionario_id = ?', [func.id]);
      await AuthService.revokeAllTokens(func.id);
    }

    // Audita todos os campos que realmente mudaram (nunca a senha/hash)
    const dadosAnteriores = {};
    const dadosNovos = {};
    for (const campo of Object.keys(updateData)) {
      if (campo === 'senha_hash' || campo === 'senha_mobile') continue;
      const valorAntes = func[campo] ?? null;
      const valorDepois = updateData[campo] ?? null;
      if (valorAntes !== valorDepois) {
        dadosAnteriores[campo] = valorAntes;
        dadosNovos[campo] = valorDepois;
      }
    }
    if (Object.keys(dadosNovos).length > 0) {
      auditar({
        acao: 'UPDATE',
        tabela: 'funcionarios',
        registro_id: Number(request.params.id),
        dados_anteriores: dadosAnteriores,
        dados_novos: dadosNovos,
        usuario_id: request.user.id,
        empresa_id: request.empresaId,
        ip: request.ip,
      });
    }

    if (updateData.cpf !== undefined) {
      const d = onlyCpfDigits(updateData.cpf);
      if (d.length === 11) {
        await UsuarioRepository.updateCpf(request.params.id, d);
      }
    }

    RelogioSyncRepository.enfileirarConformeCadastro(request.empresaId, Number(request.params.id), func).catch(() => {});

    const updated = await FuncionarioRepository.findById(request.params.id);
    delete updated.senha_hash;

    // Mesma revalidação que já acontecia na criação do funcionário (CPF/PIS
    // batendo com marcação pendente, vincula sozinho) — faltava aqui na edição.
    // Sem isso, um funcionário cadastrado sem PIS (ou com PIS errado) e
    // corrigido depois nunca tinha as batidas antigas, já pendentes, revinculadas
    // de volta — ficavam presas pra sempre em "Marcações Pendentes de Vínculo".
    RelogioMarcacaoRepository.vincularPendentes(request.empresaId, Number(request.params.id), {
      cpf: updated.cpf ?? null,
      pis: updated.pis ?? null,
    }).catch(() => {});

    return successResponse(updated, 'Funcionário atualizado com sucesso');
  });

  // ─── Import inicial (planilha) ─────────────────────────────────────

  fastify.get('/funcionarios/importar/modelo', {
    preHandler: [authorize('admin')],
  }, async (request, reply) => {
    const buffer = await gerarModeloFuncionarios();
    reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', 'attachment; filename="modelo-funcionarios.xlsx"')
      .send(buffer);
  });

  fastify.post('/funcionarios/importar', {
    preHandler: [authorize('admin')],
  }, async (request, reply) => {
    const file = await request.file();
    if (!file) return reply.code(400).send({ message: 'Envie a planilha .xlsx.' });
    const buffer = await file.toBuffer();

    const resultado = await importarFuncionarios(buffer, request.empresaId);
    if (resultado.erros) return reply.code(422).send({ message: 'Corrija os erros e envie novamente.', erros: resultado.erros });
    return reply.code(201).send(successResponse(resultado, `${resultado.importados} funcionário(s) importado(s).`));
  });

  // ─── GET /funcionarios/minha-equipe ───────────────────────────────
  fastify.get('/funcionarios/minha-equipe', {
    preHandler: [authorize('gestor')],
  }, async (request, reply) => {
    const equipe = await FuncionarioRepository.findByGestor(
      request.user.id,
      request.empresaId
    );
    return successResponse(equipe);
  });

  // ─── GET /funcionarios/me ─────────────────────────────────────────
  fastify.get('/funcionarios/me', async (request, reply) => {
    const func = await FuncionarioRepository.findById(request.user.id);

    if (!func) {
      return reply.code(404).send({ error: 'Funcionário não encontrado' });
    }

    delete func.senha_hash;
    return successResponse(func);
  });
}
