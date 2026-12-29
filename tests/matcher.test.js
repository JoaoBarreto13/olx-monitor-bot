'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  matchesFiltro,
  normalizeTriState,
  formatarResumoFiltro,
} = require('../src/filtros/matcher');

describe('Matcher de Filtros', () => {
  it('aplica corretamente o cenário completo RTX 3050 com estados=["SP"] e cidades=[Niterói/RJ]', () => {
    const filtro = {
      nome_item: 'rtx 3050',
      palavras_excluidas: ['bomba', 'minerado'],
      preco_max: 1500,
      garantia_olx: 'exigir',
      envio_olx: 'indiferente',
      escopo_regiao: 'cidades',
      estados: ['SP'],
      cidades: [{ uf: 'RJ', cidade: 'Niterói' }],
      intervalo_min: 8,
    };

    // Aceita qualquer cidade em SP com garantia ativa e sem envio
    assert.equal(
      matchesFiltro(filtro, {
        id: '1',
        titulo: 'Placa de Vídeo RTX 3050 8GB Asus',
        preco: 1499,
        estado: 'SP',
        cidade: 'Campinas',
        garantia_olx: true,
        envio_olx: false,
      }),
      true
    );

    // Aceita Niterói/RJ com garantia ativa e envio ativo (envio é indiferente)
    assert.equal(
      matchesFiltro(filtro, {
        id: '2',
        titulo: 'NVIDIA GeForce RTX 3050 Ventus',
        preco: 1200,
        estado: 'RJ',
        cidade: 'Niteroi',
        garantia_olx: true,
        envio_olx: true,
      }),
      true
    );

    // Rejeita outra cidade do RJ
    assert.equal(
      matchesFiltro(filtro, {
        id: '3',
        titulo: 'RTX 3050 8GB',
        preco: 1200,
        estado: 'RJ',
        cidade: 'Rio de Janeiro',
        garantia_olx: true,
        envio_olx: true,
      }),
      false
    );

    // Rejeita outro estado (MG)
    assert.equal(
      matchesFiltro(filtro, {
        id: '4',
        titulo: 'RTX 3050 8GB',
        preco: 1200,
        estado: 'MG',
        cidade: 'Belo Horizonte',
        garantia_olx: true,
        envio_olx: true,
      }),
      false
    );

    // Rejeita sem garantia (garantia_olx="exigir")
    assert.equal(
      matchesFiltro(filtro, {
        id: '5',
        titulo: 'RTX 3050 8GB',
        preco: 1200,
        estado: 'SP',
        cidade: 'São Paulo',
        garantia_olx: false,
        envio_olx: true,
      }),
      false
    );

    // Rejeita preço igual ou acima de 1500 (estritamente menor)
    assert.equal(
      matchesFiltro(filtro, {
        id: '6',
        titulo: 'RTX 3050 8GB',
        preco: 1500,
        estado: 'SP',
        cidade: 'São Paulo',
        garantia_olx: true,
        envio_olx: true,
      }),
      false
    );

    // Rejeita palavra excludente
    assert.equal(
      matchesFiltro(filtro, {
        id: '7',
        titulo: 'RTX 3050 8GB nunca foi minerado',
        preco: 1200,
        estado: 'SP',
        cidade: 'São Paulo',
        garantia_olx: true,
        envio_olx: true,
      }),
      false
    );
  });

  it('aceita qualquer localização quando escopo_regiao="brasil"', () => {
    const filtro = {
      nome_item: 'switch oled',
      palavras_excluidas: [],
      preco_max: 2000,
      garantia_olx: 'indiferente',
      envio_olx: 'indiferente',
      escopo_regiao: 'brasil',
      estados: ['SP'], // deve ser ignorado quando escopo é brasil
      cidades: [],
    };

    assert.equal(
      matchesFiltro(filtro, {
        id: '10',
        titulo: 'Nintendo Switch OLED',
        preco: 1800,
        estado: 'AM',
        cidade: 'Manaus',
        garantia_olx: false,
        envio_olx: false,
      }),
      true
    );
  });

  it('trata "Brasil" em garantia_olx e envio_olx como indiferente', () => {
    assert.equal(normalizeTriState('Brasil'), 'indiferente');
    assert.equal(normalizeTriState('brasil'), 'indiferente');
  });

  it('garantia_olx="indiferente" aceita com e sem garantia; "excluir" rejeita com garantia', () => {
    const base = {
      nome_item: 'ssd 1tb',
      palavras_excluidas: [],
      preco_max: 500,
      envio_olx: 'indiferente',
      escopo_regiao: 'brasil',
      estados: [],
      cidades: [],
    };

    const fIndif = { ...base, garantia_olx: 'indiferente' };
    assert.equal(
      matchesFiltro(fIndif, { id: '1', titulo: 'SSD 1TB', preco: 300, estado: 'SP', cidade: 'SP', garantia_olx: true, envio_olx: false }),
      true
    );
    assert.equal(
      matchesFiltro(fIndif, { id: '2', titulo: 'SSD 1TB', preco: 300, estado: 'SP', cidade: 'SP', garantia_olx: false, envio_olx: true }),
      true
    );

    const fExcluir = { ...base, garantia_olx: 'excluir' };
    assert.equal(
      matchesFiltro(fExcluir, { id: '3', titulo: 'SSD 1TB', preco: 300, estado: 'SP', cidade: 'SP', garantia_olx: true, envio_olx: true }),
      false
    );
    assert.equal(
      matchesFiltro(fExcluir, { id: '4', titulo: 'SSD 1TB', preco: 300, estado: 'SP', cidade: 'SP', garantia_olx: false, envio_olx: false }),
      true
    );
  });

  it('gera resumo em linguagem natural exatamente conforme especificado', () => {
    const resumo = formatarResumoFiltro({
      nome_item: 'rtx 3050',
      palavras_excluidas: ['bomba'],
      preco_max: 1500,
      garantia_olx: 'indiferente',
      envio_olx: 'excluir',
      escopo_regiao: 'cidades',
      estados: ['SP'],
      cidades: [{ uf: 'RJ', cidade: 'Niterói' }],
      intervalo_min: 8,
    });

    assert.match(resumo, /Garantia OLX: tanto faz \(não vou filtrar\)/);
    assert.match(resumo, /Envio OLX: só anúncios SEM envio/);
    assert.match(resumo, /qualquer cidade em SP \+ Niterói\/RJ/);
  });
});
