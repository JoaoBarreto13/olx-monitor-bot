'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDatabase } = require('../src/db');
const { createLogger } = require('../src/logger');
const { createScheduler, computeBackoffMs } = require('../src/scheduler');
const {
  parseOlxHtml,
  detectBlockOrCaptcha,
  buildSearchTargets,
  buildSearchUrl,
  OlxBlockedError,
  OlxLayoutError,
} = require('../src/scraper/olx');

describe('Scraper Parser e Scheduler', () => {
  it('extrai anúncios corretamente de __NEXT_DATA__ e detecta bloqueio/captcha', () => {
    const fakeNextData = {
      props: {
        pageProps: {
          totalOfAds: 2,
          pageSize: 50,
          page: 1,
          ads: [
            {
              listId: 123456789,
              subject: 'RTX 3050 8GB Galax',
              price: 'R$ 1.350',
              url: 'https://sp.olx.com.br/sao-paulo-e-regiao/informatica/rtx-3050-123456789',
              locationDetails: { uf: 'SP', municipality: 'São Paulo' },
              olxPay: { enabled: true },
              olxDelivery: { enabled: true },
            },
            {
              listId: 987654321,
              subject: 'RTX 3050 Seminova',
              price: 'R$ 1.400',
              url: 'https://rj.olx.com.br/rio-de-janeiro-e-regiao/informatica/rtx-3050-987654321',
              location: 'Niterói, RJ',
              olxPay: false,
              olxDelivery: false,
            },
          ],
        },
      },
    };

    const html = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
      fakeNextData
    )}</script></body></html>`;

    const parsed = parseOlxHtml(html);
    assert.equal(parsed.foundContainer, true);
    assert.equal(parsed.ads.length, 2);
    assert.equal(parsed.ads[0].id, '123456789');
    assert.equal(parsed.ads[0].preco, 1350);
    assert.equal(parsed.ads[0].estado, 'SP');
    assert.equal(parsed.ads[0].cidade, 'São Paulo');
    assert.equal(parsed.ads[0].garantia_olx, true);
    assert.equal(parsed.ads[0].envio_olx, true);

    assert.equal(parsed.ads[1].estado, 'RJ');
    assert.equal(parsed.ads[1].cidade, 'Niterói');
    assert.equal(parsed.ads[1].garantia_olx, false);

    assert.ok(detectBlockOrCaptcha({ status: 403, title: 'Forbidden', html: '' }));
    assert.ok(detectBlockOrCaptcha({ status: 200, title: 'Just a moment...', html: 'cf-challenge' }));
    assert.equal(detectBlockOrCaptcha({ status: 200, title: 'OLX Brasil', html }), null);
  });

  it('constrói URLs de busca com o máximo de filtros na query e paths por UF', () => {
    const targets = buildSearchTargets({
      escopo_regiao: 'cidades',
      estados: ['SP'],
      cidades: [{ uf: 'RJ', cidade: 'Niterói' }],
    });
    assert.equal(targets.length, 2);
    const url = buildSearchUrl(targets[0].basePath, { nome_item: 'rtx 3050', preco_max: 1500 }, 2);
    assert.match(url, /estado-sp/);
    assert.match(url, /q=rtx\+3050/);
    assert.match(url, /pe=1500/);
    assert.match(url, /o=2/);
  });

  it('primeira checagem notifica todos os compatíveis, segunda não repete, e falha não marca como visto', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-sched-test-'));
    const db = await createDatabase({ dbPath: path.join(tmpDir, 'sched.db'), dbDriver: 'auto' });
    const logger = createLogger({ logDir: null, silent: true });

    const adminAlerts = [];
    logger.setAdminNotifier(async (msg) => adminAlerts.push(msg));

    const { user: u1 } = db.registerUser('111', 'u1');
    const f1 = db.createFiltro(u1.id, {
      nome_item: 'rtx 3050',
      palavras_excluidas: [],
      preco_max: 1500,
      garantia_olx: 'indiferente',
      envio_olx: 'indiferente',
      escopo_regiao: 'brasil',
      estados: [],
      cidades: [],
      intervalo_min: 5,
    });

    const adsPool = [
      { id: '101', titulo: 'RTX 3050 A', preco: 1200, url: 'https://olx.com.br/101', estado: 'SP', cidade: 'SP', garantia_olx: true, envio_olx: true },
      { id: '102', titulo: 'RTX 3050 B', preco: 1300, url: 'https://olx.com.br/102', estado: 'RJ', cidade: 'RJ', garantia_olx: false, envio_olx: false },
      { id: '103', titulo: 'RTX 3050 Cara', preco: 1800, url: 'https://olx.com.br/103', estado: 'SP', cidade: 'SP', garantia_olx: true, envio_olx: true },
    ];

    const sent = [];
    let failOnId = null;

    const scheduler = createScheduler({
      db,
      scraper: {
        async searchAds() {
          return adsPool;
        },
        isBrowserRunning: () => true,
      },
      notifier: {
        async notifyAd(chatId, filtro, ad) {
          if (failOnId === ad.id) {
            throw new Error('Telegram timeout');
          }
          sent.push({ chatId, filtroId: filtro.id, adId: ad.id });
        },
      },
      logger,
      config: { intervaloDefault: 8, schedulerTickMs: 30000 },
    });

    // Primeira checagem: falha no 102 para garantir que 101 é marcado mas 102 NÃO é marcado
    failOnId = '102';
    const r1 = await scheduler.runFilterCheck(db.getFiltroById(f1.id));
    assert.equal(r1.notifiedCount, 1);
    assert.equal(r1.failedCount, 1);
    assert.equal(db.hasAnuncioVisto(u1.id, f1.id, '101'), true);
    assert.equal(db.hasAnuncioVisto(u1.id, f1.id, '102'), false);
    assert.equal(adminAlerts.length, 1);

    // Segunda checagem sem falha: 101 não repete, 102 é enviado agora
    failOnId = null;
    const r2 = await scheduler.runFilterCheck(db.getFiltroById(f1.id));
    assert.equal(r2.notifiedCount, 1);
    assert.equal(sent.filter((s) => s.adId === '101').length, 1);
    assert.equal(sent.filter((s) => s.adId === '102').length, 1);

    // Terceira checagem: zero novas notificações
    const r3 = await scheduler.runFilterCheck(db.getFiltroById(f1.id));
    assert.equal(r3.notifiedCount, 0);

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('aplica backoff exponencial em bloqueio OLX e alerta admin em erro de layout', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-backoff-test-'));
    const db = await createDatabase({ dbPath: path.join(tmpDir, 'b.db'), dbDriver: 'auto' });
    const logger = createLogger({ logDir: null, silent: true });

    const adminAlerts = [];
    logger.setAdminNotifier(async (msg) => adminAlerts.push(msg));

    const { user } = db.registerUser('222', 'u2');
    const filtro = db.createFiltro(user.id, {
      nome_item: 'rtx 3050',
      palavras_excluidas: [],
      preco_max: 1500,
      garantia_olx: 'indiferente',
      envio_olx: 'indiferente',
      escopo_regiao: 'brasil',
      estados: [],
      cidades: [],
      intervalo_min: 5,
    });

    let errorToThrow = new OlxBlockedError('HTTP 403', { status: 403 });
    const scheduler = createScheduler({
      db,
      scraper: {
        async searchAds() {
          throw errorToThrow;
        },
        isBrowserRunning: () => false,
      },
      notifier: { async notifyAd() {} },
      logger,
      config: { intervaloDefault: 8, schedulerTickMs: 30000 },
    });

    await assert.rejects(() => scheduler.runFilterCheck(filtro), OlxBlockedError);
    assert.ok(scheduler.getStatus().backoffUntil !== null);
    assert.equal(computeBackoffMs(1), 5 * 60 * 1000);
    assert.equal(computeBackoffMs(2), 10 * 60 * 1000);
    assert.equal(computeBackoffMs(3), 20 * 60 * 1000);

    errorToThrow = new OlxLayoutError('Layout mudou');
    await assert.rejects(() => scheduler.runFilterCheck(filtro), OlxLayoutError);
    assert.equal(adminAlerts.length, 2);

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('isola notificações entre 2 usuários com 2 filtros diferentes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-2users-test-'));
    const db = await createDatabase({ dbPath: path.join(tmpDir, '2u.db'), dbDriver: 'auto' });
    const logger = createLogger({ logDir: null, silent: true });

    const { user: u1 } = db.registerUser('10001', 'alice');
    const { user: u2 } = db.registerUser('10002', 'bob');

    db.createFiltro(u1.id, {
      nome_item: 'rtx 3050',
      palavras_excluidas: [],
      preco_max: 1500,
      garantia_olx: 'indiferente',
      envio_olx: 'indiferente',
      escopo_regiao: 'brasil',
      estados: [],
      cidades: [],
      intervalo_min: 5,
    });
    db.createFiltro(u2.id, {
      nome_item: 'iphone 13',
      palavras_excluidas: [],
      preco_max: 3000,
      garantia_olx: 'indiferente',
      envio_olx: 'indiferente',
      escopo_regiao: 'brasil',
      estados: [],
      cidades: [],
      intervalo_min: 5,
    });

    const sentByUser = { '10001': [], '10002': [] };
    const scheduler = createScheduler({
      db,
      scraper: {
        async searchAds(filtro) {
          if (filtro.nome_item.includes('rtx')) {
            return [
              { id: 'A1', titulo: 'RTX 3050 8GB', preco: 1300, url: 'https://olx.com.br/a1', estado: 'SP', cidade: 'SP', garantia_olx: true, envio_olx: true },
            ];
          }
          return [
            { id: 'B1', titulo: 'iPhone 13 128GB', preco: 2500, url: 'https://olx.com.br/b1', estado: 'RJ', cidade: 'RJ', garantia_olx: true, envio_olx: true },
          ];
        },
        isBrowserRunning: () => true,
      },
      notifier: {
        async notifyAd(chatId, filtro, ad) {
          sentByUser[String(chatId)].push({ filtroId: filtro.id, adId: ad.id });
        },
      },
      logger,
      config: { intervaloDefault: 8, schedulerTickMs: 30000 },
    });

    await scheduler.tick();
    assert.deepEqual(sentByUser['10001'].map((x) => x.adId), ['A1']);
    assert.deepEqual(sentByUser['10002'].map((x) => x.adId), ['B1']);

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('(a) sucesso seguido de restart não repete anúncios já vistos e respeita proxima_checagem_at se intervalo não venceu', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-a-test-'));
    const dbPath = path.join(tmpDir, 'a.db');
    let clock = 1_700_000_000_000;
    const nowFn = () => clock;

    let db = await createDatabase({ dbPath, dbDriver: 'auto' });
    const logger = createLogger({ logDir: null, silent: true });
    const { user } = db.registerUser('20001', 'alice');
    const filtro = db.createFiltro(user.id, {
      nome_item: 'rtx 3050',
      palavras_excluidas: [],
      preco_max: 1500,
      garantia_olx: 'indiferente',
      envio_olx: 'indiferente',
      escopo_regiao: 'brasil',
      estados: [],
      cidades: [],
      intervalo_min: 8,
    });

    const ads = [
      { id: '701', titulo: 'RTX 3050 Top', preco: 1300, url: 'https://olx.com.br/701', estado: 'SP', cidade: 'SP', garantia_olx: true, envio_olx: true },
    ];
    const sent = [];

    let scheduler = createScheduler({
      db,
      scraper: { async searchAds() { return ads; }, isBrowserRunning: () => true },
      notifier: {
        async notifyAd(chatId, f, ad) { sent.push(ad.id); },
        async sendAdminMessage() {},
      },
      logger,
      config: { intervaloDefault: 8, schedulerTickMs: 30000 },
      nowFn,
    });

    await scheduler.runFilterCheck(db.getFiltroById(filtro.id));
    assert.deepEqual(sent, ['701']);
    const persisted = db.getFiltroById(filtro.id);
    assert.equal(persisted.backoff_nivel, 0);
    assert.equal(persisted.ultimo_erro_tipo, null);
    assert.equal(persisted.proxima_checagem_at, clock + 8 * 60_000);
    scheduler.stop();
    db.close();

    // Reinício 60 segundos depois (antes de vencer os 8 min)
    clock += 60_000;
    db = await createDatabase({ dbPath, dbDriver: 'auto' });
    const bootMsgs = [];
    scheduler = createScheduler({
      db,
      scraper: { async searchAds() { return ads; }, isBrowserRunning: () => true },
      notifier: {
        async notifyAd(chatId, f, ad) { sent.push(ad.id); },
        async sendAdminMessage(msg) { bootMsgs.push(msg); },
      },
      logger,
      config: { intervaloDefault: 8, schedulerTickMs: 30000 },
      nowFn,
    });

    const bootReport = await scheduler.initBoot({ scheduleTimers: false });
    assert.equal(bootReport.planItems.length, 1);
    assert.equal(bootReport.planItems[0].action, 'schedule');
    assert.equal(bootReport.planItems[0].delayMs, 7 * 60_000);
    assert.equal(scheduler.isFilterDue(db.getFiltroById(filtro.id), clock), false);
    assert.equal(bootMsgs.length, 1);
    assert.match(bootMsgs[0], /Bot reiniciado às \d{2}:\d{2}\. 1 filtros ativos/);

    // Quando o intervalo vence, executa mas não repete 701
    clock += 7 * 60_000;
    assert.equal(scheduler.isFilterDue(db.getFiltroById(filtro.id), clock), true);
    await scheduler.tick();
    assert.deepEqual(sent, ['701']);

    scheduler.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('(b) OlxBlockedError no nível 2 + restart respeita backoff do nível 2 (10 min), não volta para 5 min, e faz cap no nível 5 (60 min)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-b-test-'));
    const dbPath = path.join(tmpDir, 'b.db');
    let clock = 1_700_000_000_000;
    const nowFn = () => clock;

    let db = await createDatabase({ dbPath, dbDriver: 'auto' });
    const logger = createLogger({ logDir: null, silent: true });
    logger.setDbLogger(db);

    const { user } = db.registerUser('20002', 'bob');
    const filtro = db.createFiltro(user.id, {
      nome_item: 'rtx 3050',
      palavras_excluidas: [],
      preco_max: 1500,
      garantia_olx: 'indiferente',
      envio_olx: 'indiferente',
      escopo_regiao: 'brasil',
      estados: [],
      cidades: [],
      intervalo_min: 8,
    });

    let scheduler = createScheduler({
      db,
      scraper: {
        async searchAds() { throw new OlxBlockedError('HTTP 403', { status: 403 }); },
        isBrowserRunning: () => false,
      },
      notifier: { async notifyAd() {}, async sendAdminMessage() {} },
      logger,
      config: { intervaloDefault: 8, schedulerTickMs: 30000 },
      nowFn,
    });

    // 1º bloqueio -> nível 1 (5 min)
    await assert.rejects(() => scheduler.runFilterCheck(db.getFiltroById(filtro.id)), OlxBlockedError);
    assert.equal(db.getFiltroById(filtro.id).backoff_nivel, 1);

    // 2º bloqueio -> nível 2 (10 min)
    clock += 5 * 60_000;
    await assert.rejects(() => scheduler.runFilterCheck(db.getFiltroById(filtro.id)), OlxBlockedError);
    const afterLvl2 = db.getFiltroById(filtro.id);
    assert.equal(afterLvl2.backoff_nivel, 2);
    assert.equal(afterLvl2.ultimo_erro_tipo, 'block');
    assert.equal(afterLvl2.proxima_checagem_at, clock + 10 * 60_000);
    scheduler.stop();
    db.close();

    // Restart 2 min após o bloqueio nível 2: deve esperar os 8 min restantes (não 5 min nem 0)
    clock += 2 * 60_000;
    db = await createDatabase({ dbPath, dbDriver: 'auto' });
    logger.setDbLogger(db);
    const bootMsgs = [];
    scheduler = createScheduler({
      db,
      scraper: {
        async searchAds() { throw new OlxBlockedError('HTTP 403', { status: 403 }); },
        isBrowserRunning: () => false,
      },
      notifier: {
        async notifyAd() {},
        async sendAdminMessage(m) { bootMsgs.push(m); },
      },
      logger,
      config: { intervaloDefault: 8, schedulerTickMs: 30000 },
      nowFn,
    });

    const report = await scheduler.initBoot({ scheduleTimers: false });
    assert.equal(report.planItems[0].action, 'schedule');
    assert.equal(report.planItems[0].delayMs, 8 * 60_000);
    assert.equal(report.planItems[0].retryImediato, false);
    assert.match(bootMsgs[0], /em 8 min \(último erro: block\)/);

    // Verificar cap no nível 5 (60 min)
    assert.equal(computeBackoffMs(5), 60 * 60_000);
    assert.equal(computeBackoffMs(6), 60 * 60_000);

    scheduler.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('(c) crash de runtime sem block -> 1 retry imediato no boot, e se falhar não repete retry imediato', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-c-test-'));
    const dbPath = path.join(tmpDir, 'c.db');
    let clock = 1_700_000_000_000;
    const nowFn = () => clock;

    let db = await createDatabase({ dbPath, dbDriver: 'auto' });
    const logger = createLogger({ logDir: null, silent: true });
    const { user } = db.registerUser('20003', 'carol');
    const filtro = db.createFiltro(user.id, {
      nome_item: 'rtx 3050',
      palavras_excluidas: [],
      preco_max: 1500,
      garantia_olx: 'indiferente',
      envio_olx: 'indiferente',
      escopo_regiao: 'brasil',
      estados: [],
      cidades: [],
      intervalo_min: 8,
    });

    // Simula erro de runtime gravado antes do crash
    db.updateFiltroBeforeCheck(filtro.id, clock);
    db.updateFiltroAfterError(filtro.id, {
      backoffNivel: 1,
      ultimoErroTipo: 'runtime',
      proximaChecagemAtMs: clock + 8 * 60_000,
    });
    db.close();

    // Restart 30s depois -> caso (3) deve ignorar proxima_checagem_at e disparar 1 retry imediato
    clock += 30_000;
    db = await createDatabase({ dbPath, dbDriver: 'auto' });
    const bootMsgs = [];
    let scrapeCalls = 0;
    const scheduler = createScheduler({
      db,
      scraper: {
        async searchAds() {
          scrapeCalls += 1;
          throw new Error('Chromium crashed');
        },
        isBrowserRunning: () => false,
      },
      notifier: {
        async notifyAd() {},
        async sendAdminMessage(m) { bootMsgs.push(m); },
      },
      logger,
      config: { intervaloDefault: 8, schedulerTickMs: 30000 },
      nowFn,
    });

    const report = await scheduler.initBoot({ scheduleTimers: false });
    assert.equal(report.planItems[0].action, 'run_now');
    assert.equal(report.planItems[0].retryImediato, true);
    assert.match(bootMsgs[0], /agora \(último erro: runtime, retry imediato\)/);

    // Executa o retry imediato e falha novamente
    await assert.rejects(() => scheduler.runFilterCheck(report.planItems[0].filtro), /Chromium crashed/);
    assert.equal(scrapeCalls, 1);

    // Na mesma sessão de boot, avaliar novamente NÃO dispara outro retry imediato (flag em memória)
    const freshFiltro = db.getFiltroById(filtro.id);
    const sameBootSecondEval = scheduler.evaluateBootPlanForFilter(freshFiltro, {
      nowMs: clock,
      isCrashLoop: false,
      globalBackoffMs: 0,
    });
    assert.equal(sameBootSecondEval.action, 'schedule');
    assert.equal(sameBootSecondEval.retryImediato, false);
    assert.equal(scheduler.isFilterDue(freshFiltro, clock), false);

    // Simula um SEGUNDO boot logo após o retry imediato falhar (apenas 2 boots no histórico -> sem loop de crash)
    scheduler.stop();
    db.close();

    clock += 30_000;
    db = await createDatabase({ dbPath, dbDriver: 'auto' });
    const secondBootMsgs = [];
    const scheduler2 = createScheduler({
      db,
      scraper: {
        async searchAds() {
          scrapeCalls += 1;
          return [];
        },
        isBrowserRunning: () => false,
      },
      notifier: {
        async notifyAd() {},
        async sendAdminMessage(m) { secondBootMsgs.push(m); },
      },
      logger,
      config: { intervaloDefault: 8, schedulerTickMs: 30000 },
      nowFn,
    });

    const report2 = await scheduler2.initBoot({ scheduleTimers: false });
    assert.equal(report2.crashLoopActive, false);
    assert.equal(report2.planItems[0].action, 'schedule');
    assert.equal(report2.planItems[0].retryImediato, false);
    assert.equal(report2.planItems[0].delayMs, 7 * 60_000 + 30_000);
    assert.equal(scheduler2.isFilterDue(db.getFiltroById(filtro.id), clock), false);
    assert.equal(scrapeCalls, 1);

    scheduler2.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('(d) 3 boots em 5 min -> ativa loop de crash com backoff global de 10 min, alerta admin e bloqueia retry imediato de runtime', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-d-test-'));
    const dbPath = path.join(tmpDir, 'd.db');
    let clock = 1_700_000_000_000;
    const nowFn = () => clock;

    const db = await createDatabase({ dbPath, dbDriver: 'auto' });
    const logger = createLogger({ logDir: null, silent: true });
    const { user } = db.registerUser('20004', 'dave');
    const filtro = db.createFiltro(user.id, {
      nome_item: 'rtx 3050',
      palavras_excluidas: [],
      preco_max: 1500,
      garantia_olx: 'indiferente',
      envio_olx: 'indiferente',
      escopo_regiao: 'brasil',
      estados: [],
      cidades: [],
      intervalo_min: 8,
    });

    db.updateFiltroAfterError(filtro.id, {
      backoffNivel: 1,
      ultimoErroTipo: 'runtime',
      proximaChecagemAtMs: clock - 1000,
    });

    const sentBootMessages = [];
    const makeScheduler = () =>
      createScheduler({
        db,
        scraper: { async searchAds() { return []; }, isBrowserRunning: () => false },
        notifier: {
          async notifyAd() {},
          async sendAdminMessage(m) { sentBootMessages.push(m); },
        },
        logger,
        config: { intervaloDefault: 8, schedulerTickMs: 30000 },
        nowFn,
      });

    // Boot 1 (t = 0)
    const s1 = makeScheduler();
    const r1 = await s1.initBoot({ scheduleTimers: false });
    assert.equal(r1.crashLoopActive, false);
    assert.equal(r1.planItems[0].action, 'run_now');
    s1.stop();

    // Boot 2 (t = +2m10s -> > 2 min para não suprimir mensagem se mesmo estado)
    clock += 130_000;
    const s2 = makeScheduler();
    const r2 = await s2.initBoot({ scheduleTimers: false });
    assert.equal(r2.crashLoopActive, false);
    s2.stop();

    // Boot 3 dentro de 5 min (t = +4m20s) -> Loop de crash ativo!
    clock += 130_000;
    const s3 = makeScheduler();
    const r3 = await s3.initBoot({ scheduleTimers: false });
    assert.equal(r3.crashLoopActive, true);
    assert.equal(r3.planItems[0].action, 'schedule');
    assert.equal(r3.planItems[0].delayMs, 10 * 60_000);
    assert.equal(r3.planItems[0].retryImediato, false);
    assert.equal(s3.isFilterDue(db.getFiltroById(filtro.id), clock), false);
    assert.match(sentBootMessages[sentBootMessages.length - 1], /loop de crash/i);

    // Boot 4 rápido (< 2 min depois, nada mudou) -> NÃO manda spam ao admin
    const countBeforeSpamCheck = sentBootMessages.length;
    clock += 30_000;
    const s4 = makeScheduler();
    const r4 = await s4.initBoot({ scheduleTimers: false });
    assert.equal(r4.crashLoopActive, true);
    assert.equal(r4.messageSent, false);
    assert.equal(sentBootMessages.length, countBeforeSpamCheck);

    s3.stop();
    s4.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('(e) sql.js: matar processo abruptamente após INSERT em anuncios_vistos e UPDATE em filtros -> dado persiste ao recriar processo', async () => {
    const { spawnSync } = require('node:child_process');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-e-sqljs-'));
    const dbPath = path.join(tmpDir, 'sqljs_crash.db');
    const repoRoot = path.resolve(__dirname, '..');

    const writerScript = `
      const { createDatabase } = require(${JSON.stringify(path.join(repoRoot, 'src/db.js'))});
      (async () => {
        const db = await createDatabase({ dbPath: ${JSON.stringify(dbPath)}, dbDriver: 'sqljs' });
        const { user } = db.registerUser('77777', 'crash_user');
        const filtro = db.createFiltro(user.id, {
          nome_item: 'rtx 3050',
          palavras_excluidas: [],
          preco_max: 1500,
          garantia_olx: 'indiferente',
          envio_olx: 'indiferente',
          escopo_regiao: 'brasil',
          estados: [],
          cidades: [],
          intervalo_min: 8
        });
        db.markAnuncioVisto(user.id, filtro.id, 'AD-CRASH-999', true);
        db.updateFiltroAfterError(filtro.id, {
          backoffNivel: 3,
          ultimoErroTipo: 'block',
          proximaChecagemAtMs: 1700001200000
        });
        // Simula morte abrupta sem chamar db.close()
        process.kill(process.pid, 'SIGKILL');
      })();
    `;

    const writerRes = spawnSync(process.execPath, ['-e', writerScript], { encoding: 'utf8' });
    assert.equal(writerRes.signal, 'SIGKILL');

    const readerScript = `
      const { createDatabase } = require(${JSON.stringify(path.join(repoRoot, 'src/db.js'))});
      (async () => {
        const db = await createDatabase({ dbPath: ${JSON.stringify(dbPath)}, dbDriver: 'sqljs' });
        const user = db.getUserByChatId('77777');
        const filtros = db.listFiltrosByUser(user.id);
        const seen = db.hasAnuncioVisto(user.id, filtros[0].id, 'AD-CRASH-999');
        console.log(JSON.stringify({ seen, filtro: filtros[0] }));
        db.close();
      })();
    `;

    const readerRes = spawnSync(process.execPath, ['-e', readerScript], { encoding: 'utf8' });
    assert.equal(readerRes.status, 0, readerRes.stderr);
    const parsed = JSON.parse(readerRes.stdout.trim());
    assert.equal(parsed.seen, true);
    assert.equal(parsed.filtro.backoff_nivel, 3);
    assert.equal(parsed.filtro.ultimo_erro_tipo, 'block');
    assert.equal(parsed.filtro.proxima_checagem_at, 1700001200000);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('(f) filtro com ultimo_erro_tipo=="block" e loop de crash ativo -> loop protection vence com backoff global de 10 min', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-f-test-'));
    const dbPath = path.join(tmpDir, 'f.db');
    const clock = 1_700_000_000_000;
    const nowFn = () => clock;

    const db = await createDatabase({ dbPath, dbDriver: 'auto' });
    const logger = createLogger({ logDir: null, silent: true });
    const { user } = db.registerUser('20006', 'frank');
    const filtro = db.createFiltro(user.id, {
      nome_item: 'rtx 3050',
      palavras_excluidas: [],
      preco_max: 1500,
      garantia_olx: 'indiferente',
      envio_olx: 'indiferente',
      escopo_regiao: 'brasil',
      estados: [],
      cidades: [],
      intervalo_min: 8,
    });

    // Bloqueio cujo proxima_checagem_at já teria vencido (sem loop de crash, dispararia agora)
    db.updateFiltroAfterError(filtro.id, {
      backoffNivel: 2,
      ultimoErroTipo: 'block',
      proximaChecagemAtMs: clock - 60_000,
    });

    // Simula 2 boots recentes anteriores para que o próximo seja o 3º (loop de crash)
    db.recordBootEvent({ ts: clock - 180_000, signature: 's1' });
    db.recordBootEvent({ ts: clock - 60_000, signature: 's2' });

    const adminMsgs = [];
    const scheduler = createScheduler({
      db,
      scraper: { async searchAds() { return []; }, isBrowserRunning: () => false },
      notifier: {
        async notifyAd() {},
        async sendAdminMessage(m) { adminMsgs.push(m); },
      },
      logger,
      config: { intervaloDefault: 8, schedulerTickMs: 30000 },
      nowFn,
    });

    const report = await scheduler.initBoot({ scheduleTimers: false });
    assert.equal(report.crashLoopActive, true);
    assert.equal(report.planItems[0].action, 'schedule');
    assert.equal(report.planItems[0].delayMs, 10 * 60_000);
    assert.equal(report.planItems[0].retryImediato, false);
    assert.equal(scheduler.isFilterDue(db.getFiltroById(filtro.id), clock), false);
    assert.match(adminMsgs[0], /loop de crash/i);

    scheduler.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('migração idempotente adiciona colunas novas em banco legado e sanity check com error_logs só preenche coluna vazia', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-mig-test-'));
    const dbPath = path.join(tmpDir, 'legacy.db');

    // Criar banco legado sem as 4 colunas novas usando node:sqlite diretamente
    const sqlite = require('node:sqlite');
    const rawConn = new sqlite.DatabaseSync(dbPath);
    rawConn.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telegram_chat_id TEXT NOT NULL UNIQUE,
        username TEXT,
        criado_em TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE filtros (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        nome_item TEXT NOT NULL,
        palavras_excluidas TEXT NOT NULL DEFAULT '[]',
        preco_max REAL NOT NULL,
        garantia_olx TEXT NOT NULL,
        envio_olx TEXT NOT NULL,
        escopo_regiao TEXT NOT NULL,
        estados TEXT NOT NULL DEFAULT '[]',
        cidades TEXT NOT NULL DEFAULT '[]',
        intervalo_min INTEGER NOT NULL DEFAULT 8,
        primeira_checagem_feita INTEGER NOT NULL DEFAULT 0,
        ultima_checagem_em TEXT,
        criado_em TEXT NOT NULL DEFAULT (datetime('now')),
        ativo INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO users (telegram_chat_id, username) VALUES ('90001', 'legacy');
      INSERT INTO filtros (user_id, nome_item, preco_max, garantia_olx, envio_olx, escopo_regiao, intervalo_min)
      VALUES (1, 'ps5', 3500, 'indiferente', 'indiferente', 'brasil', 8);
    `);
    rawConn.close();

    // Abrir com createDatabase (migração idempotente) e reabrir novamente
    let db = await createDatabase({ dbPath, dbDriver: 'node-sqlite' });
    db.close();
    db = await createDatabase({ dbPath, dbDriver: 'node-sqlite' });

    const clock = 1_700_000_000_000;
    // Grava erro OlxBlockedError em error_logs enquanto coluna proxima_checagem_at está vazia
    db.logError({
      nivel: 'error',
      origem: 'scheduler',
      mensagem: 'OlxBlockedError: Bloqueio/CAPTCHA detectado',
      detalhes: JSON.stringify({
        ts: clock - 120_000,
        filtroId: 1,
        backoffNivel: 2,
        backoffMs: 10 * 60_000,
      }),
    });

    const logger = createLogger({ logDir: null, silent: true });
    const scheduler = createScheduler({
      db,
      scraper: { async searchAds() { return []; }, isBrowserRunning: () => false },
      notifier: { async notifyAd() {}, async sendAdminMessage() {} },
      logger,
      config: { intervaloDefault: 8, schedulerTickMs: 30000 },
      nowFn: () => clock,
    });

    const report = await scheduler.initBoot({ scheduleTimers: false });
    // Sanity check preencheu fallback de 10 min a partir do erro (restam 8 min)
    assert.equal(report.planItems[0].action, 'schedule');
    assert.equal(report.planItems[0].delayMs, 8 * 60_000);

    scheduler.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

