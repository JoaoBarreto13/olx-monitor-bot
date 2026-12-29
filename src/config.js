'use strict';

const path = require('node:path');
const dotenv = require('dotenv');

function clampInterval(value, fallback = 8) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.round(num);
  if (rounded < 5) return 5;
  if (rounded > 10) return 10;
  return rounded;
}

function loadConfig(env = process.env, { loadDotenv = true } = {}) {
  if (loadDotenv) {
    dotenv.config();
  }

  const maxUsersRaw = Number(env.MAX_USERS || 6);
  const maxUsers = Number.isFinite(maxUsersRaw) && maxUsersRaw > 0 ? Math.min(6, Math.floor(maxUsersRaw)) : 6;

  const delayMin = Math.max(2000, Number(env.SCRAPE_DELAY_MIN_MS) || 2200);
  const delayMax = Math.max(delayMin, Number(env.SCRAPE_DELAY_MAX_MS) || 4800);

  return {
    telegramToken: (env.TELEGRAM_TOKEN || '').trim(),
    adminChatId: (env.ADMIN_CHAT_ID || '').trim(),
    maxUsers,
    intervaloDefault: clampInterval(env.INTERVALO_DEFAULT, 8),
    chromiumPath: (env.CHROMIUM_PATH || '').trim(),
    chromiumNoSandbox: String(env.CHROMIUM_NO_SANDBOX || '').toLowerCase() === 'true',
    dbPath: path.resolve(env.DB_PATH || './data/olx_monitor.db'),
    dbDriver: (env.DB_DRIVER || 'auto').trim().toLowerCase(),
    logDir: path.resolve(env.LOG_DIR || './logs'),
    logLevel: (env.LOG_LEVEL || 'info').trim().toLowerCase(),
    scrapeDelayMinMs: delayMin,
    scrapeDelayMaxMs: delayMax,
    schedulerTickMs: Math.max(5000, Number(env.SCHEDULER_TICK_MS) || 30000),
    headless: String(env.CHROMIUM_HEADLESS || 'true').toLowerCase() !== 'false',
  };
}

function validateConfig(config) {
  const errors = [];
  if (!config.telegramToken) {
    errors.push('TELEGRAM_TOKEN não configurado no .env');
  }
  if (!config.adminChatId) {
    errors.push('ADMIN_CHAT_ID não configurado no .env');
  }
  return errors;
}

module.exports = {
  loadConfig,
  validateConfig,
  clampInterval,
};
