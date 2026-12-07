import { authenticate, authorize, empresaScope } from '../middlewares/auth.js';
import { paginatedResponse, parsePagination, successResponse } from '../utils/helpers.js';
import { documentoInvalido } from '../utils/cpf.js';
import { RelogioRepository } from '../repositories/relogioRepository.js';
import { RelogioSyncRepository, deveEstarNoRelogio } from '../repositories/relogioSyncRepository.js';
import { RelogioMarcacaoRepository } from '../repositories/relogioMarcacaoRepository.js';
import { FuncionarioRepository } from '../repositories/funcionarioRepository.js';
import { parseAfd, chaveParaModelo } from '../utils/afdParser.js';
import { auditar } from '../services/auditService.js';

const MODELOS_VALIDOS = [
  'arquivo_afd', 'control_id', 'control_id_class', 'control_id_class_671',
  'henry_super_facil', 'henry_sf_advanced', 'arquivo_afd_671', 'idface_671', 'henry_1510',
];

const marcacoesImportarSchema = {
  body: {
    type: 'object',
    required: ['relogio_id', 'marcacoes'],
    properties: {
      relogio_id: { type: 'integer', minimum: 1 },
      marcacoes: {
        type: 'array',
        maxItems: 5000,
        items: {
          type: 'object',
          required: ['nsr', 'data_hora'],
          properties: {
            nsr: { type: 'integer', minimum: 0 },
            cpf: { type: 'string', nullable: true },
            pis: { type: 'string', nullable: true },
            data_hora: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
    },
  },
};

export default async function relogiosRoutes(fastify) {
  fastify.addHook('preHandler', authenticate);
  fastify.addHook('preHandler', empresaScope);

  // ── GET /api/relogios
  fastify.get('/relogios', { preHandler: [authorize('admin')] }, async (request) => {
    const relogios = await RelogioRepository.findByEmpresa(request.empresaId);
    return successResponse(relogios);
  });

  // ── GET /api/relogios/sync  (para o sistema de coleta local)
  fastify.get('/relogios/sync', { preHandler: [authorize('admin')] }, async (request) => {
    const relogios = await RelogioRepository.findForSync(request.empresaId);
    return successResponse(relogios, 'Relógios sincronizados');
  });

  // ── GET /api/relogios/:id
  fastify.get('/relogios/:id', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const relogio = await RelogioRepository.findById(Number(request.params.id), request.empresaId);
    if (!relogio) return reply.code(404).send({ message: 'Relógio não encontrado.' });
    return successResponse(relogio);
  });

  // ── POST /api/relogios
  fastify.post('/relogios', {
    preHandler: [authorize('admin')],
    schema: {
      body: {
        type: 'object',
        required: ['numero_serie', 'descricao', 'modelo', 'sincronizar_desde'],
        properties: {
          numero_serie: { type: 'string', minLength: 1, maxLength: 100 },
          descricao:    { type: 'string', minLength: 1, maxLength: 200 },
          modelo:       { type: 'string', enum: MODELOS_VALIDOS },
          ip:           { type: 'string', nullable: true },
          porta:        { type: 'integer', minimum: 1, maximum: 65535, nullable: true },
          usuario:      { type: 'string', nullable: true },
          senha:        { type: 'string', nullable: true },
          usa_afd:      { type: 'boolean', default: false },
          filial_id:    { type: 'integer', nullable: true },
          // Marcações anteriores a esta data são descartadas pelo sistema
          // de coleta local — obrigatório para relógios antigos não
          // importarem anos de histórico de ex-funcionários de uma vez.
          sincronizar_desde: { type: 'string', format: 'date' },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const id = await RelogioRepository.create(request.empresaId, request.body);
    const relogio = await RelogioRepository.findById(id, request.empresaId);
    return reply.code(201).send(successResponse(relogio, 'Relógio cadastrado com sucesso.'));
  });

  // ── PUT /api/relogios/:id
  fastify.put('/relogios/:id', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const id = Number(request.params.id);
    const exists = await RelogioRepository.findById(id, request.empresaId);
    if (!exists) return reply.code(404).send({ message: 'Relógio não encontrado.' });
    await RelogioRepository.update(id, request.empresaId, request.body);
    const updated = await RelogioRepository.findById(id, request.empresaId);
    return successResponse(updated, 'Relógio atualizado com sucesso.');
  });

  // ── DELETE /api/relogios/:id
  fastify.delete('/relogios/:id', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const id = Number(request.params.id);
    const exists = await RelogioRepository.findById(id, request.empresaId);
    if (!exists) return reply.code(404).send({ message: 'Relógio não encontrado.' });
    await RelogioRepository.remove(id, request.empresaId);
    return successResponse(null, 'Relógio removido com sucesso.');
  });

  // ══════════════════════════════════════════════════════════════════
  // SAÚDE / HEARTBEAT — sistema de coleta local
  // ══════════════════════════════════════════════════════════════════

  // ── POST /api/relogios/heartbeat  (sistema local → API)
  fastify.post('/relogios/heartbeat', { preHandler: [authorize('admin')] }, async (request) => {
    const { versao, status, ultimo_sync, relogios } = request.body ?? {};
    await RelogioSyncRepository.upsertHeartbeat(request.empresaId, { versao, status, ultimo_sync, relogios });
    return successResponse(null, 'Heartbeat registrado.');
  });

  // ── GET /api/relogios/saude  (frontend)
  fastify.get('/relogios/saude', { preHandler: [authorize('admin')] }, async (request) => {
    const saude = await RelogioSyncRepository.getSaude(request.empresaId);
    return successResponse(saude);
  });

  // ── POST /api/relogios/:id/forcar-sincronizacao  (botão "Forçar
  // sincronização" da tela de comunicação)
  //
  // Não existe um canal pra mandar comando nenhum pro Sirrus Ponto Sync —
  // ele roda dentro da rede do cliente e só fala com a API por iniciativa
  // própria (heartbeat a cada poucos minutos). Então isso não força nada de
  // verdade: devolve na hora um diagnóstico com o que já foi recebido
  // (heartbeat + última marcação importada), que é o que realmente resolve
  // a necessidade por trás do pedido — saber se está tudo bem sem precisar
  // ligar pro suporte. Fica registrado em audit_log quem e quando pediu.
  fastify.post('/relogios/:id/forcar-sincronizacao', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const id = Number(request.params.id);
    const relogio = await RelogioRepository.findById(id, request.empresaId);
    if (!relogio) return reply.code(404).send({ message: 'Relógio não encontrado.' });

    const [saude, ultimaMarcacao] = await Promise.all([
      RelogioSyncRepository.getSaude(request.empresaId),
      RelogioMarcacaoRepository.ultimaMarcacaoEm(id),
    ]);

    const resultado = diagnosticarComunicacao(relogio, saude, ultimaMarcacao);

    auditar({
      acao: 'forcar_sincronizacao',
      tabela: 'relogios_ponto',
      registro_id: id,
      dados_novos: resultado,
      usuario_id: request.user.id,
      empresa_id: request.empresaId,
      ip: request.ip,
    });

    return successResponse(resultado, resultado.mensagem);
  });

  // ══════════════════════════════════════════════════════════════════
  // FILA DE SINCRONIZAÇÃO — sistema de coleta local
  // ══════════════════════════════════════════════════════════════════

  // ── GET /api/relogios/fila?relogio_id=X  (polling pelo sistema local)
  fastify.get('/relogios/fila', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const relogioId = Number(request.query.relogio_id);
    if (!relogioId) return reply.code(400).send({ message: 'Informe relogio_id.' });

    const relogio = await RelogioRepository.findById(relogioId, request.empresaId);
    if (!relogio) return reply.code(404).send({ message: 'Relógio não encontrado.' });

    const itens = await RelogioSyncRepository.findPendingByRelogio(relogioId);
    return successResponse(itens);
  });

  // ── POST /api/relogios/fila/ack  (confirmação do sistema de coleta local)
  fastify.post('/relogios/fila/ack', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const { fila_id, status, erro_msg } = request.body ?? {};
    if (!fila_id || !status) return reply.code(400).send({ message: 'Informe fila_id e status.' });
    if (!['enviado', 'erro'].includes(status)) return reply.code(400).send({ message: 'status deve ser "enviado" ou "erro".' });

    await RelogioSyncRepository.ack(fila_id, status, erro_msg ?? null);
    return successResponse(null, 'Confirmação registrada.');
  });

  // ══════════════════════════════════════════════════════════════════
  // MARCAÇÕES — coleta de ponto pelo sistema de coleta local
  // ══════════════════════════════════════════════════════════════════

  // ── GET /api/relogios/ultimo-nsr?relogio_id=X  (sistema de coleta local)
  fastify.get('/relogios/ultimo-nsr', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const relogioId = Number(request.query.relogio_id);
    if (!relogioId) return reply.code(400).send({ message: 'Informe relogio_id.' });

    const relogio = await RelogioRepository.findById(relogioId, request.empresaId);
    if (!relogio) return reply.code(404).send({ message: 'Relógio não encontrado.' });

    const [ultimoNsr, ultimaData] = await Promise.all([
      RelogioMarcacaoRepository.ultimoNsrPorRelogio(relogioId),
      RelogioMarcacaoRepository.ultimaDataPorRelogio(relogioId),
    ]);
    return successResponse({ ultimo_nsr: ultimoNsr, ultima_data: ultimaData });
  });

  // ── POST /api/relogios/marcacoes  (sistema de coleta local)
  //
  // Toda marcação é registrada em relogio_marcacoes_importadas, vinculada
  // ou não a um funcionário — nada é descartado. Sem isso, uma marcação
  // sem funcionário correspondente ainda seria perdida para sempre assim
  // que o NSR avançasse por cima dela.
  fastify.post('/relogios/marcacoes', {
    preHandler: [authorize('admin')],
    schema: marcacoesImportarSchema,
  }, async (request, reply) => {
    const { relogio_id, marcacoes } = request.body;

    const relogio = await RelogioRepository.findById(relogio_id, request.empresaId);
    if (!relogio) return reply.code(404).send({ message: 'Relógio não encontrado.' });

    const resultados = [];
    for (const m of marcacoes) {
      // CPF/PIS com letra não é batida: é registro de cadastro de empregado
      // do AFD (tipo 5 — operação I/A/E + PIS) lido pelo sistema de coleta
      // nas posições de uma marcação. Não grava; volta 'ignorada' para o
      // coletor seguir em frente.
      if (documentoInvalido(m.pis) || documentoInvalido(m.cpf)) {
        resultados.push({ nsr: m.nsr, status: 'ignorada' });
        continue;
      }
      const funcionarioId = (m.cpf || m.pis)
        ? await FuncionarioRepository.findByCpfOuPis(request.empresaId, { cpf: m.cpf, pis: m.pis })
        : null;

      const status = await RelogioMarcacaoRepository.importar({
        relogioId: relogio_id,
        nsr: m.nsr,
        cpf: m.cpf ?? null,
        pis: m.pis ?? null,
        dataHora: m.data_hora,
        funcionarioId,
      });
      resultados.push({ nsr: m.nsr, status });
    }

    return reply.code(201).send(successResponse(resultados, 'Marcações processadas.'));
  });

  // ── GET /api/relogios/marcacoes/brutas?numero_serie=X&apos_nsr=N&limit=1000
  //    (ou relogio_id=X no lugar de numero_serie)
  //
  // Leitura para sistema externo (Sirrus Ponto Coletor → Velox) que usa esta
  // conta como ponte: o Sync de cada loja coleta o relógio e grava aqui, e o
  // Coletor busca as batidas a partir do último NSR que ele já gravou.
  // Paginação por NSR: repetir com apos_nsr = ultimo_nsr enquanto tem_mais.
  fastify.get('/relogios/marcacoes/brutas', {
    preHandler: [authorize('admin')],
    schema: {
      querystring: {
        type: 'object',
        properties: {
          numero_serie: { type: 'string', minLength: 1 },
          relogio_id:   { type: 'integer', minimum: 1 },
          apos_nsr:     { type: 'integer', minimum: 0, default: 0 },
          limit:        { type: 'integer', minimum: 1, maximum: 5000, default: 1000 },
        },
      },
    },
  }, async (request, reply) => {
    const { numero_serie, relogio_id, apos_nsr, limit } = request.query;
    if (!numero_serie && !relogio_id) {
      return reply.code(400).send({ message: 'Informe numero_serie ou relogio_id.' });
    }

    const relogio = numero_serie
      ? await RelogioRepository.findByNumeroSerie(numero_serie, request.empresaId)
      : await RelogioRepository.findById(relogio_id, request.empresaId);
    if (!relogio) return reply.code(404).send({ message: 'Relógio não encontrado.' });

    const marcacoes = await RelogioMarcacaoRepository.listarBrutas(relogio.id, { aposNsr: apos_nsr, limit });
    return successResponse({
      relogio_id: relogio.id,
      numero_serie: relogio.numero_serie,
      marcacoes,
      ultimo_nsr: marcacoes.length ? marcacoes[marcacoes.length - 1].nsr : apos_nsr,
      tem_mais: marcacoes.length === limit,
    });
  });

  // ── GET /api/relogios/marcacoes/pendentes?relogio_id=X&search=  (tela de reconciliação)
  fastify.get('/relogios/marcacoes/pendentes', { preHandler: [authorize('admin')] }, async (request) => {
    const relogioId = request.query.relogio_id ? Number(request.query.relogio_id) : undefined;
    const { page, limit, offset } = parsePagination(request.query);
    const { rows, total } = await RelogioMarcacaoRepository.listarPendentes(request.empresaId, {
      relogioId,
      search: request.query.search || undefined,
      limit,
      offset,
    });
    return paginatedResponse(rows, total, page, limit);
  });

  // ── POST /api/relogios/marcacoes/:id/vincular  (tela de reconciliação)
  fastify.post('/relogios/marcacoes/:id/vincular', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const { funcionario_id } = request.body ?? {};
    if (!funcionario_id) return reply.code(400).send({ message: 'Informe funcionario_id.' });

    const funcionario = await FuncionarioRepository.findById(Number(funcionario_id));
    if (!funcionario || funcionario.empresa_id !== request.empresaId) {
      return reply.code(404).send({ message: 'Funcionário não encontrado.' });
    }

    const vinculada = await RelogioMarcacaoRepository.vincular(Number(request.params.id), Number(funcionario_id));
    if (!vinculada) return reply.code(404).send({ message: 'Marcação pendente não encontrada.' });
    return successResponse(null, 'Marcação vinculada com sucesso.');
  });

  // ── DELETE /api/relogios/marcacoes/:id  (tela de reconciliação)
  // Descarta uma marcação pendente sem vincular — ex.: batida de um
  // funcionário fantasma criado só pra testar o relógio, que nunca vai ter
  // cadastro correspondente. Restrito ao login do técnico de suporte Sirrus
  // (SUPORTE_CPFS no .env) — um cliente não deve apagar batida de ponto sem
  // vincular, só o suporte decide isso depois de confirmar que é lixo de teste.
  fastify.delete('/relogios/marcacoes/:id', { preHandler: [authorize('admin')] }, async (request, reply) => {
    if (!request.user.suporte_sirrus) {
      return reply.code(403).send({ message: 'Ação restrita ao suporte Sirrus.' });
    }
    const excluida = await RelogioMarcacaoRepository.excluir(Number(request.params.id), request.empresaId);
    if (!excluida) return reply.code(404).send({ message: 'Marcação pendente não encontrada.' });
    return successResponse(null, 'Marcação pendente excluída.');
  });

  // ── POST /api/relogios/marcacoes/excluir-lote  (tela de reconciliação)
  // Mesma regra do DELETE acima, pra várias de uma vez — a tela tem páginas
  // demais pra excluir uma por uma quando é um lote de batidas de teste.
  fastify.post('/relogios/marcacoes/excluir-lote', {
    preHandler: [authorize('admin')],
    schema: {
      body: {
        type: 'object',
        required: ['ids'],
        properties: {
          ids: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 1 } },
        },
      },
    },
  }, async (request, reply) => {
    if (!request.user.suporte_sirrus) {
      return reply.code(403).send({ message: 'Ação restrita ao suporte Sirrus.' });
    }
    const ids = [...new Set(request.body.ids.map(Number))];
    const excluidas = await RelogioMarcacaoRepository.excluirVarias(ids, request.empresaId);
    return successResponse({ excluidas }, `${excluidas} marcação(ões) pendente(s) excluída(s).`);
  });

  // ── POST /api/relogios/marcacoes/validar-todos  (tela de reconciliação)
  // Revalida todas as pendentes da empresa contra o cadastro atual —
  // resolve de uma vez o caso de CPF/PIS corrigido depois da importação.
  fastify.post('/relogios/marcacoes/validar-todos', { preHandler: [authorize('admin')] }, async (request) => {
    const resultado = await RelogioMarcacaoRepository.revalidarTodos(request.empresaId);
    return successResponse(
      resultado,
      resultado.vinculadas > 0
        ? `${resultado.vinculadas} de ${resultado.total} marcação(ões) pendente(s) vinculada(s) automaticamente.`
        : 'Nenhuma marcação pendente bateu com o cadastro atual.',
    );
  });

  // ── POST /api/relogios/marcacoes/importar-afd  (upload manual, relógio sem rede)
  //
  // Alternativa ao sistema de coleta local (TCP/IP) para equipamentos sem
  // rede — o operador baixa o AFD no relógio via pen drive e sobe aqui.
  // Reaproveita o mesmo pipeline de importação/reconciliação (nada é
  // descartado: marcação sem funcionário correspondente fica pendente).
  fastify.post('/relogios/marcacoes/importar-afd', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const file = await request.file();
    if (!file) return reply.code(400).send({ message: 'Envie o arquivo AFD.' });

    const relogioId = Number(file.fields?.relogio_id?.value);
    if (!relogioId) return reply.code(400).send({ message: 'Informe relogio_id.' });

    const relogio = await RelogioRepository.findById(relogioId, request.empresaId);
    if (!relogio) return reply.code(404).send({ message: 'Relógio não encontrado.' });

    const buffer = await file.toBuffer();
    const conteudo = buffer.toString('utf-8');
    const chave = chaveParaModelo(relogio.modelo);
    let marcacoes = parseAfd(conteudo, chave);

    // Filtro de período opcional: o AFD do equipamento costuma vir com
    // anos de histórico, mas o operador às vezes só quer importar uma
    // semana ou um mês específico. dataHora é "AAAA-MM-DD HH:MM:SS", então
    // dá pra comparar como string contra os limites "AAAA-MM-DD".
    const dataInicio = file.fields?.data_inicio?.value || null;
    const dataFim = file.fields?.data_fim?.value || null;
    if (dataInicio) marcacoes = marcacoes.filter((m) => m.dataHora.slice(0, 10) >= dataInicio);
    if (dataFim) marcacoes = marcacoes.filter((m) => m.dataHora.slice(0, 10) <= dataFim);

    const resumo = await RelogioMarcacaoRepository.importarLote({
      relogioId,
      empresaId: request.empresaId,
      marcacoes,
    });

    return reply.code(201).send(successResponse(resumo, 'Arquivo AFD importado.'));
  });

  // ══════════════════════════════════════════════════════════════════
  // COMUNICAÇÃO — interface do frontend
  // ══════════════════════════════════════════════════════════════════

  // ── GET /api/relogios/comunicacao?relogio_id=X&status=pendente&search=
  fastify.get('/relogios/comunicacao', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const relogioId = Number(request.query.relogio_id);
    if (!relogioId) return reply.code(400).send({ message: 'Informe relogio_id.' });

    const relogio = await RelogioRepository.findById(relogioId, request.empresaId);
    if (!relogio) return reply.code(404).send({ message: 'Relógio não encontrado.' });

    const itens = await RelogioSyncRepository.findByRelogio(relogioId, {
      status: request.query.status || undefined,
      search: request.query.search || undefined,
    });
    return successResponse(itens);
  });

  // ── GET /api/relogios/comunicacao/contadores
  fastify.get('/relogios/comunicacao/contadores', { preHandler: [authorize('admin')] }, async (request) => {
    const contadores = await RelogioSyncRepository.countPendingByEmpresa(request.empresaId);
    return successResponse(contadores);
  });

  // ── POST /api/relogios/comunicacao/enqueue  (enfileirar manual — ex: excluir)
  fastify.post('/relogios/comunicacao/enqueue', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const { relogio_id, funcionario_id, operacao } = request.body ?? {};
    if (!relogio_id || !funcionario_id || !operacao) {
      return reply.code(400).send({ message: 'Informe relogio_id, funcionario_id e operacao.' });
    }
    if (!['inserir', 'atualizar', 'excluir'].includes(operacao)) {
      return reply.code(400).send({ message: 'operacao deve ser inserir, atualizar ou excluir.' });
    }

    const relogio = await RelogioRepository.findById(Number(relogio_id), request.empresaId);
    if (!relogio) return reply.code(404).send({ message: 'Relógio não encontrado.' });

    if (operacao !== 'excluir') {
      const func = await FuncionarioRepository.findById(Number(funcionario_id));
      if (!func || Number(func.empresa_id) !== Number(request.empresaId)) {
        return reply.code(404).send({ message: 'Funcionário não encontrado.' });
      }
      if (!deveEstarNoRelogio(func)) {
        const motivo = Number(func.ativo) !== 1 ? 'está inativo' : 'está marcado como "não bate ponto"';
        return reply.code(422).send({ message: `${func.nome} ${motivo} e por isso não é enviado ao relógio. Para enviá-lo, ajuste o cadastro do funcionário.` });
      }
    }

    await RelogioSyncRepository.enqueue(Number(relogio_id), Number(funcionario_id), operacao);
    return successResponse(null, 'Funcionário adicionado à fila.');
  });

  // ── POST /api/relogios/comunicacao/retentar?relogio_id=X
  fastify.post('/relogios/comunicacao/retentar', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const relogioId = Number(request.query.relogio_id);
    if (!relogioId) return reply.code(400).send({ message: 'Informe relogio_id.' });

    const relogio = await RelogioRepository.findById(relogioId, request.empresaId);
    if (!relogio) return reply.code(404).send({ message: 'Relógio não encontrado.' });

    const total = await RelogioSyncRepository.retryErrors(relogioId);
    return successResponse({ total }, `${total} item(ns) marcado(s) para reenvio.`);
  });

  // ── DELETE /api/relogios/comunicacao/:filaId?relogio_id=X
  fastify.delete('/relogios/comunicacao/:filaId', { preHandler: [authorize('admin')] }, async (request, reply) => {
    const relogioId = Number(request.query.relogio_id);
    const filaId    = Number(request.params.filaId);
    if (!relogioId) return reply.code(400).send({ message: 'Informe relogio_id.' });

    const relogio = await RelogioRepository.findById(relogioId, request.empresaId);
    if (!relogio) return reply.code(404).send({ message: 'Relógio não encontrado.' });

    const removed = await RelogioSyncRepository.remove(filaId, relogioId);
    if (!removed) return reply.code(404).send({ message: 'Item não encontrado na fila.' });
    return successResponse(null, 'Item removido da fila.');
  });
}

