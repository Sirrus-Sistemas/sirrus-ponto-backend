// IPv6 instável na VPS (visto em produção: `fetch failed` / `AggregateError ETIMEDOUT`
// em internalConnectMultiple ao chamar a API do Ponto Mobile, e o mesmo ETIMEDOUT numa
// conexão MySQL totalmente separada no mesmo período — não é bug de um serviço
// específico, é o "happy eyeballs" do Node esperando o IPv6 falhar antes de cair pro
// IPv4). Força IPv4 primeiro pra toda resolução de DNS do processo.
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');

import Fastify from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';

import { testConnection, closePool } from './config/database.js';
import { errorHandler } from './middlewares/errorHandler.js';
import authRoutes from './routes/auth.js';
import funcionarioRoutes from './routes/funcionarios.js';
import cadastrosRoutes from './routes/cadastros.js';
import marcacaoRoutes from './routes/marcacoes.js';
import escalasRoutes from './routes/escalas.js';
import ocorrenciasRoutes from './routes/ocorrencias.js';
import mobileRoutes from './routes/mobile.js';
import municipiosRoutes from './routes/municipios.js';
import usuariosRoutes from './routes/usuarios.js';
import relogiosRoutes from './routes/relogios.js';
import adminRoutes from './routes/admin.js';
import auditoriaRoutes from './routes/auditoria.js';
import bancoHorasRoutes from './routes/bancoHoras.js';
import cercasRoutes from './routes/cercas.js';
import mteRoutes from './routes/mte.js';
import relatorioHorasExtrasRoutes from './routes/relatorioHorasExtras.js';
import fechamentoRoutes from './routes/fechamentos.js';
import assistenteRoutes from './routes/assistente.js';

const app = Fastify({
  logger: {
    level: process.env.NODE_ENV === 'development' ? 'info' : 'warn',
  },
  // Default (1MB) é curto demais para POST /relogios/marcacoes na primeira
  // sincronização de um relógio (pode importar anos de histórico de uma vez).
  bodyLimit: 10 * 1024 * 1024,
});

// ─── PLUGINS ──────────────────────────────────────────────────────────────
await app.register(cors, {
  origin: process.env.NODE_ENV === 'development' ? true : (process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',').map(o => o.trim()) : [/\.sirruscompleto\.com\.br$/]),
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  credentials: true,
});

await app.register(jwt, {
  secret: process.env.JWT_SECRET || 'dev-secret-troque-em-producao',
});

await app.register(rateLimit, {
  max: 500,
  timeWindow: '1 minute',
  keyGenerator: (request) => request.user?.id ?? request.ip,
});

// Upload manual de arquivo AFD (relógios sem rede, ex.: pen drive) — arquivos
// de um equipamento com histórico de anos podem passar de 1MB.
await app.register(multipart, {
  limits: { fileSize: 20 * 1024 * 1024 },
});

// ─── ERROR HANDLER ────────────────────────────────────────────────────────
app.setErrorHandler(errorHandler);

// ─── HEALTH CHECK ─────────────────────────────────────────────────────────
app.get('/health', async () => {
  return {
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  };
});

// ─── ROTAS (prefixo /api) ─────────────────────────────────────────────────
await app.register(authRoutes, { prefix: '/api' });
await app.register(funcionarioRoutes, { prefix: '/api' });
await app.register(cadastrosRoutes, { prefix: '/api' });
await app.register(marcacaoRoutes, { prefix: '/api' });
await app.register(escalasRoutes, { prefix: '/api' });
await app.register(ocorrenciasRoutes, { prefix: '/api' });
await app.register(mobileRoutes, { prefix: '/api' });
await app.register(municipiosRoutes, { prefix: '/api' });
await app.register(usuariosRoutes, { prefix: '/api' });
await app.register(relogiosRoutes, { prefix: '/api' });
await app.register(adminRoutes,   { prefix: '/api' });
await app.register(auditoriaRoutes, { prefix: '/api' });
await app.register(bancoHorasRoutes, { prefix: '/api' });
await app.register(cercasRoutes, { prefix: '/api' });
await app.register(mteRoutes, { prefix: '/api' });
await app.register(relatorioHorasExtrasRoutes, { prefix: '/api' });
await app.register(fechamentoRoutes, { prefix: '/api' });
await app.register(assistenteRoutes, { prefix: '/api' });

// ─── START ────────────────────────────────────────────────────────────────
const start = async () => {
  try {
    // Testa conexão com o banco
    await testConnection();
    app.log.info('✅ Conexão com MariaDB estabelecida');

    const port = Number(process.env.PORT) || 3000;
    const host = process.env.HOST || '0.0.0.0';

    await app.listen({ port, host });
    app.log.info(`🚀 Servidor rodando em http://${host}:${port}`);
    app.log.info(`📖 Endpoints disponíveis:`);
    app.log.info(`   POST   /api/auth/forgot-password`);
    app.log.info(`   POST   /api/auth/reset-password`);
    app.log.info(`   POST   /api/auth/login`);
    app.log.info(`   POST   /api/auth/refresh`);
    app.log.info(`   POST   /api/auth/logout`);
    app.log.info(`   PUT    /api/auth/change-password`);
    app.log.info(`   GET    /api/funcionarios`);
    app.log.info(`   GET    /api/funcionarios/me`);
    app.log.info(`   GET    /api/funcionarios/minha-equipe`);
    app.log.info(`   GET    /api/funcionarios/:id`);
    app.log.info(`   POST   /api/funcionarios`);
    app.log.info(`   PUT    /api/funcionarios/:id`);
    app.log.info(`   GET    /api/departamentos`);
    app.log.info(`   POST   /api/departamentos`);
    app.log.info(`   PUT    /api/departamentos/:id`);
    app.log.info(`   GET    /api/turnos`);
    app.log.info(`   POST   /api/turnos`);
    app.log.info(`   PUT    /api/turnos/:id`);
    app.log.info(`   GET    /api/feriados`);
    app.log.info(`   POST   /api/feriados`);
    app.log.info(`   POST   /api/marcacoes`);
    app.log.info(`   POST   /api/marcacoes`);
    app.log.info(`   GET    /api/marcacoes/espelho?ano=&mes=`);
    app.log.info(`   GET    /api/feriados?ano=`);
    app.log.info(`   POST   /api/feriados`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
};

// ─── GRACEFUL SHUTDOWN ────────────────────────────────────────────────────
const shutdown = async (signal) => {
  app.log.info(`${signal} recebido. Encerrando...`);
  await app.close();
  await closePool();
  process.exit(0);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start();
