import { authenticate, authorize, empresaScope } from '../middlewares/auth.js';
import { successResponse } from '../utils/helpers.js';
import { gerarRelatorioHorasExtras } from '../services/relatorioHorasExtrasService.js';

const DATA = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DIAS_PERIODO = 366;

export default async function relatorioHorasExtrasRoutes(fastify) {
  fastify.addHook('preHandler', authenticate);
  fastify.addHook('preHandler', empresaScope);

  // ─── GET /relatorios/horas-extras?escopo=&inicio=&fim=&lotacao_id=&funcionario_id=&filial_id= ───
  // escopo = 'empresa' | 'lotacao' | 'funcionario'
  fastify.get('/relatorios/horas-extras', {
    preHandler: [authorize('admin', 'gestor')],
    schema: {
      querystring: {
        type: 'object',
        required: ['escopo', 'inicio', 'fim'],
        properties: {
          escopo: { type: 'string', enum: ['empresa', 'lotacao', 'funcionario'] },
          inicio: { type: 'string', format: 'date' },
          fim:    { type: 'string', format: 'date' },
          lotacao_id:     { type: 'string', pattern: '^[0-9]+$' },
          funcionario_id: { type: 'string', pattern: '^[0-9]+$' },
          filial_id:      { type: 'string', pattern: '^[0-9]+$' },
        },
      },
    },
  }, async (request, reply) => {
    const { escopo, inicio, fim } = request.query;

    if (!DATA.test(inicio) || !DATA.test(fim) || inicio > fim) {
      return reply.code(400).send({ error: 'Informe um período válido.' });
    }
    if ((Date.parse(fim) - Date.parse(inicio)) / 86400000 > MAX_DIAS_PERIODO) {
      return reply.code(400).send({ error: 'Período máximo de 1 ano.' });
    }

    const lotacaoId = request.query.lotacao_id ? Number(request.query.lotacao_id) : null;
    const funcionarioId = request.query.funcionario_id ? Number(request.query.funcionario_id) : null;
    if (escopo === 'lotacao' && !lotacaoId) {
      return reply.code(400).send({ error: 'Selecione a lotação.' });
    }
    if (escopo === 'funcionario' && !funcionarioId) {
      return reply.code(400).send({ error: 'Selecione o funcionário.' });
    }

    const filialId = request.user.role === 'admin'
      ? (request.query.filial_id ? Number(request.query.filial_id) : null)
      : (request.user.filial_id ?? null);

    const relatorio = await gerarRelatorioHorasExtras({
      empresaId: request.empresaId,
      filialId,
      lotacaoId: escopo === 'lotacao' ? lotacaoId : null,
      funcionarioId: escopo === 'funcionario' ? funcionarioId : null,
      inicio,
      fim,
    });

    if (escopo === 'funcionario' && relatorio.colaboradores.length === 0) {
      return reply.code(404).send({ error: 'Funcionário não encontrado.' });
    }

    return successResponse(relatorio);
  });
}
