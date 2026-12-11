import { authenticate, empresaScope } from '../middlewares/auth.js';
import { successResponse } from '../utils/helpers.js';
import { FuncionarioRepository } from '../repositories/funcionarioRepository.js';
import { EmpresaRepository } from '../repositories/empresaRepository.js';
import { configWidget } from '../services/assistenteService.js';

export default async function assistenteRoutes(fastify) {
  fastify.addHook('preHandler', authenticate);
  fastify.addHook('preHandler', empresaScope);

  // ─── GET /assistente/widget ───────────────────────────────────────
  // { habilitado: false } ou { habilitado: true, ...config do widget do MyZap }
  fastify.get('/assistente/widget', async (request) => {
    const [funcionario, empresa] = await Promise.all([
      FuncionarioRepository.findById(request.user.id),
      EmpresaRepository.findById(request.empresaId),
    ]);
    const config = configWidget({
      funcionario,
      empresa,
      suporteSirrus: Boolean(request.user.suporte_sirrus),
    });
    return successResponse(config ? { habilitado: true, ...config } : { habilitado: false });
  });
}
