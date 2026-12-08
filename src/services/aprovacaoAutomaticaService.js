import { FuncionarioRepository } from '../repositories/funcionarioRepository.js';
import { resolverParaFuncionario } from './cercaService.js';
import { EspelhoPontoService } from './espelhoPontoService.js';

const RAIO_TERRA_METROS = 6371000;

function distanciaMetros(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * RAIO_TERRA_METROS * Math.asin(Math.sqrt(a));
}

function hhmmParaMinutos(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** `data_hora_utc` ("YYYY-MM-DD HH:mm:ss") + fuso (horas, ex.: -4) -> data/hora local. */
function paraLocal(dataHoraUtc, fusoHoras) {
  const utcMs = new Date(`${String(dataHoraUtc).replace(' ', 'T')}Z`).getTime();
  const localMs = utcMs + Number(fusoHoras || 0) * 3600000;
  const iso = new Date(localMs).toISOString();
  return { data: iso.slice(0, 10), horaMinuto: iso.slice(11, 16) };
}

async function buscarEspelhoCache(cache, funcionarioId, empresaId, ano, mes) {
  const key = `${funcionarioId}-${ano}-${mes}`;
  if (!cache.has(key)) {
    cache.set(key, EspelhoPontoService.buildEspelho(funcionarioId, empresaId, ano, mes));
  }
  return cache.get(key);
}

/**
 * Regra de aprovação automática de batida mobile (dentro da cerca eletrônica,
 * quando exigida, E dentro da tolerância do turno em relação ao horário
 * previsto do dia). Qualquer situação que não dê pra confirmar com certeza
 * (sem horário previsto no dia, sem localização quando a cerca exige) fica
 * de fora — nunca aprova por omissão, só por regra realmente satisfeita.
 *
 * `cache` é um Map compartilhado entre as batidas de uma mesma chamada de
 * pull, pra não recalcular o espelho do mesmo funcionário/mês mais de uma vez.
 */
export async function avaliarBatidaAutomatica({ empresaId, funcionarioId, dataHoraUtc, fusoHoras, latitude, longitude }, cache) {
  const cerca = await resolverParaFuncionario(funcionarioId);
  if (cerca.validaLocalizacao) {
    if (latitude == null || longitude == null) {
      return { aprovado: false, motivo: 'Cerca eletrônica exigida, mas a batida não enviou localização.' };
    }
    const dentro = cerca.locais.some(
      (l) => distanciaMetros(Number(latitude), Number(longitude), l.latitude, l.longitude) <= l.raio_metros,
    );
    if (!dentro) return { aprovado: false, motivo: 'Fora da cerca eletrônica configurada.' };
  }

  const { data: dataLocal, horaMinuto } = paraLocal(dataHoraUtc, fusoHoras);
  const [ano, mes] = dataLocal.split('-').map(Number);

  const [espelho, turno] = await Promise.all([
    buscarEspelhoCache(cache, funcionarioId, empresaId, ano, mes),
    FuncionarioRepository.findTurnoJornada(funcionarioId, dataLocal),
  ]);

  const dia = espelho.dias.find((d) => d.data === dataLocal);
  const previstos = dia?.horarios_previstos ?? [];
  if (previstos.length === 0) {
    return { aprovado: false, motivo: 'Sem horário previsto para o dia (escala/turno não cobre esta data).' };
  }

  const minutoPunch = hhmmParaMinutos(horaMinuto);
  let melhorDelta = null;
  for (const hp of previstos) {
    const delta = minutoPunch - hhmmParaMinutos(hp);
    if (melhorDelta === null || Math.abs(delta) < Math.abs(melhorDelta)) melhorDelta = delta;
  }

  const toleranciaAtraso = Number(turno?.tolerancia_atraso_min) || 0;
  const toleranciaExtra = Number(turno?.tolerancia_extra_min) || 0;
  // delta > 0: bateu depois do previsto (atraso); delta < 0: bateu antes (adiantado)
  const dentroTolerancia = melhorDelta >= -toleranciaExtra && melhorDelta <= toleranciaAtraso;
  if (!dentroTolerancia) {
    return { aprovado: false, motivo: `Fora da tolerância (${melhorDelta > 0 ? '+' : ''}${melhorDelta} min do horário previsto).` };
  }

  return { aprovado: true, motivo: null };
}
