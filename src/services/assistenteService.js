import crypto from 'crypto';
import { onlyCpfDigits } from '../utils/cpf.js';

// Assistente de suporte (Hermes) no widget do MyZap, liberado por usuário.
//
// .env:
//   ASSISTENTE_CPFS            CPFs que veem o widget, separados por vírgula
//   ASSISTENTE_CNPJS           opcional: só nessas empresas (vazio = qualquer uma)
//   ASSISTENTE_WIDGET_ID       data-public-id do widget no MyZap
//   ASSISTENTE_WIDGET_SEGREDO  chave que assina o usuarioExternoId; a mesma fica
//                              no conector do Hermes, que recusa id sem assinatura válida
// Sem CPFs, widget ou segredo, o assistente fica desligado para todos.

const so = (s) => String(s || '').replace(/\D/g, '');

function lista(env, normalizar, tamanho) {
  return new Set(String(process.env[env] || '').split(',').map(normalizar).filter((v) => v.length === tamanho));
}

/** Assinatura do id externo: HMAC-SHA256 de "pw.<funcionario>.<empresa>.<cnpj>", 32 hex. */
export function assinarIdExterno(funcionarioId, empresaId, cnpj, segredo = process.env.ASSISTENTE_WIDGET_SEGREDO) {
  const base = `pw.${funcionarioId}.${empresaId}.${so(cnpj)}`;
  const hmac = crypto.createHmac('sha256', segredo).update(base).digest('hex').slice(0, 32);
  return `${base}.${hmac}`;
}

/**
 * Configuração do widget para o usuário logado, ou null se ele não tem o assistente.
 * Login de suporte Sirrus (senha diária) não recebe: o técnico já fala com o
 * assistente pelo Mensageiro.
 */
export function configWidget({ funcionario, empresa, suporteSirrus }) {
  const segredo = process.env.ASSISTENTE_WIDGET_SEGREDO || '';
  const widgetId = process.env.ASSISTENTE_WIDGET_ID || '';
  if (segredo.length < 32 || !widgetId || suporteSirrus) return null;
  if (!funcionario || !empresa) return null;

  const cpfs = lista('ASSISTENTE_CPFS', onlyCpfDigits, 11);
  if (!cpfs.has(onlyCpfDigits(funcionario.cpf))) return null;
  const cnpjs = lista('ASSISTENTE_CNPJS', so, 14);
  if (cnpjs.size && !cnpjs.has(so(empresa.cnpj))) return null;

  const nomeEmpresa = empresa.nome_fantasia || empresa.razao_social || '';
  return {
    widgetId,
    visitanteId: `pontoweb-${funcionario.id}`,
    usuarioExternoId: assinarIdExterno(funcionario.id, empresa.id, empresa.cnpj, segredo),
    usuarioExternoNome: funcionario.nome,
    nome: `${funcionario.nome} - ${nomeEmpresa}`,
    contextoExterno: {
      sistema: 'ponto-web',
      empresa: nomeEmpresa,
      cnpj: so(empresa.cnpj),
      perfil: funcionario.role,
    },
  };
}
