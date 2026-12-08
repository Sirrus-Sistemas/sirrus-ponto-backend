import { authenticate, authorize, empresaScope } from '../middlewares/auth.js';
import { successResponse } from '../utils/helpers.js';
import { auditar } from '../services/auditService.js';
import {
  listarFechamentos,
  fecharPeriodo,
  reabrirPeriodo,
  resumoPendencias,
} from '../services/fechamentoService.js';
import { FechamentoPeriodoRepository } from '../repositories/fechamentoPeriodoRepository.js';

const mesReferenciaPattern = '^\\d{4}-\\d{2}$';

const escopoBodySchema = {
  type: 'object',
  required: ['escopo_tipo', 'mes_referencia'],
  properties: {
    escopo_tipo: { type: 'string', enum: ['empresa', 'lotacao', 'funcionario'] },
    escopo_id: { type: 'integer', minimum: 1 },
    mes_referencia: { type: 'string', pattern: mesReferenciaPattern },
  },
};

export default async function fechamentoRoutes(fastify) {
  fastify.addHook('preHandler', authenticate);
  fastify.addHook('preHandler', empresaScope);

  // ─── GET /fechamentos?mes_referencia= ──────────────────────────────────
  fastify.get('/fechamentos', {
    schema: { querystring: { type: 'object', required: ['mes_referencia'], properties: { mes_referencia: { type: 'string', pattern: mesReferenciaPattern } } } },
  }, async (request) => {
    const fechamentos = await listarFechamentos(request.empresaId, request.query.mes_referencia);
    return successResponse(fechamentos);
  });

  // ─── GET /fechamentos/pendencias?mes_referencia=&escopo_tipo=&escopo_id= ──
  fastify.get('/fechamentos/pendencias', {
    schema: {
      querystring: {
        type: 'object',
        required: ['mes_referencia', 'escopo_tipo'],
        properties: {
          mes_referencia: { type: 'string', pattern: mesReferenciaPattern },
          escopo_tipo: { type: 'string', enum: ['empresa', 'lotacao', 'funcionario'] },
          escopo_id: { type: 'integer', minimum: 1 },
        },
      },
    },
  }, async (request, reply) => {
    const { mes_referencia, escopo_tipo, escopo_id } = request.query;
    if (escopo_tipo !== 'empresa' && !escopo_id) {
      return reply.code(400).send({ error: 'escopo_id é obrigatório para este escopo_tipo' });
    }
    const resumo = await resumoPendencias({
      empresaId: request.empresaId, escopoTipo: escopo_tipo, escopoId: escopo_id ?? null, mesReferencia: mes_referencia,
    });
    return successResponse(resumo);
  });

  // ─── POST /fechamentos — fecha o período (trava) ───────────────────────
  fastify.post('/fechamentos', {
    preHandler: [authorize('admin', 'gestor')],
    schema: { body: escopoBodySchema },
  }, async (request, reply) => {
    const { escopo_tipo, escopo_id, mes_referencia } = request.body;
    if (escopo_tipo !== 'empresa' && !escopo_id) {
      return reply.code(400).send({ error: 'escopo_id é obrigatório para este escopo_tipo' });
    }
    const id = await fecharPeriodo({
      empresaId: request.empresaId, escopoTipo: escopo_tipo, escopoId: escopo_id ?? null,
      mesReferencia: mes_referencia, usuarioId: request.user.id,
    });
    auditar({
      acao: 'INSERT', tabela: 'fechamentos_periodo', registro_id: id, dados_anteriores: null,
      dados_novos: { escopo_tipo, escopo_id: escopo_id ?? null, mes_referencia },
      usuario_id: request.user.id, empresa_id: request.empresaId, ip: request.ip,
    });
    return reply.code(201).send(successResponse({ id }, 'Período fechado'));
  });

  // ─── DELETE /fechamentos/:id — reabre ──────────────────────────────────
  fastify.delete('/fechamentos/:id', {
    preHandler: [authorize('admin')],
  }, async (request, reply) => {
    const id = Number(request.params.id);
    const existente = await FechamentoPeriodoRepository.buscarPorId(id, request.empresaId);
    if (!existente) return reply.code(404).send({ error: 'Fechamento não encontrado' });
    await reabrirPeriodo(id, request.empresaId);
    auditar({
      acao: 'DELETE', tabela: 'fechamentos_periodo', registro_id: id, dados_anteriores: existente, dados_novos: null,
      usuario_id: request.user.id, empresa_id: request.empresaId, ip: request.ip,
    });
    return successResponse(null, 'Período reaberto');
  });
}
