'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDatabase } = require('../src/db');

for (const driver of ['node-sqlite', 'sqljs']) {
  describe(`Persistência SQLite (${driver})`, () => {
    it('suporta no máximo 6 usuários, isola filtros entre usuários, deduplica e persiste após reinício', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `olx-db-${driver}-`));
      const dbPath = path.join(tmpDir, 'test.db');

      let db = await createDatabase({ dbPath, dbDriver: driver, maxUsers: 6 });

      // Cadastrar 6 usuários
      for (let i = 1; i <= 6; i += 1) {
        const res = db.registerUser(String(1000 + i), `user${i}`);
        assert.equal(res.created, true);
        assert.equal(res.limitReached, false);
      }

      // 7º usuário deve ser bloqueado
      const seventh = db.registerUser('1007', 'user7');
      assert.equal(seventh.user, null);
      assert.equal(seventh.limitReached, true);
      assert.equal(db.countUsers(), 6);

      // Usuário existente pode reexecutar /start sem erro
      const existing = db.registerUser('1001', 'user1_updated');
      assert.equal(existing.created, false);
      assert.equal(existing.user.telegram_chat_id, '1001');

      const user1 = db.getUserByChatId('1001');
      const user2 = db.getUserByChatId('1002');

      const f1 = db.createFiltro(user1.id, {
        nome_item: 'rtx 3050',
        palavras_excluidas: ['bomba'],
        preco_max: 1500,
        garantia_olx: 'exigir',
        envio_olx: 'indiferente',
        escopo_regiao: 'cidades',
        estados: ['SP'],
        cidades: [{ uf: 'RJ', cidade: 'Niterói' }],
        intervalo_min: 7,
      });

      const f2 = db.createFiltro(user2.id, {
        nome_item: 'iphone 13',
        palavras_excluidas: [],
        preco_max: 3000,
        garantia_olx: 'indiferente',
        envio_olx: 'exigir',
        escopo_regiao: 'brasil',
        estados: [],
        cidades: [],
        intervalo_min: 5,
      });

      assert.equal(db.listFiltrosByUser(user1.id).length, 1);
      assert.equal(db.listFiltrosByUser(user2.id).length, 1);
      assert.equal(db.listFiltrosByUser(user1.id)[0].nome_item, 'rtx 3050');
      assert.equal(db.listFiltrosByUser(user2.id)[0].nome_item, 'iphone 13');

      // Deduplicação por (user_id, filtro_id, anuncio_id)
      db.markAnuncioVisto(user1.id, f1.id, '999999', true);
      // Mesma call duplicada não deve lançar erro nem duplicar
      db.markAnuncioVisto(user1.id, f1.id, '999999', true);
      assert.equal(db.hasAnuncioVisto(user1.id, f1.id, '999999'), true);
      assert.equal(db.hasAnuncioVisto(user2.id, f2.id, '999999'), false);

      // Falha de envio NÃO marca como visto
      assert.equal(db.markAnuncioVisto(user1.id, f1.id, '888888', false), false);
      assert.equal(db.hasAnuncioVisto(user1.id, f1.id, '888888'), false);

      // Log de erro
      db.logError({ nivel: 'error', origem: 'teste', mensagem: 'Erro simulado' });
      assert.equal(db.listRecentErrors(5).length, 1);

      db.close();

      // Reabrir banco para comprovar persistência em disco
      db = await createDatabase({ dbPath, dbDriver: driver, maxUsers: 6 });
      assert.equal(db.countUsers(), 6);
      const reloadedFiltros = db.listActiveFiltros();
      assert.equal(reloadedFiltros.length, 2);
      assert.equal(db.hasAnuncioVisto(user1.id, f1.id, '999999'), true);
      assert.deepEqual(reloadedFiltros[0].cidades, [{ uf: 'RJ', cidade: 'Niterói' }]);
      db.close();

      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
  });
}
