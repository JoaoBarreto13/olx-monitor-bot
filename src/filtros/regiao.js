'use strict';

const UFS_BRASIL = [
  { uf: 'AC', nome: 'Acre', slug: 'estado-ac' },
  { uf: 'AL', nome: 'Alagoas', slug: 'estado-al' },
  { uf: 'AP', nome: 'Amapá', slug: 'estado-ap' },
  { uf: 'AM', nome: 'Amazonas', slug: 'estado-am' },
  { uf: 'BA', nome: 'Bahia', slug: 'estado-ba' },
  { uf: 'CE', nome: 'Ceará', slug: 'estado-ce' },
  { uf: 'DF', nome: 'Distrito Federal', slug: 'estado-df' },
  { uf: 'ES', nome: 'Espírito Santo', slug: 'estado-es' },
  { uf: 'GO', nome: 'Goiás', slug: 'estado-go' },
  { uf: 'MA', nome: 'Maranhão', slug: 'estado-ma' },
  { uf: 'MT', nome: 'Mato Grosso', slug: 'estado-mt' },
  { uf: 'MS', nome: 'Mato Grosso do Sul', slug: 'estado-ms' },
  { uf: 'MG', nome: 'Minas Gerais', slug: 'estado-mg' },
  { uf: 'PA', nome: 'Pará', slug: 'estado-pa' },
  { uf: 'PB', nome: 'Paraíba', slug: 'estado-pb' },
  { uf: 'PR', nome: 'Paraná', slug: 'estado-pr' },
  { uf: 'PE', nome: 'Pernambuco', slug: 'estado-pe' },
  { uf: 'PI', nome: 'Piauí', slug: 'estado-pi' },
  { uf: 'RJ', nome: 'Rio de Janeiro', slug: 'estado-rj' },
  { uf: 'RN', nome: 'Rio Grande do Norte', slug: 'estado-rn' },
  { uf: 'RS', nome: 'Rio Grande do Sul', slug: 'estado-rs' },
  { uf: 'RO', nome: 'Rondônia', slug: 'estado-ro' },
  { uf: 'RR', nome: 'Roraima', slug: 'estado-rr' },
  { uf: 'SC', nome: 'Santa Catarina', slug: 'estado-sc' },
  { uf: 'SP', nome: 'São Paulo', slug: 'estado-sp' },
  { uf: 'SE', nome: 'Sergipe', slug: 'estado-se' },
  { uf: 'TO', nome: 'Tocantins', slug: 'estado-to' },
];

const UF_SET = new Set(UFS_BRASIL.map((item) => item.uf));

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeUf(uf) {
  const clean = String(uf || '').trim().toUpperCase();
  return UF_SET.has(clean) ? clean : '';
}

function isBrasilValue(val) {
  return normalizeText(val) === 'brasil';
}

/**
 * Matches an ad location against a filter's region rules using OR semantics:
 * - If escopo_regiao === 'brasil', accepts any location.
 * - Accepts if ad's UF is in filtro.estados, OR
 * - Accepts if ad's (uf, cidade) matches a pair in filtro.cidades.
 */
function matchesRegiao(filtro, anuncio) {
  const escopo = normalizeText(filtro.escopo_regiao || 'brasil');
  if (escopo === 'brasil') {
    return true;
  }

  const adUf = normalizeUf(anuncio.estado || anuncio.uf);
  const adCidade = normalizeText(anuncio.cidade);

  const estados = Array.isArray(filtro.estados)
    ? filtro.estados.map(normalizeUf).filter(Boolean)
    : [];
  const cidades = Array.isArray(filtro.cidades) ? filtro.cidades : [];

  // Regra de OR: aceita se estado está em `estados` OU se par (uf, cidade) está em `cidades`
  if (adUf && estados.includes(adUf)) {
    return true;
  }

  if (escopo === 'cidades' && adUf && adCidade) {
    for (const pair of cidades) {
      if (!pair) continue;
      const pairUf = normalizeUf(pair.uf || pair.estado);
      const pairCidade = normalizeText(pair.cidade);
      if (pairUf && pairCidade && pairUf === adUf && pairCidade === adCidade) {
        return true;
      }
    }
  }

  return false;
}

function formatarRegiao(filtro) {
  const escopo = normalizeText(filtro.escopo_regiao || 'brasil');
  if (escopo === 'brasil') {
    return 'Brasil todo (qualquer estado)';
  }

  const estados = Array.isArray(filtro.estados)
    ? filtro.estados.map(normalizeUf).filter(Boolean)
    : [];
  const cidades = Array.isArray(filtro.cidades) ? filtro.cidades : [];

  const partes = [];
  if (estados.length > 0) {
    partes.push(`qualquer cidade em ${estados.join(', ')}`);
  }
  if (escopo === 'cidades' && cidades.length > 0) {
    const listaCidades = cidades.map((c) => `${String(c.cidade).trim()}/${normalizeUf(c.uf)}`);
    partes.push(listaCidades.join(', '));
  }

  if (partes.length === 0) {
    return 'Nenhuma região selecionada';
  }
  return partes.join(' + ');
}

module.exports = {
  UFS_BRASIL,
  UF_SET,
  normalizeText,
  normalizeUf,
  isBrasilValue,
  matchesRegiao,
  formatarRegiao,
};
