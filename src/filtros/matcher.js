'use strict';

const { normalizeText, isBrasilValue, matchesRegiao, formatarRegiao } = require('./regiao');

const VALID_TRI_STATES = new Set(['exigir', 'excluir', 'indiferente']);

/**
 * Normalizes flag values. Follows the general rule:
 * "Brasil" always means "no filter in this aspect" -> "indiferente".
 */
function normalizeTriState(value) {
  if (!value) return 'indiferente';
  const norm = normalizeText(value);
  if (norm === 'brasil' || norm === 'tanto faz' || norm === 'indiferente') {
    return 'indiferente';
  }
  if (VALID_TRI_STATES.has(norm)) {
    return norm;
  }
  throw new Error(`Valor inválido para filtro booleano tri-estado: "${value}"`);
}

function parseExcludedWords(input) {
  if (Array.isArray(input)) {
    return input.map((w) => String(w).trim()).filter(Boolean);
  }
  if (typeof input !== 'string') return [];
  return input
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean);
}

function matchesTitle(nomeItem, palavrasExcluidas, titulo) {
  const normTitle = normalizeText(titulo);
  if (!normTitle) return false;

  const requiredTokens = normalizeText(nomeItem)
    .split(/\s+/)
    .filter(Boolean);

  if (requiredTokens.length === 0) return false;

  for (const token of requiredTokens) {
    if (!normTitle.includes(token)) {
      return false;
    }
  }

  const excluded = parseExcludedWords(palavrasExcluidas);
  for (const exWord of excluded) {
    const normEx = normalizeText(exWord);
    if (normEx && normTitle.includes(normEx)) {
      return false;
    }
  }

  return true;
}

function matchesPrice(precoMax, precoAnuncio) {
  if (precoMax === null || precoMax === undefined) return true;
  const max = Number(precoMax);
  if (!Number.isFinite(max) || max <= 0) return false;

  if (precoAnuncio === null || precoAnuncio === undefined) return false;
  const preco = Number(precoAnuncio);
  if (!Number.isFinite(preco) || preco < 0) return false;

  // Regra de negócio: "Abaixo de Y" = preço estritamente menor que Y.
  return preco < max;
}

function matchesTriStateFlag(rule, flagValue) {
  const normalizedRule = normalizeTriState(rule);
  if (normalizedRule === 'indiferente') return true;
  const active = Boolean(flagValue);
  if (normalizedRule === 'exigir') return active === true;
  if (normalizedRule === 'excluir') return active === false;
  return false;
}

function matchesFiltro(filtro, anuncio) {
  if (!filtro || !anuncio) return false;

  if (!matchesTitle(filtro.nome_item, filtro.palavras_excluidas, anuncio.titulo)) {
    return false;
  }

  if (!matchesPrice(filtro.preco_max, anuncio.preco)) {
    return false;
  }

  if (!matchesTriStateFlag(filtro.garantia_olx, anuncio.garantia_olx)) {
    return false;
  }

  if (!matchesTriStateFlag(filtro.envio_olx, anuncio.envio_olx)) {
    return false;
  }

  const regiaoFiltro = isBrasilValue(filtro.escopo_regiao)
    ? { ...filtro, escopo_regiao: 'brasil' }
    : filtro;

  if (!matchesRegiao(regiaoFiltro, anuncio)) {
    return false;
  }

  return true;
}

function formatarTriState(campoLabel, valor) {
  const norm = normalizeTriState(valor);
  const sufixo = campoLabel.toLowerCase().includes('garantia') ? 'garantia' : 'envio';
  if (norm === 'indiferente') {
    return `${campoLabel}: tanto faz (não vou filtrar)`;
  }
  if (norm === 'exigir') {
    return `${campoLabel}: só anúncios COM ${sufixo}`;
  }
  return `${campoLabel}: só anúncios SEM ${sufixo}`;
}

function formatarPrecoBRL(valor) {
  const num = Number(valor);
  if (!Number.isFinite(num)) return 'inválido';
  return num.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

/**
 * Generates a natural-language summary from the exact in-memory filter object.
 * Single source of truth for preview/confirmation and /listarfiltros.
 */
function formatarResumoFiltro(filtro) {
  const excluidas = parseExcludedWords(filtro.palavras_excluidas);
  const excluidasTexto = excluidas.length > 0 ? excluidas.join(', ') : 'nenhuma';
  const intervalo = Number(filtro.intervalo_min || 8);

  const lines = [
    `Item: ${filtro.nome_item}`,
    `Palavras excludentes: ${excluidasTexto}`,
    `Preço máximo: abaixo de ${formatarPrecoBRL(filtro.preco_max)}`,
    formatarTriState('Garantia OLX', filtro.garantia_olx),
    formatarTriState('Envio OLX', filtro.envio_olx),
    `Região: ${formatarRegiao(filtro)}`,
    `Intervalo de checagem: a cada ${intervalo} minutos`,
  ];

  return lines.join('\n');
}

module.exports = {
  normalizeTriState,
  parseExcludedWords,
  matchesTitle,
  matchesPrice,
  matchesTriStateFlag,
  matchesFiltro,
  formatarTriState,
  formatarPrecoBRL,
  formatarResumoFiltro,
};
