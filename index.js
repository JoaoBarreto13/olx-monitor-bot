'use strict';

const { loadConfig, validateConfig } = require('./src/config');
const { createLogger } = require('./src/logger');
const { createDatabase } = require('./src/db');
const { createOlxScraper } = require('./src/scraper/olx');
const { createTelegramBot } = require('./src/bot/telegram');
const { createScheduler } = require('./src/scheduler');

async function main() {
  const config = loadConfig();
  const validationErrors = validateConfig(config);
  if (validationErrors.length > 0) {
    console.error('Erro de configuração:');
    for (const err of validationErrors) {
      console.error(` - ${err}`);
    }
    console.error('Copie .env.example para .env e preencha os valores obrigatórios.');
    process.exit(1);
  }

  const logger = createLogger({
    logDir: config.logDir,
    level: config.logLevel,
  });

  const db = await createDatabase({
    dbPath: config.dbPath,
    dbDriver: config.dbDriver,
    maxUsers: config.maxUsers,
  });
  logger.setDbLogger(db);
  logger.info('app', `Banco SQLite inicializado (${db.driverName}) em ${config.dbPath}`);

  const scraper = createOlxScraper({ config, logger });

  let scheduler = null;
  const telegram = createTelegramBot({
    db,
    config,
    logger,
    getScheduler: () => scheduler,
    getScraper: () => scraper,
  });

  logger.setAdminNotifier((titulo, detalhes) => telegram.controller.alertAdmin(titulo, detalhes));

  scheduler = createScheduler({
    db,
    scraper,
    notifier: telegram.controller,
    logger,
    config,
  });

  await telegram.start();
  await scheduler.start();

  const shutdown = async (signal) => {
    logger.info('app', `Recebido ${signal}, encerrando com segurança...`);
    scheduler.stop();
    await telegram.stop().catch(() => {});
    await scraper.close().catch(() => {});
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error('app', 'UnhandledRejection capturada', reason, { notifyAdmin: true });
  });
  process.on('uncaughtException', (err) => {
    logger.error('app', `UncaughtException capturada: ${err.message}`, err, { notifyAdmin: true });
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Falha fatal na inicialização:', err);
    process.exit(1);
  });
}

module.exports = { main };
