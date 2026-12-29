'use strict';

const { matchesFiltro } = require('./filtros/matcher');
const { OlxBlockedError, OlxLayoutError } = require('./scraper/olx');

const MAX_BACKOFF_NIVEL = 5;
const CRASH_LOOP_WINDOW_MS = 10 * 60 * 1000;
const CRASH_LOOP_THRESHOLD = 3;
const CRASH_LOOP_BACKOFF_MS = 10 * 60 * 1000;
const BOOT_MSG_DEDUP_MS = 2 * 60 * 1000;
const SANITY_BLOCK_WINDOW_MS = 60 * 60 * 1000;

function computeBackoffMs(nivel) {
  const n = Number(nivel);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // Nível 1=5m, 2=10m, 3=20m, 4=40m, 5=60m (cap em 5 / 60 min)
  const clamped = Math.min(MAX_BACKOFF_NIVEL, Math.floor(n));
  const minutes = Math.min(60, 5 * Math.pow(2, clamped - 1));
  return minutes * 60 * 1000;
}

function formatTimeHHMM(epochMs) {
  const d = new Date(epochMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatBootSummaryMessage({ nowMs, planItems, crashLoopActive }) {
  const hhmm = formatTimeHHMM(nowMs);
  const header =
    planItems.length > 0
      ? `Bot reiniciado às ${hhmm}. ${planItems.length} filtros ativos. Próximas checagens:`
      : `Bot reiniciado às ${hhmm}. 0 filtros ativos.`;

  const lines = [header];
  if (crashLoopActive) {
    lines.push(
      '⚠️ Possível loop de crash detectado (3+ boots em menos de 10 min). Backoff global de 10 min ativado.'
    );
  }

  for (const item of planItems) {
    const label = `${item.filtro.nome_item} (#${item.filtro.id})`;
    const when =
      item.action === 'run_now'
        ? 'agora'
        : `em ${Math.max(1, Math.ceil(item.delayMs / 60000))} min`;

    let detail;
    if (crashLoopActive) {
      detail = item.filtro.ultimo_erro_tipo
        ? `loop de crash ativo, último erro: ${item.filtro.ultimo_erro_tipo}`
        : 'loop de crash ativo';
    } else if (item.retryImediato) {
      detail = `último erro: ${item.filtro.ultimo_erro_tipo || 'nenhum'}, retry imediato`;
    } else {
      detail = `último erro: ${item.filtro.ultimo_erro_tipo || 'nenhum'}`;
    }

    lines.push(`- ${label}: ${when} (${detail})`);
  }

  return lines.join('\n');
}

function buildBootSignature({ crashLoopActive, planItems }) {
  return JSON.stringify({
    crashLoopActive: Boolean(crashLoopActive),
    items: planItems.map((p) => ({
      id: p.filtro.id,
      action: p.action,
      erro: p.filtro.ultimo_erro_tipo || null,
      retry: Boolean(p.retryImediato),
    })),
  });
}

function createScheduler({
  db,
  scraper,
  notifier,
  logger,
  config,
  nowFn = () => Date.now(),
}) {
  let timer = null;
  let runningTick = false;
  let globalBackoffUntil = 0;
  let crashLoopActive = false;
  let lastRunAt = null;
  let lastError = null;
  let lastBootReport = null;

  const retryImediatoUsadoMap = new Map();
  const scheduledTimers = new Map();
  let checkQueue = Promise.resolve();

  function clearScheduledTimer(filtroId) {
    const handle = scheduledTimers.get(filtroId);
    if (handle) {
      clearTimeout(handle);
      scheduledTimers.delete(filtroId);
    }
  }

  function clearAllScheduledTimers() {
    for (const handle of scheduledTimers.values()) {
      clearTimeout(handle);
    }
    scheduledTimers.clear();
  }

  function sanityCheckFilterFromErrorLogs(filtro, nowMs) {
    // Só preenche proxima_checagem_at quando a coluna está vazia; se a coluna tem valor, a coluna vence.
    if (filtro.proxima_checagem_at !== null && filtro.proxima_checagem_at !== undefined) {
      return filtro;
    }

    const recentBlocks = db.getRecentBlockedErrorLogs(nowMs - SANITY_BLOCK_WINDOW_MS);
    if (!recentBlocks || recentBlocks.length === 0) {
      return filtro;
    }

    const match =
      recentBlocks.find((entry) => entry.filtroId === filtro.id) ||
      recentBlocks.find((entry) => entry.filtroId === null);

    if (!match) {
      return filtro;
    }

    const nivel = Math.min(MAX_BACKOFF_NIVEL, Math.max(1, Number(match.backoffNivel) || 1));
    const backoffMs = match.backoffMs || computeBackoffMs(nivel);
    const fallbackProximaAt = match.ts + backoffMs;
    const effectiveErroTipo = filtro.ultimo_erro_tipo || 'block';

    db.updateFiltroSanityFallback(filtro.id, {
      proximaChecagemAtMs: fallbackProximaAt,
      ultimoErroTipo: effectiveErroTipo,
      backoffNivel: nivel,
    });

    return {
      ...filtro,
      proxima_checagem_at: fallbackProximaAt,
      ultimo_erro_tipo: effectiveErroTipo,
      backoff_nivel: filtro.backoff_nivel || nivel,
    };
  }

  /**
   * Avalia a precedência em cascata no boot para um filtro ativo:
   * (1) Loop de crash ativo -> backoff global 10 min, sem retry imediato.
   * (2) ultimo_erro_tipo == "block" -> respeita proxima_checagem_at rigorosamente.
   * (3) ultimo_erro_tipo in ("layout", "runtime", null) e ainda não usou retry imediato neste boot
   *     (exceto quando acabou de concluir sucesso com intervalo não vencido) -> 1 retry imediato.
   * (4) Fallback normal -> dispara se proxima_checagem_at <= now, senão agenda para a diferença.
   */
  function hasPriorBootRetryForCurrentEpisode(filtro, prevBoots, nowMs) {
    if (!Array.isArray(prevBoots) || prevBoots.length === 0) return false;
    const proximaAt =
      filtro.proxima_checagem_at !== null && filtro.proxima_checagem_at !== undefined
        ? Number(filtro.proxima_checagem_at)
        : null;
    if (proximaAt === null || proximaAt <= nowMs) return false;

    const minIntervalMs = 5 * 60 * 1000;
    const priorRetryBoot = prevBoots.find(
      (b) => Array.isArray(b.retryFiltroIds) && b.retryFiltroIds.includes(filtro.id)
    );
    if (!priorRetryBoot) return false;

    // Se nenhuma nova checagem pós-intervalo (>= 5 min após o boot anterior) aconteceu,
    // significa que o retry imediato do boot anterior falhou e proxima_checagem_at ainda vigora.
    return (
      filtro.ultima_checagem_at === null ||
      Number(filtro.ultima_checagem_at) < priorRetryBoot.ts + minIntervalMs
    );
  }

  function evaluateBootPlanForFilter(filtro, { nowMs, isCrashLoop, globalBackoffMs, prevBoots = [] }) {
    const proximaAt =
      filtro.proxima_checagem_at !== null && filtro.proxima_checagem_at !== undefined
        ? Number(filtro.proxima_checagem_at)
        : null;

    // (1) Loop de crash ativo (vence todas as outras regras)
    if (isCrashLoop) {
      const targetAt = Math.max(globalBackoffMs, proximaAt || 0);
      return {
        filtro,
        action: 'schedule',
        delayMs: Math.max(0, targetAt - nowMs),
        targetAt,
        reason: 'loop de crash ativo',
        retryImediato: false,
      };
    }

    // (2) ultimo_erro_tipo == "block"
    if (filtro.ultimo_erro_tipo === 'block') {
      if (proximaAt === null || proximaAt <= nowMs) {
        return {
          filtro,
          action: 'run_now',
          delayMs: 0,
          targetAt: nowMs,
          reason: 'block (vencido)',
          retryImediato: false,
        };
      }
      return {
        filtro,
        action: 'schedule',
        delayMs: proximaAt - nowMs,
        targetAt: proximaAt,
        reason: 'block',
        retryImediato: false,
      };
    }

    // (3) ultimo_erro_tipo in ("layout", "runtime", null) E ainda não usou retry imediato neste boot (nem no boot anterior deste mesmo episódio de erro)
    const erroPermiteRetry =
      filtro.ultimo_erro_tipo === 'layout' ||
      filtro.ultimo_erro_tipo === 'runtime' ||
      filtro.ultimo_erro_tipo === null;

    // Se teve sucesso limpo recente (ultimo_erro_tipo === null, backoff_nivel === 0,
    // ultima_checagem_at preenchida e proxima_checagem_at futura > ultima_checagem_at),
    // respeita proxima_checagem_at no caso (4) sem disparar retry imediato após sucesso.
    const justSucceededUnexpired =
      filtro.ultimo_erro_tipo === null &&
      Number(filtro.backoff_nivel || 0) === 0 &&
      filtro.ultima_checagem_at !== null &&
      proximaAt !== null &&
      proximaAt > nowMs &&
      proximaAt > Number(filtro.ultima_checagem_at);

    const alreadyRetriedPrevBoot = hasPriorBootRetryForCurrentEpisode(filtro, prevBoots, nowMs);

    if (
      erroPermiteRetry &&
      !retryImediatoUsadoMap.has(filtro.id) &&
      !justSucceededUnexpired &&
      !alreadyRetriedPrevBoot
    ) {
      retryImediatoUsadoMap.set(filtro.id, true);
      return {
        filtro,
        action: 'run_now',
        delayMs: 0,
        targetAt: nowMs,
        reason: filtro.ultimo_erro_tipo ? `${filtro.ultimo_erro_tipo}, retry imediato` : 'nenhum, retry imediato',
        retryImediato: true,
      };
    }

    // (4) Fallback normal
    if (proximaAt === null || proximaAt <= nowMs) {
      return {
        filtro,
        action: 'run_now',
        delayMs: 0,
        targetAt: nowMs,
        reason: filtro.ultimo_erro_tipo || 'agendado (vencido)',
        retryImediato: false,
      };
    }

    return {
      filtro,
      action: 'schedule',
      delayMs: proximaAt - nowMs,
      targetAt: proximaAt,
      reason: filtro.ultimo_erro_tipo || 'nenhum',
      retryImediato: false,
    };
  }

  function enqueueCheck(fn) {
    const next = checkQueue.then(fn, fn);
    checkQueue = next.catch(() => {});
    return next;
  }

  async function runFilterCheckInternal(filtro, { isManualTest = false } = {}) {
    const currentFiltro = db.getFiltroById(filtro.id) || filtro;
    const checkStartAt = nowFn();
    db.updateFiltroBeforeCheck(currentFiltro.id, checkStartAt);

    logger.info('scheduler', `Checando filtro #${currentFiltro.id} (${currentFiltro.nome_item})`, {
      userId: currentFiltro.user_id,
      primeiraChecagemFeita: currentFiltro.primeira_checagem_feita,
      isManualTest,
    });

    let allAds;
    try {
      allAds = await scraper.searchAds(currentFiltro);
    } catch (err) {
      const errAt = nowFn();
      lastError = { at: new Date(errAt).toISOString(), message: err.message, name: err.name };

      if (err instanceof OlxBlockedError) {
        const nextNivel = Math.min(MAX_BACKOFF_NIVEL, (Number(currentFiltro.backoff_nivel) || 0) + 1);
        const backoffMs = computeBackoffMs(nextNivel);
        const proximaAt = errAt + backoffMs;

        db.updateFiltroAfterError(currentFiltro.id, {
          backoffNivel: nextNivel,
          ultimoErroTipo: 'block',
          proximaChecagemAtMs: proximaAt,
        });

        const mins = Math.round(backoffMs / 60000);
        logger.error(
          'scheduler',
          `OlxBlockedError: Bloqueio/CAPTCHA da OLX detectado para filtro #${currentFiltro.id}. Backoff nível ${nextNivel} (${mins} min).`,
          {
            ts: errAt,
            filtroId: currentFiltro.id,
            backoffNivel: nextNivel,
            backoffMs,
            details: err.details,
          },
          { notifyAdmin: true }
        );
        throw err;
      }

      const errTipo = err instanceof OlxLayoutError ? 'layout' : 'runtime';
      const intervaloMs = Number(currentFiltro.intervalo_min || config.intervaloDefault || 8) * 60 * 1000;
      const proximaAt = errAt + intervaloMs;

      db.updateFiltroAfterError(currentFiltro.id, {
        backoffNivel: 1,
        ultimoErroTipo: errTipo,
        proximaChecagemAtMs: proximaAt,
      });

      if (err instanceof OlxLayoutError) {
        logger.error(
          'scheduler',
          `Possível mudança no layout HTML da OLX para filtro #${currentFiltro.id}: ${err.message}`,
          { ts: errAt, filtroId: currentFiltro.id, details: err.details },
          { notifyAdmin: true }
        );
      } else {
        logger.error(
          'scheduler',
          `Erro ao coletar anúncios do filtro #${currentFiltro.id}: ${err.message}`,
          err,
          { notifyAdmin: true }
        );
      }
      throw err;
    }

    const matchedAds = allAds.filter((ad) => matchesFiltro(currentFiltro, ad));
    const seenIds = db.getAnunciosVistosIds(currentFiltro.user_id, currentFiltro.id);
    const unseenMatched = matchedAds.filter((ad) => !seenIds.has(String(ad.id)));

    let notifiedCount = 0;
    let failedCount = 0;

    for (const ad of unseenMatched) {
      try {
        await notifier.notifyAd(currentFiltro.telegram_chat_id, currentFiltro, ad);
        db.markAnuncioVisto(currentFiltro.user_id, currentFiltro.id, ad.id, true);
        seenIds.add(String(ad.id));
        notifiedCount += 1;
      } catch (sendErr) {
        failedCount += 1;
        lastError = { at: new Date(nowFn()).toISOString(), message: sendErr.message, name: sendErr.name };
        logger.error(
          'scheduler',
          `Falha ao notificar anúncio ${ad.id} para chat ${currentFiltro.telegram_chat_id} (filtro #${currentFiltro.id}): ${sendErr.message}`,
          sendErr,
          { notifyAdmin: true }
        );
      }
    }

    if (!currentFiltro.primeira_checagem_feita && failedCount === 0) {
      db.markPrimeiraChecagemFeita(currentFiltro.id);
    }

    const doneAt = nowFn();
    const intervaloMs = Number(currentFiltro.intervalo_min || config.intervaloDefault || 8) * 60 * 1000;
    db.updateFiltroAfterSuccess(currentFiltro.id, {
      ultimaChecagemAtMs: doneAt,
      proximaChecagemAtMs: doneAt + intervaloMs,
    });
    lastRunAt = new Date(doneAt).toISOString();

    const durationMs = doneAt - checkStartAt;
    logger.info('scheduler', `Filtro #${currentFiltro.id} concluído em ${durationMs}ms`, {
      coletados: allAds.length,
      compativeis: matchedAds.length,
      novos: unseenMatched.length,
      notificados: notifiedCount,
      falhas: failedCount,
    });

    return {
      totalCollected: allAds.length,
      totalMatched: matchedAds.length,
      newMatched: unseenMatched.length,
      notifiedCount,
      failedCount,
    };
  }

  function runFilterCheck(filtro, opts = {}) {
    return enqueueCheck(() => runFilterCheckInternal(filtro, opts));
  }

  function isFilterDue(filtro, nowMs = nowFn()) {
    if (globalBackoffUntil > nowMs) return false;

    if (filtro.proxima_checagem_at !== null && filtro.proxima_checagem_at !== undefined) {
      return nowMs >= Number(filtro.proxima_checagem_at);
    }

    if (filtro.ultima_checagem_at !== null && filtro.ultima_checagem_at !== undefined) {
      const intervalMs = Number(filtro.intervalo_min || config.intervaloDefault || 8) * 60 * 1000;
      return nowMs - Number(filtro.ultima_checagem_at) >= intervalMs;
    }

    if (!filtro.ultima_checagem_em) return true;
    const lastMs = Date.parse(filtro.ultima_checagem_em);
    if (!Number.isFinite(lastMs)) return true;
    const intervalMs = Number(filtro.intervalo_min || config.intervaloDefault || 8) * 60 * 1000;
    return nowMs - lastMs >= intervalMs;
  }

  function scheduleFilterTimeout(filtroId, delayMs) {
    clearScheduledTimer(filtroId);
    const safeDelay = Math.max(0, Number(delayMs));
    const handle = setTimeout(() => {
      scheduledTimers.delete(filtroId);
      const fresh = db.getFiltroById(filtroId);
      if (!fresh || !fresh.ativo) return;
      if (!isFilterDue(fresh, nowFn())) return;
      runFilterCheck(fresh).catch(() => {});
    }, safeDelay);
    if (typeof handle.unref === 'function') {
      handle.unref();
    }
    scheduledTimers.set(filtroId, handle);
  }

  async function initBoot({ scheduleTimers = true } = {}) {
    const bootNow = nowFn();
    const prevBoots = db.listBootEvents(20);
    const recentBootsBefore = prevBoots.filter((b) => bootNow - b.ts <= CRASH_LOOP_WINDOW_MS);
    const totalBootsInWindow = recentBootsBefore.length + 1;

    crashLoopActive = totalBootsInWindow >= CRASH_LOOP_THRESHOLD;
    globalBackoffUntil = crashLoopActive ? bootNow + CRASH_LOOP_BACKOFF_MS : 0;

    if (crashLoopActive) {
      logger.warn(
        'scheduler',
        `Possível loop de crash detectado (${totalBootsInWindow} boots em menos de 10 min). Forçando backoff global de 10 min.`
      );
    }

    const rawFiltros = db.listActiveFiltros();
    const filtros = rawFiltros.map((f) => sanityCheckFilterFromErrorLogs(f, bootNow));

    const planItems = filtros.map((f) =>
      evaluateBootPlanForFilter(f, {
        nowMs: bootNow,
        isCrashLoop: crashLoopActive,
        globalBackoffMs: globalBackoffUntil,
        prevBoots,
      })
    );

    const retryFiltroIds = planItems.filter((p) => p.retryImediato).map((p) => p.filtro.id);
    const signature = buildBootSignature({ crashLoopActive, planItems });
    const message = formatBootSummaryMessage({ nowMs: bootNow, planItems, crashLoopActive });

    const lastBoot = prevBoots[0] || null;
    const isSpamBoot =
      Boolean(lastBoot) &&
      bootNow - lastBoot.ts < BOOT_MSG_DEDUP_MS &&
      lastBoot.signature === signature;

    db.recordBootEvent({ ts: bootNow, signature, message, retryFiltroIds });

    if (!isSpamBoot) {
      if (notifier && typeof notifier.sendAdminMessage === 'function') {
        await notifier.sendAdminMessage(message);
      } else if (logger && typeof logger.alertAdmin === 'function') {
        await logger.alertAdmin(message);
      }
    }

    lastBootReport = {
      nowMs: bootNow,
      crashLoopActive,
      globalBackoffUntil,
      planItems,
      message,
      messageSent: !isSpamBoot,
      signature,
    };

    if (scheduleTimers) {
      for (const item of planItems) {
        if (item.action === 'run_now') {
          runFilterCheck(item.filtro).catch(() => {});
        } else {
          scheduleFilterTimeout(item.filtro.id, item.delayMs);
        }
      }
    }

    return lastBootReport;
  }

  async function tick() {
    if (runningTick) return;
    const now = nowFn();
    if (globalBackoffUntil > now) {
      logger.debug('scheduler', 'Em backoff global por loop de crash', {
        restanteSegundos: Math.ceil((globalBackoffUntil - now) / 1000),
      });
      return;
    }

    if (crashLoopActive && now >= globalBackoffUntil) {
      crashLoopActive = false;
    }

    runningTick = true;
    try {
      const filtros = db.listActiveFiltros();
      for (const filtro of filtros) {
        if (globalBackoffUntil > nowFn()) break;
        if (!isFilterDue(filtro, nowFn())) continue;

        try {
          await runFilterCheck(filtro);
        } catch {
          // Errors already logged, persisted, and admin alerted inside runFilterCheckInternal
        }
      }
    } finally {
      runningTick = false;
    }
  }

  async function start() {
    if (timer) return lastBootReport;
    logger.info('scheduler', `Scheduler iniciado (tick a cada ${Math.round(config.schedulerTickMs / 1000)}s)`);
    const report = await initBoot({ scheduleTimers: true });
    timer = setInterval(() => {
      tick().catch((err) => {
        logger.error('scheduler', `Erro inesperado no tick: ${err.message}`, err, { notifyAdmin: true });
      });
    }, config.schedulerTickMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    return report;
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    clearAllScheduledTimers();
  }

  function getStatus() {
    const now = nowFn();
    const activeFiltros = db.listActiveFiltros();
    let maxBlockUntil = globalBackoffUntil > now ? globalBackoffUntil : 0;
    for (const f of activeFiltros) {
      if (f.ultimo_erro_tipo === 'block' && f.proxima_checagem_at && f.proxima_checagem_at > maxBlockUntil) {
        maxBlockUntil = f.proxima_checagem_at;
      }
    }
    return {
      running: Boolean(timer),
      checkingNow: runningTick,
      crashLoopActive,
      backoffUntil: maxBlockUntil > now ? new Date(maxBlockUntil).toISOString() : null,
      lastRunAt,
      lastError,
      lastBootReport,
    };
  }

  return {
    start,
    stop,
    tick,
    initBoot,
    runFilterCheck,
    isFilterDue,
    evaluateBootPlanForFilter,
    getStatus,
  };
}

module.exports = {
  createScheduler,
  computeBackoffMs,
  formatBootSummaryMessage,
  MAX_BACKOFF_NIVEL,
  CRASH_LOOP_WINDOW_MS,
  CRASH_LOOP_THRESHOLD,
  CRASH_LOOP_BACKOFF_MS,
  BOOT_MSG_DEDUP_MS,
  SANITY_BLOCK_WINDOW_MS,
};
