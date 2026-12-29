'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function createLogger({ logDir = './logs', level = 'info', silent = false } = {}) {
  const minLevel = LEVELS[level] || LEVELS.info;
  let dbLogger = null;
  let adminNotifier = null;

  if (logDir) {
    fs.mkdirSync(logDir, { recursive: true });
  }

  const botLogPath = logDir ? path.join(logDir, 'bot.log') : null;
  const errorLogPath = logDir ? path.join(logDir, 'error.log') : null;

  function writeLine(filePath, line) {
    if (!filePath) return;
    try {
      fs.appendFileSync(filePath, `${line}\n`, 'utf8');
    } catch (_) {
      // Avoid crashing if disk write fails
    }
  }

  function formatEntry(lvl, origem, mensagem, detalhes) {
    const entry = {
      ts: new Date().toISOString(),
      level: lvl.toUpperCase(),
      origem: origem || 'app',
      mensagem: String(mensagem),
    };
    if (detalhes !== undefined && detalhes !== null) {
      if (detalhes instanceof Error) {
        entry.detalhes = {
          name: detalhes.name,
          message: detalhes.message,
          stack: detalhes.stack,
        };
      } else {
        entry.detalhes = detalhes;
      }
    }
    return entry;
  }

  function log(lvl, origem, mensagem, detalhes) {
    const numeric = LEVELS[lvl] || LEVELS.info;
    const entry = formatEntry(lvl, origem, mensagem, detalhes);
    const jsonLine = JSON.stringify(entry);

    if (numeric >= minLevel && !silent) {
      const consoleLine = `[${entry.ts}] [${entry.level}] [${entry.origem}] ${entry.mensagem}${
        entry.detalhes ? ` | ${typeof entry.detalhes === 'string' ? entry.detalhes : JSON.stringify(entry.detalhes)}` : ''
      }`;
      if (lvl === 'error') {
        console.error(consoleLine);
      } else if (lvl === 'warn') {
        console.warn(consoleLine);
      } else {
        console.log(consoleLine);
      }
    }

    if (numeric >= minLevel) {
      writeLine(botLogPath, jsonLine);
    }

    if (lvl === 'error' || lvl === 'warn') {
      if (lvl === 'error') {
        writeLine(errorLogPath, jsonLine);
      }
      if (dbLogger) {
        try {
          dbLogger.logError({
            nivel: lvl,
            origem: entry.origem,
            mensagem: entry.mensagem,
            detalhes: entry.detalhes ? JSON.stringify(entry.detalhes) : null,
          });
        } catch (_) {
          // Do not throw inside logger
        }
      }
    }

    return entry;
  }

  return {
    setDbLogger(db) {
      dbLogger = db;
    },
    setAdminNotifier(fn) {
      adminNotifier = fn;
    },
    debug(origem, mensagem, detalhes) {
      return log('debug', origem, mensagem, detalhes);
    },
    info(origem, mensagem, detalhes) {
      return log('info', origem, mensagem, detalhes);
    },
    warn(origem, mensagem, detalhes) {
      return log('warn', origem, mensagem, detalhes);
    },
    error(origem, mensagem, detalhes, { notifyAdmin = false } = {}) {
      const entry = log('error', origem, mensagem, detalhes);
      if (notifyAdmin && adminNotifier) {
        Promise.resolve(adminNotifier(`[${entry.origem}] ${entry.mensagem}`, entry.detalhes)).catch(() => {});
      }
      return entry;
    },
    async alertAdmin(titulo, detalhes) {
      log('error', 'admin-alert', titulo, detalhes);
      if (adminNotifier) {
        try {
          await adminNotifier(titulo, detalhes);
        } catch (_) {
          // Already logged locally
        }
      }
    },
  };
}

module.exports = {
  createLogger,
};