// Tolerância antes de considerar o sistema de coleta "sem resposta" — bem
// acima do intervalo padrão de sincronização (2 min) pra não acusar falha
// por causa de uma oscilação normal de rede entre um heartbeat e outro.
const HEARTBEAT_TOLERANCIA_MINUTOS = 10;

/**
 * Diagnóstico instantâneo de comunicação de um relógio, a partir do que já
 * foi recebido (heartbeat do sistema de coleta + última marcação
 * importada) — usado por POST /relogios/:id/forcar-sincronizacao.
 */
function diagnosticarComunicacao(relogio, saude, ultimaMarcacao) {
  if (relogio.usa_afd) {
    return {
      saudavel: null,
      mensagem: 'Este relógio é coletado por arquivo AFD (pen drive), não por sincronização automática — não há comunicação contínua para verificar.',
    };
  }

  if (!saude || !saude.recebido_em) {
    return {
      saudavel: false,
      mensagem: 'Nunca recebemos nenhum sinal do Sirrus Ponto Sync para esta empresa. Verifique se ele está instalado e em execução em algum computador com acesso à rede do relógio.',
    };
  }

  const minutosDesdeHeartbeat = (Date.now() - new Date(saude.recebido_em).getTime()) / 60000;
  if (minutosDesdeHeartbeat > HEARTBEAT_TOLERANCIA_MINUTOS) {
    return {
      saudavel: false,
      mensagem: `O Sirrus Ponto Sync não responde há ${Math.round(minutosDesdeHeartbeat)} minutos. Verifique se o computador onde ele está instalado está ligado e conectado à internet — pode ser necessário reiniciá-lo.`,
    };
  }

  const relogios = Array.isArray(saude.relogios) ? saude.relogios : [];
  const itemRelogio = relogios.find((r) => Number(r?.id) === relogio.id);
  if (!itemRelogio) {
    return {
      saudavel: false,
      mensagem: 'O sistema de coleta está ativo, mas ainda não reportou nada sobre este relógio especificamente. Verifique se ele está marcado para ser coletado nesta instalação.',
    };
  }

  if (itemRelogio.status === 'erro') {
    return {
      saudavel: false,
      mensagem: `O sistema de coleta está ativo, mas este relógio reportou um problema: ${itemRelogio.erro || 'motivo não informado'}.`,
    };
  }

  const mensagemMarcacao = ultimaMarcacao
    ? `Última marcação recebida em ${formatarDataHoraBR(ultimaMarcacao)}.`
    : 'Nenhuma marcação recebida ainda deste relógio.';

  return {
    saudavel: true,
    mensagem: `Comunicação ativa — o sistema sincroniza automaticamente a cada poucos minutos. ${mensagemMarcacao}`,
  };
}

/** "AAAA-MM-DD HH:MM:SS" → "DD/MM/AAAA HH:MM", pro texto do diagnóstico. */
function formatarDataHoraBR(dataHoraStr) {
  const [data, hora] = dataHoraStr.split(' ');
  const [ano, mes, dia] = data.split('-');
  return `${dia}/${mes}/${ano} ${hora.slice(0, 5)}`;
}
