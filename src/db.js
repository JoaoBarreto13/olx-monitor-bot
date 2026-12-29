'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_chat_id TEXT NOT NULL UNIQUE,
  username TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS filtros (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  nome_item TEXT NOT NULL,
  palavras_excluidas TEXT NOT NULL DEFAULT '[]',
  preco_max REAL NOT NULL,
  garantia_olx TEXT NOT NULL CHECK (garantia_olx IN ('exigir', 'excluir', 'indiferente')),
  envio_olx TEXT NOT NULL CHECK (envio_olx IN ('exigir', 'excluir', 'indiferente')),
  escopo_regiao TEXT NOT NULL CHECK (escopo_regiao IN ('brasil', 'estados', 'cidades')),
  estados TEXT NOT NULL DEFAULT '[]',
  cidades TEXT NOT NULL DEFAULT '[]',
  intervalo_min INTEGER NOT NULL DEFAULT 8 CHECK (intervalo_min >= 5 AND intervalo_min <= 10),
  primeira_checagem_feita INTEGER NOT NULL DEFAULT 0,
  ultima_checagem_em TEXT,
  ultima_checagem_at INTEGER,
  proxima_checagem_at INTEGER,
  backoff_nivel INTEGER NOT NULL DEFAULT 0,
  ultimo_erro_tipo TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now')),
  ativo INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS anuncios_vistos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  filtro_id INTEGER NOT NULL,
  anuncio_id TEXT NOT NULL,
  notificado_em TEXT NOT NULL DEFAULT (datetime('now')),
  sucesso INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (filtro_id) REFERENCES filtros(id) ON DELETE CASCADE,
  UNIQUE(user_id, filtro_id, anuncio_id)
);

CREATE TABLE IF NOT EXISTS error_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nivel TEXT NOT NULL DEFAULT 'error',
  origem TEXT NOT NULL,
  mensagem TEXT NOT NULL,
  detalhes TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_filtros_user ON filtros(user_id);
