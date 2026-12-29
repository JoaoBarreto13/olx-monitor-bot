'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDatabase } = require('../src/db');
const { createLogger } = require('../src/logger');
const { createBotController } = require('../src/bot/telegram');

function createMockCtx(chatId, { text = null, data = null, username = 'tester' } = {}) {
  const replies = [];
  return {
    chat: { id: chatId },
    from: { id: chatId, username },
    message: text !== null ? { text } : undefined,
    callbackQuery: data !== null ? { data } : undefined,
    replies,
    async reply(msg, extra) {
      replies.push({ text: msg, extra });
    },
    async answerCallbackQuery() {},
  };
}

function flattenKeyboardTexts(replyMarkup) {
  if (!replyMarkup || !replyMarkup.inline_keyboard) return [];
  return replyMarkup.inline_keyboard.flat().map((btn) => btn.text);
}

describe('Fluxo Telegram /addfiltro e botões inline', () => {
  let tmpDir;
  let db;
  let controller;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-bot-test-'));
    db = await createDatabase({
      dbPath: path.join(tmpDir, 'bot.db'),
      dbDriver: 'auto',
      maxUsers: 6,
    });
    const logger = createLogger({ logDir: null, silent: true });
    controller = createBotController({
      db,
      config: { maxUsers: 6, intervaloDefault: 8, adminChatId: '999' },
      logger,
      getScheduler: () => ({ getStatus: () => ({ running: true }) }),
      getScraper: () => ({ isBrowserRunning: () => false }),
      sendMessageFn: async () => {},
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('usa botões exatos em Garantia/Envio/Região, rejeita "não" em texto livre, exige Confirmar e descarta em Cancelar', async () => {
    const chatId = 5001;

    await controller.handleTextMessage(createMockCtx(chatId, { text: '/addfiltro' }));
    await controller.handleTextMessage(createMockCtx(chatId, { text: 'rtx 3050' }));
    await controller.handleTextMessage(createMockCtx(chatId, { text: 'bomba, minerado' }));

    const ctxPrice = createMockCtx(chatId, { text: '1500' });
    await controller.handleTextMessage(ctxPrice);

    // Deve ter exibido exatamente "Só com", "Só sem", "Tanto faz" nesta ordem
    const garantiaReply = ctxPrice.replies[0];
    assert.deepEqual(flattenKeyboardTexts(garantiaReply.extra.reply_markup), [
      'Só com',
      'Só sem',
      'Tanto faz',
    ]);

    // Enviar "não" como texto livre em Garantia OLX NÃO deve mapear para "excluir" nem avançar!
    const ctxTextGarantia = createMockCtx(chatId, { text: 'não' });
    await controller.handleTextMessage(ctxTextGarantia);
    assert.match(ctxTextGarantia.replies[0].text, /use apenas os botões/i);
    assert.deepEqual(flattenKeyboardTexts(ctxTextGarantia.replies[1].extra.reply_markup), [
      'Só com',
      'Só sem',
      'Tanto faz',
    ]);

    // Clicar em "Tanto faz" -> garantia_olx="indiferente"
    const ctxClickGarantia = createMockCtx(chatId, { data: 'add:garantia:indiferente' });
    await controller.handleCallbackQuery(ctxClickGarantia);
    assert.deepEqual(flattenKeyboardTexts(ctxClickGarantia.replies[0].extra.reply_markup), [
      'Só com',
      'Só sem',
      'Tanto faz',
    ]);

    // Enviar "não" como texto livre em Envio OLX também é rejeitado
    const ctxTextEnvio = createMockCtx(chatId, { text: 'não' });
    await controller.handleTextMessage(ctxTextEnvio);
    assert.match(ctxTextEnvio.replies[0].text, /use apenas os botões/i);

    // Clicar em "Só sem" -> envio_olx="excluir"
    const ctxClickEnvio = createMockCtx(chatId, { data: 'add:envio:excluir' });
    await controller.handleCallbackQuery(ctxClickEnvio);
    assert.deepEqual(flattenKeyboardTexts(ctxClickEnvio.replies[0].extra.reply_markup), [
      'Brasil todo',
      'Escolher estados',
      'Escolher cidades',
    ]);

    // Enviar texto livre em Região escopo é rejeitado
    const ctxTextRegiao = createMockCtx(chatId, { text: 'não' });
    await controller.handleTextMessage(ctxTextRegiao);
    assert.match(ctxTextRegiao.replies[0].text, /use apenas os botões/i);

    // Escolher "Brasil todo"
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:regiao_escopo:brasil' }));
    // Escolher intervalo 8 min
    const ctxIntervalo = createMockCtx(chatId, { data: 'add:intervalo:8' });
    await controller.handleCallbackQuery(ctxIntervalo);

    // Resumo em linguagem natural deve aparecer com botões Confirmar/Cancelar/Editar
    const summaryReply = ctxIntervalo.replies[0];
    assert.match(summaryReply.text, /Garantia OLX: tanto faz \(não vou filtrar\)/);
    assert.match(summaryReply.text, /Envio OLX: só anúncios SEM envio/);
    assert.deepEqual(flattenKeyboardTexts(summaryReply.extra.reply_markup), [
      'Confirmar',
      'Cancelar',
      'Editar',
    ]);

    // NENHUM filtro foi gravado no banco ainda!
    assert.equal(db.listActiveFiltros().length, 0);

    // Enviar texto livre durante confirmação reexibe o resumo e os botões, sem gravar!
    const ctxConfirmText = createMockCtx(chatId, { text: 'sim confirma aí' });
    await controller.handleTextMessage(ctxConfirmText);
    assert.match(ctxConfirmText.replies[0].text, /Resumo do filtro/);
    assert.deepEqual(flattenKeyboardTexts(ctxConfirmText.replies[0].extra.reply_markup), [
      'Confirmar',
      'Cancelar',
      'Editar',
    ]);
    assert.equal(db.listActiveFiltros().length, 0);

    // Clicar em "Cancelar" descarta o filtro e não cria registro
    const ctxCancel = createMockCtx(chatId, { data: 'add:confirm:cancel' });
    await controller.handleCallbackQuery(ctxCancel);
    assert.match(ctxCancel.replies[0].text, /descartado/i);
    assert.equal(db.listActiveFiltros().length, 0);
  });

  it('grava filtro corretamente somente após clique em Confirmar (com Só com -> exigir e cidades + estados)', async () => {
    const chatId = 5002;
    await controller.handleTextMessage(createMockCtx(chatId, { text: '/addfiltro' }));
    await controller.handleTextMessage(createMockCtx(chatId, { text: 'rtx 3050' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:excluidas:skip' }));
    await controller.handleTextMessage(createMockCtx(chatId, { text: '1500' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:garantia:exigir' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:envio:indiferente' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:regiao_escopo:cidades' }));
    // Adiciona SP inteiro
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:cidade_uf:SP' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:regiao_cidades:add_uf:SP' }));
    // Adiciona Niterói/RJ
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:cidade_uf:RJ' }));
    await controller.handleTextMessage(createMockCtx(chatId, { text: 'Niterói' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:regiao_cidades:done' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:intervalo:6' }));

    assert.equal(db.listActiveFiltros().length, 0);

    const ctxConfirm = createMockCtx(chatId, { data: 'add:confirm:save' });
    await controller.handleCallbackQuery(ctxConfirm);
    assert.match(ctxConfirm.replies[0].text, /salvo com sucesso/i);

    const saved = db.listActiveFiltros();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].nome_item, 'rtx 3050');
    assert.equal(saved[0].preco_max, 1500);
    assert.equal(saved[0].garantia_olx, 'exigir');
    assert.equal(saved[0].envio_olx, 'indiferente');
    assert.equal(saved[0].escopo_regiao, 'cidades');
    assert.deepEqual(saved[0].estados, ['SP']);
    assert.deepEqual(saved[0].cidades, [{ uf: 'RJ', cidade: 'Niterói' }]);
    assert.equal(saved[0].intervalo_min, 6);
  });

  it('permite usar Editar na confirmação para alterar campo e voltar ao resumo antes de gravar', async () => {
    const chatId = 5003;
    await controller.handleTextMessage(createMockCtx(chatId, { text: '/addfiltro' }));
    await controller.handleTextMessage(createMockCtx(chatId, { text: 'rtx 3050' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:excluidas:skip' }));
    await controller.handleTextMessage(createMockCtx(chatId, { text: '1500' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:garantia:exigir' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:envio:exigir' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:regiao_escopo:brasil' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:intervalo:8' }));

    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:confirm:edit' }));
    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:edit_field:garantia_olx' }));
    const ctxAfterEdit = createMockCtx(chatId, { data: 'add:garantia:excluir' });
    await controller.handleCallbackQuery(ctxAfterEdit);

    assert.match(ctxAfterEdit.replies[0].text, /Garantia OLX: só anúncios SEM garantia/);
    assert.equal(db.listActiveFiltros().length, 0);

    await controller.handleCallbackQuery(createMockCtx(chatId, { data: 'add:confirm:save' }));
    const saved = db.listActiveFiltros();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].garantia_olx, 'excluir');
  });
});