CREATE INDEX IF NOT EXISTS idx_filtros_ativo ON filtros(ativo);
CREATE INDEX IF NOT EXISTS idx_vistos_lookup ON anuncios_vistos(user_id, filtro_id, anuncio_id);
`;

function parseFiltroRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    user_id: Number(row.user_id),
    telegram_chat_id: row.telegram_chat_id !== undefined ? String(row.telegram_chat_id) : undefined,
    nome_item: row.nome_item,
    palavras_excluidas: safeJsonParse(row.palavras_excluidas, []),
    preco_max: Number(row.preco_max),
    garantia_olx: row.garantia_olx,
    envio_olx: row.envio_olx,
    escopo_regiao: row.escopo_regiao,
    estados: safeJsonParse(row.estados, []),
    cidades: safeJsonParse(row.cidades, []),
    intervalo_min: Number(row.intervalo_min),
    primeira_checagem_feita: Boolean(row.primeira_checagem_feita),
    ultima_checagem_em: row.ultima_checagem_em || null,
    ultima_checagem_at:
      row.ultima_checagem_at !== null && row.ultima_checagem_at !== undefined
        ? Number(row.ultima_checagem_at)
        : null,
    proxima_checagem_at:
      row.proxima_checagem_at !== null && row.proxima_checagem_at !== undefined
        ? Number(row.proxima_checagem_at)
        : null,
    backoff_nivel: Number(row.backoff_nivel || 0),
    ultimo_erro_tipo: row.ultimo_erro_tipo || null,
    criado_em: row.criado_em,
    ativo: Boolean(row.ativo),
  };
}

function safeJsonParse(raw, fallback) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

const FILTROS_MIGRATION_COLUMNS = [
  { name: 'ultima_checagem_at', ddl: 'ALTER TABLE filtros ADD COLUMN ultima_checagem_at INTEGER' },
  { name: 'proxima_checagem_at', ddl: 'ALTER TABLE filtros ADD COLUMN proxima_checagem_at INTEGER' },
  {
    name: 'backoff_nivel',
    ddl: 'ALTER TABLE filtros ADD COLUMN backoff_nivel INTEGER NOT NULL DEFAULT 0',
  },
  { name: 'ultimo_erro_tipo', ddl: 'ALTER TABLE filtros ADD COLUMN ultimo_erro_tipo TEXT' },
];

async function openSqliteDriver({ dbPath, preferredDriver = 'auto' }) {
  const isMemory = dbPath === ':memory:';
  if (!isMemory) {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const tryNodeSqlite = () => {
    const sqlite = require('node:sqlite');
    const conn = new sqlite.DatabaseSync(dbPath);
    if (!isMemory) {
      conn.exec('PRAGMA journal_mode = WAL;');
      conn.exec('PRAGMA synchronous = NORMAL;');
    }
    conn.exec('PRAGMA foreign_keys = ON;');
    conn.exec(SCHEMA_SQL);

    const existingCols = new Set(
      conn
        .prepare('PRAGMA table_info(filtros)')
        .all()
        .map((c) => c.name)
    );
    for (const col of FILTROS_MIGRATION_COLUMNS) {
      if (!existingCols.has(col.name)) {
        conn.exec(col.ddl);
      }
    }

    return {
      driverName: 'node:sqlite',
      run(sql, params = []) {
        const stmt = conn.prepare(sql);
        const res = stmt.run(...params);
        return {
          lastInsertRowid: res && res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : undefined,
          changes: res && res.changes !== undefined ? Number(res.changes) : 0,
        };
      },
      get(sql, params = []) {
        const stmt = conn.prepare(sql);
        return stmt.get(...params) || null;
      },
      all(sql, params = []) {
        const stmt = conn.prepare(sql);
        return stmt.all(...params);
      },
      flush() {},
      close() {
        conn.close();
      },
    };
  };

  const trySqlJs = async () => {
    const initSqlJs = require('sql.js');
    const SQL = await initSqlJs();
    let conn;
    if (!isMemory && fs.existsSync(dbPath)) {
      const fileBuffer = fs.readFileSync(dbPath);
      conn = new SQL.Database(fileBuffer);
    } else {
      conn = new SQL.Database();
    }
    conn.run('PRAGMA foreign_keys = ON;');
    conn.run(SCHEMA_SQL);

    const infoStmt = conn.prepare('PRAGMA table_info(filtros)');
    const existingCols = new Set();
    while (infoStmt.step()) {
      existingCols.add(infoStmt.getAsObject().name);
    }
    infoStmt.free();
    for (const col of FILTROS_MIGRATION_COLUMNS) {
      if (!existingCols.has(col.name)) {
        conn.run(col.ddl);
      }
    }

    const persist = () => {
      if (isMemory) return;
      const data = conn.export();
      const buffer = Buffer.from(data);
      const tmpPath = `${dbPath}.tmp`;
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, dbPath);
    };

    persist();

    return {
      driverName: 'sql.js',
      run(sql, params = []) {
        const stmt = conn.prepare(sql);
        stmt.bind(params);
        while (stmt.step()) {
          // consume if needed
        }
        stmt.free();
        const idRow = conn.exec('SELECT last_insert_rowid() AS id, changes() AS changes');
        const row = idRow[0] && idRow[0].values && idRow[0].values[0];
        persist();
        return {
          lastInsertRowid: row ? Number(row[0]) : undefined,
          changes: row ? Number(row[1]) : 0,
        };
      },
      get(sql, params = []) {
        const stmt = conn.prepare(sql);
        stmt.bind(params);
        const row = stmt.step() ? stmt.getAsObject() : null;
        stmt.free();
        return row;
      },
      all(sql, params = []) {
        const stmt = conn.prepare(sql);
        stmt.bind(params);
        const rows = [];
        while (stmt.step()) {
          rows.push(stmt.getAsObject());
        }
        stmt.free();
        return rows;
      },
      flush() {
        persist();
      },
      close() {
        persist();
        conn.close();
      },
    };
  };

  if (preferredDriver === 'sqljs' || preferredDriver === 'sql.js') {
    return trySqlJs();
  }

  if (preferredDriver === 'node-sqlite' || preferredDriver === 'node:sqlite') {
    return tryNodeSqlite();
  }

  try {
    return tryNodeSqlite();
  } catch (err) {
    return trySqlJs();
  }
}

async function createDatabase({ dbPath, dbDriver = 'auto', maxUsers = 6 } = {}) {
  const adapter = await openSqliteDriver({ dbPath, preferredDriver: dbDriver });

  return {
    driverName: adapter.driverName,

    getUserByChatId(chatId) {
      return adapter.get('SELECT * FROM users WHERE telegram_chat_id = ?', [String(chatId)]);
    },

    getUserById(id) {
      return adapter.get('SELECT * FROM users WHERE id = ?', [Number(id)]);
    },

    countUsers() {
      const row = adapter.get('SELECT COUNT(*) AS total FROM users');
      return row ? Number(row.total) : 0;
    },

    listUsers() {
      return adapter.all('SELECT * FROM users ORDER BY id ASC');
    },

    registerUser(chatId, username = null) {
      const existing = this.getUserByChatId(chatId);
      if (existing) {
        if (username && existing.username !== username) {
          adapter.run('UPDATE users SET username = ? WHERE id = ?', [username, existing.id]);
          return { user: this.getUserById(existing.id), created: false };
        }
        return { user: existing, created: false };
      }

      const currentCount = this.countUsers();
      if (currentCount >= maxUsers) {
        return { user: null, created: false, limitReached: true };
      }

      const res = adapter.run(
        'INSERT INTO users (telegram_chat_id, username) VALUES (?, ?)',
        [String(chatId), username || null]
      );
      return {
        user: this.getUserById(res.lastInsertRowid),
        created: true,
        limitReached: false,
      };
    },

    createFiltro(userId, filtro) {
      const res = adapter.run(
        `INSERT INTO filtros (
          user_id, nome_item, palavras_excluidas, preco_max,
          garantia_olx, envio_olx, escopo_regiao, estados, cidades, intervalo_min, ativo
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          Number(userId),
          String(filtro.nome_item).trim(),
          JSON.stringify(filtro.palavras_excluidas || []),
          Number(filtro.preco_max),
          filtro.garantia_olx,
          filtro.envio_olx,
          filtro.escopo_regiao,
          JSON.stringify(filtro.estados || []),
          JSON.stringify(filtro.cidades || []),
          Number(filtro.intervalo_min || 8),
        ]
      );
      return this.getFiltroById(res.lastInsertRowid);
    },

    getFiltroById(filtroId) {
      const row = adapter.get(
        `SELECT f.*, u.telegram_chat_id
         FROM filtros f
         JOIN users u ON u.id = f.user_id
         WHERE f.id = ?`,
        [Number(filtroId)]
      );
      return parseFiltroRow(row);
    },

    listFiltrosByUser(userId) {
      const rows = adapter.all(
        `SELECT f.*, u.telegram_chat_id
         FROM filtros f
         JOIN users u ON u.id = f.user_id
         WHERE f.user_id = ? AND f.ativo = 1
         ORDER BY f.id ASC`,
        [Number(userId)]
      );
      return rows.map(parseFiltroRow);
    },

    listActiveFiltros() {
      const rows = adapter.all(
        `SELECT f.*, u.telegram_chat_id
         FROM filtros f
         JOIN users u ON u.id = f.user_id
         WHERE f.ativo = 1
         ORDER BY f.id ASC`
      );
      return rows.map(parseFiltroRow);
    },

    deleteFiltro(filtroId, userId) {
      const res = adapter.run(
        'DELETE FROM filtros WHERE id = ? AND user_id = ?',
        [Number(filtroId), Number(userId)]
      );
      return res.changes > 0;
    },

    markPrimeiraChecagemFeita(filtroId) {
      adapter.run(
        'UPDATE filtros SET primeira_checagem_feita = 1 WHERE id = ?',
        [Number(filtroId)]
      );
    },

    updateUltimaChecagem(filtroId, isoTimestamp = new Date().toISOString()) {
      adapter.run(
        'UPDATE filtros SET ultima_checagem_em = ? WHERE id = ?',
        [isoTimestamp, Number(filtroId)]
      );
      adapter.flush();
    },

    updateFiltroBeforeCheck(filtroId, ultimaChecagemAtMs) {
      const ts = Number(ultimaChecagemAtMs);
      adapter.run(
        'UPDATE filtros SET ultima_checagem_at = ?, ultima_checagem_em = ? WHERE id = ?',
        [ts, new Date(ts).toISOString(), Number(filtroId)]
      );
      adapter.flush();
    },

    updateFiltroAfterSuccess(filtroId, { ultimaChecagemAtMs, proximaChecagemAtMs }) {
      const ts = Number(ultimaChecagemAtMs);
      const nextTs = Number(proximaChecagemAtMs);
      adapter.run(
        `UPDATE filtros
         SET backoff_nivel = 0,
             ultimo_erro_tipo = NULL,
             proxima_checagem_at = ?,
             ultima_checagem_em = ?
         WHERE id = ?`,
        [nextTs, new Date(ts).toISOString(), Number(filtroId)]
      );
      adapter.flush();
    },

    updateFiltroAfterError(filtroId, { backoffNivel, ultimoErroTipo, proximaChecagemAtMs }) {
      adapter.run(
        `UPDATE filtros
         SET backoff_nivel = ?,
             ultimo_erro_tipo = ?,
             proxima_checagem_at = ?
         WHERE id = ?`,
        [Number(backoffNivel), String(ultimoErroTipo), Number(proximaChecagemAtMs), Number(filtroId)]
      );
      adapter.flush();
    },

    updateFiltroSanityFallback(filtroId, { proximaChecagemAtMs, ultimoErroTipo, backoffNivel }) {
      adapter.run(
        `UPDATE filtros
         SET proxima_checagem_at = COALESCE(proxima_checagem_at, ?),
             ultimo_erro_tipo = COALESCE(ultimo_erro_tipo, ?),
             backoff_nivel = CASE WHEN backoff_nivel = 0 THEN ? ELSE backoff_nivel END
         WHERE id = ?`,
        [
          Number(proximaChecagemAtMs),
          ultimoErroTipo ? String(ultimoErroTipo) : null,
          Number(backoffNivel || 1),
          Number(filtroId),
        ]
      );
      adapter.flush();
    },

    hasAnuncioVisto(userId, filtroId, anuncioId) {
      const row = adapter.get(
        `SELECT id FROM anuncios_vistos
         WHERE user_id = ? AND filtro_id = ? AND anuncio_id = ? AND sucesso = 1`,
        [Number(userId), Number(filtroId), String(anuncioId)]
      );
      return Boolean(row);
    },

    getAnunciosVistosIds(userId, filtroId) {
      const rows = adapter.all(
        `SELECT anuncio_id FROM anuncios_vistos
         WHERE user_id = ? AND filtro_id = ? AND sucesso = 1`,
        [Number(userId), Number(filtroId)]
      );
      return new Set(rows.map((r) => String(r.anuncio_id)));
    },

    markAnuncioVisto(userId, filtroId, anuncioId, sucesso = true) {
      if (!sucesso) {
        return false;
      }
      adapter.run(
        `INSERT OR IGNORE INTO anuncios_vistos (user_id, filtro_id, anuncio_id, sucesso)
         VALUES (?, ?, ?, 1)`,
        [Number(userId), Number(filtroId), String(anuncioId)]
      );
      adapter.flush();
      return true;
    },

    logError({ nivel = 'error', origem = 'app', mensagem = '', detalhes = null }) {
      adapter.run(
        `INSERT INTO error_logs (nivel, origem, mensagem, detalhes)
         VALUES (?, ?, ?, ?)`,
        [String(nivel), String(origem), String(mensagem), detalhes ? String(detalhes) : null]
      );
      adapter.flush();
    },

    recordBootEvent({ ts, signature = '', message = '', retryFiltroIds = [] }) {
      adapter.run(
        `INSERT INTO error_logs (nivel, origem, mensagem, detalhes)
         VALUES ('boot', 'boot', ?, ?)`,
        [
          String(message || 'boot'),
          JSON.stringify({
            ts: Number(ts),
            signature: String(signature),
            retryFiltroIds: Array.isArray(retryFiltroIds) ? retryFiltroIds.map(Number) : [],
          }),
        ]
      );
      adapter.flush();
    },

    listBootEvents(limit = 20) {
      const rows = adapter.all(
        `SELECT * FROM error_logs WHERE nivel = 'boot' ORDER BY id DESC LIMIT ?`,
        [Number(limit)]
      );
      return rows.map((row) => {
        let parsed = {};
        try {
          parsed = row.detalhes ? JSON.parse(row.detalhes) : {};
        } catch {
          parsed = {};
        }
        const ts = Number.isFinite(Number(parsed.ts))
          ? Number(parsed.ts)
          : Date.parse(`${row.criado_em}Z`) || 0;
        return {
          id: Number(row.id),
          ts,
          signature: parsed.signature || '',
          retryFiltroIds: Array.isArray(parsed.retryFiltroIds)
            ? parsed.retryFiltroIds.map(Number)
            : [],
          mensagem: row.mensagem,
          criado_em: row.criado_em,
        };
      });
    },

    getRecentBlockedErrorLogs(sinceMs) {
      const rows = adapter.all(
        `SELECT * FROM error_logs
         WHERE nivel = 'error'
           AND (mensagem LIKE '%OlxBlockedError%' OR mensagem LIKE '%Bloqueio/CAPTCHA%')
         ORDER BY id DESC
         LIMIT 50`
      );
      return rows
        .map((row) => {
          let parsed = {};
          try {
            parsed = row.detalhes ? JSON.parse(row.detalhes) : {};
          } catch {
            parsed = {};
          }
          const ts = Number.isFinite(Number(parsed.ts))
            ? Number(parsed.ts)
            : Date.parse(`${row.criado_em}Z`) || 0;
          return {
            id: Number(row.id),
            ts,
            filtroId: parsed.filtroId !== undefined ? Number(parsed.filtroId) : null,
            backoffNivel: parsed.backoffNivel !== undefined ? Number(parsed.backoffNivel) : 1,
            backoffMs: parsed.backoffMs !== undefined ? Number(parsed.backoffMs) : null,
            mensagem: row.mensagem,
          };
        })
        .filter((entry) => entry.ts >= Number(sinceMs));
    },

    listRecentErrors(limit = 10) {
      return adapter.all(
        `SELECT * FROM error_logs WHERE nivel != 'boot' ORDER BY id DESC LIMIT ?`,
        [Number(limit)]
      );
    },

    getStats() {
      const usersRow = adapter.get('SELECT COUNT(*) AS total FROM users');
      const filtrosRow = adapter.get('SELECT COUNT(*) AS total FROM filtros WHERE ativo = 1');
      const vistosRow = adapter.get('SELECT COUNT(*) AS total FROM anuncios_vistos WHERE sucesso = 1');
      const errosRow = adapter.get('SELECT COUNT(*) AS total FROM error_logs WHERE nivel = ?', ['error']);
      return {
        usersCount: usersRow ? Number(usersRow.total) : 0,
        filtrosAtivosCount: filtrosRow ? Number(filtrosRow.total) : 0,
        anunciosNotificadosCount: vistosRow ? Number(vistosRow.total) : 0,
        errosCount: errosRow ? Number(errosRow.total) : 0,
      };
    },

    flush() {
      adapter.flush();
    },

    close() {
      adapter.close();
    },
  };
}

module.exports = {
  createDatabase,
  openSqliteDriver,
};
