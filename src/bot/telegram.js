'use strict';

const { Bot, InlineKeyboard } = require('grammy');
const { UFS_BRASIL, normalizeUf, normalizeText, formatarRegiao } = require('../filtros/regiao');
const {
  formatarResumoFiltro,
  formatarPrecoBRL,
  parseExcludedWords,
} = require('../filtros/matcher');
const { clampInterval } = require('../config');

const AMBIGUOUS_YES_NO = new Set(['sim', 'nao', 'não', 's', 'n', 'yes', 'no', 'ok']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePriceInput(text) {
  if (!text || typeof text !== 'string') return null;
  const cleaned = text
    .replace(/R\$/gi, '')
    .replace(/\s+/g, '')
    .replace(/\./g, '')
    .replace(',', '.');
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 100) / 100;
}

function buildTriStateKeyboard(prefix) {
  return new InlineKeyboard()
    .text('Só com', `${prefix}:exigir`)
    .text('Só sem', `${prefix}:excluir`)
    .text('Tanto faz', `${prefix}:indiferente`);
}

function buildRegiaoEscopoKeyboard() {
  return new InlineKeyboard()
    .text('Brasil todo', 'add:regiao_escopo:brasil')
    .row()
    .text('Escolher estados', 'add:regiao_escopo:estados')
    .row()
    .text('Escolher cidades', 'add:regiao_escopo:cidades');
}

function buildUfsKeyboard(prefix, selectedUfs = [], extraRows = []) {
  const kb = new InlineKeyboard();
  const selectedSet = new Set(selectedUfs.map(normalizeUf));
  UFS_BRASIL.forEach((item, idx) => {
    const label = selectedSet.has(item.uf) ? `✅ ${item.uf}` : item.uf;
    kb.text(label, `${prefix}:${item.uf}`);
    if ((idx + 1) % 5 === 0 && idx < UFS_BRASIL.length - 1) {
      kb.row();
    }
  });
  for (const row of extraRows) {
    kb.row();
    for (const btn of row) {
      kb.text(btn.text, btn.data);
    }
  }
  return kb;
}

function buildIntervaloKeyboard(defaultInterval = 8) {
  const kb = new InlineKeyboard();
  [5, 6, 7, 8, 9, 10].forEach((min, idx) => {
    const label = min === defaultInterval ? `${min} min (padrão)` : `${min} min`;
    kb.text(label, `add:intervalo:${min}`);
    if (idx === 2) kb.row();
  });
  return kb;
}

function buildConfirmacaoKeyboard() {
  return new InlineKeyboard()
    .text('Confirmar', 'add:confirm:save')
    .text('Cancelar', 'add:confirm:cancel')
    .row()
    .text('Editar', 'add:confirm:edit');
}

function buildEditarCamposKeyboard() {
  return new InlineKeyboard()
    .text('Nome do item', 'add:edit_field:nome_item')
    .text('Excludentes', 'add:edit_field:palavras_excluidas')
    .row()
    .text('Preço máximo', 'add:edit_field:preco_max')
    .text('Garantia OLX', 'add:edit_field:garantia_olx')
    .row()
    .text('Envio OLX', 'add:edit_field:envio_olx')
    .text('Região', 'add:edit_field:regiao')
    .row()
    .text('Intervalo', 'add:edit_field:intervalo_min')
    .text('Voltar ao resumo', 'add:edit_field:back');
}

function formatAdMessage(filtro, ad) {
  const precoStr = ad.preco !== null && ad.preco !== undefined ? formatarPrecoBRL(ad.preco) : 'Preço não informado';
  const localStr = [ad.cidade, ad.estado].filter(Boolean).join(' - ') || 'Local não informado';
  const garantiaStr = ad.garantia_olx ? 'Sim' : 'Não';
  const envioStr = ad.envio_olx ? 'Sim' : 'Não';

  return [
    `🔔 Novo anúncio para "${filtro.nome_item}"`,
    ``,
    `📌 ${ad.titulo}`,
    `💰 ${precoStr}`,
    `📍 ${localStr}`,
    `🛡 Garantia OLX: ${garantiaStr}`,
    `📦 Envio OLX: ${envioStr}`,
    `🔗 ${ad.url}`,
  ].join('\n');
}

function createBotController({ db, config, logger, getScheduler, getScraper, sendMessageFn }) {
  const sessions = new Map();
  const startedAt = Date.now();

  function getDraftSummaryMessage(draft) {
    return `📋 Resumo do filtro (confira antes de salvar):\n\n${formatarResumoFiltro(draft)}\n\nClique em Confirmar para salvar ou Cancelar para descartar.`;
  }

  async function sendConfirmationStep(ctx, draft) {
    const text = getDraftSummaryMessage(draft);
    await ctx.reply(text, { reply_markup: buildConfirmacaoKeyboard() });
  }

  async function promptStep(ctx, session) {
    const { step, draft } = session;
    switch (step) {
      case 'nome_item':
        await ctx.reply('1/7 — Digite o nome do item que deseja monitorar (ex.: rtx 3050):');
        break;
      case 'palavras_excluidas':
        await ctx.reply(
          '2/7 — Digite palavras que devem ser EXCLUÍDAS do título, separadas por vírgula (ex.: bomba, minerado), ou clique em pular:',
          {
            reply_markup: new InlineKeyboard().text('Nenhuma (pular)', 'add:excluidas:skip'),
          }
        );
        break;
      case 'preco_max':
        await ctx.reply('3/7 — Digite o preço máximo em BRL (o bot notificará apenas valores ESTRITAMENTE menores, ex.: 1500):');
        break;
      case 'garantia_olx':
        await ctx.reply('4/7 — Garantia OLX (selecione uma opção nos botões abaixo):', {
          reply_markup: buildTriStateKeyboard('add:garantia'),
        });
        break;
      case 'envio_olx':
        await ctx.reply('5/7 — Envio OLX (selecione uma opção nos botões abaixo):', {
          reply_markup: buildTriStateKeyboard('add:envio'),
        });
        break;
      case 'regiao_escopo':
        await ctx.reply('6/7 — Escolha a região de busca nos botões abaixo:', {
          reply_markup: buildRegiaoEscopoKeyboard(),
        });
        break;
      case 'regiao_estados': {
        const selecionados = draft.estados.length > 0 ? draft.estados.join(', ') : 'nenhum';
        await ctx.reply(
          `Selecione um ou mais estados (UFs) e depois clique em "Concluir seleção".\nSelecionados: ${selecionados}`,
          {
            reply_markup: buildUfsKeyboard('add:uf_toggle', draft.estados, [
              [
                { text: 'Concluir seleção', data: 'add:regiao_estados:done' },
                { text: 'Voltar', data: 'add:regiao_estados:back' },
              ],
            ]),
          }
        );
        break;
      }
      case 'regiao_cidades_uf': {
        const resumoAtual = formatarRegiao({
          escopo_regiao: 'cidades',
          estados: draft.estados,
          cidades: draft.cidades,
        });
        const extraRows = [];
        if (draft.estados.length > 0 || draft.cidades.length > 0) {
          extraRows.push([
            { text: 'Concluir região', data: 'add:regiao_cidades:done' },
            { text: 'Limpar tudo', data: 'add:regiao_cidades:clear' },
          ]);
        }
        extraRows.push([{ text: 'Voltar', data: 'add:regiao_cidades:back' }]);
        await ctx.reply(
          `Escolha uma UF para adicionar uma cidade (ou o estado inteiro).\nSeleção atual: ${resumoAtual}`,
          {
            reply_markup: buildUfsKeyboard('add:cidade_uf', draft.estados, extraRows),
          }
        );
        break;
      }
      case 'regiao_cidades_nome': {
        const uf = session.pendingUf;
        const kb = new InlineKeyboard()
          .text(`Estado inteiro (${uf})`, `add:regiao_cidades:add_uf:${uf}`)
          .row()
          .text('Escolher outra UF', 'add:regiao_cidades:pick_uf');
        if (draft.estados.length > 0 || draft.cidades.length > 0) {
          kb.text('Concluir região', 'add:regiao_cidades:done');
        }
        await ctx.reply(
          `Digite o nome da cidade em ${uf} (ex.: Niterói) ou clique em um dos botões abaixo:`,
          { reply_markup: kb }
        );
        break;
      }
      case 'intervalo_min':
        await ctx.reply(
          `7/7 — Escolha o intervalo de checagem entre 5 e 10 minutos (padrão ${config.intervaloDefault} min):`,
          {
            reply_markup: buildIntervaloKeyboard(config.intervaloDefault),
          }
        );
        break;
      case 'confirmacao':
        await sendConfirmationStep(ctx, draft);
        break;
      case 'editar_campo':
        await ctx.reply('Qual campo deseja editar?', {
          reply_markup: buildEditarCamposKeyboard(),
        });
        break;
      default:
        break;
    }
  }

  function advanceFromStep(session, completedField) {
    if (session.editingFromConfirm) {
      session.editingFromConfirm = false;
      session.step = 'confirmacao';
      return;
    }

    const order = [
      'nome_item',
      'palavras_excluidas',
      'preco_max',
      'garantia_olx',
      'envio_olx',
      'regiao',
      'intervalo_min',
      'confirmacao',
    ];
    const idx = order.indexOf(completedField);
    if (idx === -1 || idx === order.length - 1) {
      session.step = 'confirmacao';
      return;
    }
    const next = order[idx + 1];
    session.step = next === 'regiao' ? 'regiao_escopo' : next;
  }

  function ensureRegisteredUser(chatId, username) {
    const existing = db.getUserByChatId(chatId);
    if (existing) return { user: existing, limitReached: false };
    return db.registerUser(chatId, username);
  }

  async function handleCommandStart(ctx) {
    const chatId = String(ctx.chat.id);
    const username = ctx.from && (ctx.from.username || ctx.from.first_name) ? (ctx.from.username || ctx.from.first_name) : null;
    const reg = ensureRegisteredUser(chatId, username);

    if (reg.limitReached) {
      logger.warn('telegram', `Tentativa de cadastro acima do limite (${config.maxUsers})`, { chatId, username });
      await ctx.reply(
        `Limite máximo de ${config.maxUsers} usuários cadastrados atingido. Não é possível registrar novos usuários no momento.`
      );
      return;
    }

    await ctx.reply(
      [
        `Olá${username ? `, ${username}` : ''}! Bem-vindo ao Monitor OLX Brasil.`,
        ``,
        `Comandos disponíveis:`,
        `/addfiltro - Criar um novo filtro de monitoramento`,
        `/listarfiltros - Ver seus filtros ativos`,
        `/removerfiltro - Remover um filtro`,
        `/testar - Testar um filtro agora`,
        `/status - Ver status do bot`,
        `/cancelar - Cancelar criação de filtro atual`,
      ].join('\n')
    );
  }

  async function handleCommandAddFiltro(ctx) {
    const chatId = String(ctx.chat.id);
    const username = ctx.from && (ctx.from.username || ctx.from.first_name) ? (ctx.from.username || ctx.from.first_name) : null;
    const reg = ensureRegisteredUser(chatId, username);
    if (reg.limitReached) {
      await ctx.reply(`Limite máximo de ${config.maxUsers} usuários atingido.`);
      return;
    }

    const session = {
      userId: reg.user.id,
      step: 'nome_item',
      editingFromConfirm: false,
      pendingUf: null,
      draft: {
        nome_item: '',
        palavras_excluidas: [],
        preco_max: null,
        garantia_olx: 'indiferente',
        envio_olx: 'indiferente',
        escopo_regiao: 'brasil',
        estados: [],
        cidades: [],
        intervalo_min: config.intervaloDefault,
      },
    };
    sessions.set(chatId, session);
    await promptStep(ctx, session);
  }

  async function handleCommandCancelar(ctx) {
    const chatId = String(ctx.chat.id);
    if (sessions.has(chatId)) {
      sessions.delete(chatId);
      await ctx.reply('Criação de filtro cancelada. Nenhum filtro foi salvo.');
    } else {
      await ctx.reply('Não há nenhum fluxo ativo para cancelar.');
    }
  }

  async function handleCommandListarFiltros(ctx) {
    const chatId = String(ctx.chat.id);
    const user = db.getUserByChatId(chatId);
    if (!user) {
      await ctx.reply('Você ainda não está cadastrado. Envie /start primeiro.');
      return;
    }
    const filtros = db.listFiltrosByUser(user.id);
    if (filtros.length === 0) {
      await ctx.reply('Você não tem nenhum filtro ativo. Use /addfiltro para criar um.');
      return;
    }

    const blocos = filtros.map((f, i) => {
      const ultima = f.ultima_checagem_em ? f.ultima_checagem_em : 'nunca checado';
      return `#${f.id} (${i + 1}/${filtros.length})\n${formatarResumoFiltro(f)}\nÚltima checagem: ${ultima}`;
    });
    await ctx.reply(blocos.join('\n\n────────────────\n\n'));
  }

  async function handleCommandRemoverFiltro(ctx) {
    const chatId = String(ctx.chat.id);
    const user = db.getUserByChatId(chatId);
    if (!user) {
      await ctx.reply('Você ainda não está cadastrado. Envie /start primeiro.');
      return;
    }
    const filtros = db.listFiltrosByUser(user.id);
    if (filtros.length === 0) {
      await ctx.reply('Você não possui filtros para remover.');
      return;
    }

    const kb = new InlineKeyboard();
    for (const f of filtros) {
      kb.text(`🗑 #${f.id} - ${f.nome_item} (< ${formatarPrecoBRL(f.preco_max)})`, `del:${f.id}`).row();
    }
    await ctx.reply('Escolha o filtro que deseja remover:', { reply_markup: kb });
  }

  async function handleCommandTestar(ctx) {
    const chatId = String(ctx.chat.id);
    const user = db.getUserByChatId(chatId);
    if (!user) {
      await ctx.reply('Você ainda não está cadastrado. Envie /start primeiro.');
      return;
    }
    const filtros = db.listFiltrosByUser(user.id);
    if (filtros.length === 0) {
      await ctx.reply('Você não tem filtros cadastrados. Use /addfiltro primeiro.');
      return;
    }

    const kb = new InlineKeyboard();
    for (const f of filtros) {
      kb.text(`▶️ Testar #${f.id} - ${f.nome_item}`, `test:${f.id}`).row();
    }
    await ctx.reply('Escolha qual filtro deseja testar agora:', { reply_markup: kb });
  }

  async function handleCommandStatus(ctx) {
    const chatId = String(ctx.chat.id);
    const user = db.getUserByChatId(chatId);
    const stats = db.getStats();
    const userFiltros = user ? db.listFiltrosByUser(user.id).length : 0;
    const sched = getScheduler ? getScheduler().getStatus() : {};
    const scraperRunning = getScraper ? getScraper().isBrowserRunning() : false;
    const uptimeMin = Math.floor((Date.now() - startedAt) / 60000);
    const recentErrors = db.listRecentErrors(3);

    const lines = [
      `📊 Status do Monitor OLX`,
      `• Uptime: ${uptimeMin} min`,
      `• Banco de dados: ${db.driverName}`,
      `• Usuários cadastrados: ${stats.usersCount}/${config.maxUsers}`,
      `• Filtros ativos (total): ${stats.filtrosAtivosCount}`,
      `• Seus filtros ativos: ${userFiltros}`,
      `• Notificações enviadas: ${stats.anunciosNotificadosCount}`,
      `• Navegador Chromium: ${scraperRunning ? 'ativo (reutilizável)' : 'ocioso/desligado'}`,
      `• Scheduler: ${sched.running ? 'ativo' : 'parado'}${sched.checkingNow ? ' (checagem em andamento)' : ''}`,
      `• Backoff OLX: ${sched.backoffUntil ? `ativo até ${sched.backoffUntil}` : 'normal'}`,
    ];

    if (recentErrors.length > 0) {
      lines.push(`• Último erro: [${recentErrors[0].origem}] ${recentErrors[0].mensagem}`);
    } else {
      lines.push(`• Erros registrados: 0`);
    }

    await ctx.reply(lines.join('\n'));
  }

  async function handleTextMessage(ctx) {
    const chatId = String(ctx.chat.id);
    const text = (ctx.message && ctx.message.text ? ctx.message.text : '').trim();
    if (!text) return;

    if (text.startsWith('/start')) return handleCommandStart(ctx);
    if (text.startsWith('/addfiltro')) return handleCommandAddFiltro(ctx);
    if (text.startsWith('/listarfiltros')) return handleCommandListarFiltros(ctx);
    if (text.startsWith('/removerfiltro')) return handleCommandRemoverFiltro(ctx);
    if (text.startsWith('/testar')) return handleCommandTestar(ctx);
    if (text.startsWith('/status')) return handleCommandStatus(ctx);
    if (text.startsWith('/cancelar')) return handleCommandCancelar(ctx);

    const session = sessions.get(chatId);
    if (!session) {
      await ctx.reply('Use /addfiltro para criar um filtro ou /listarfiltros para ver os atuais.');
      return;
    }

    switch (session.step) {
      case 'nome_item': {
        if (text.length < 2) {
          await ctx.reply('Informe um nome de item válido (mínimo 2 caracteres).');
          return;
        }
        session.draft.nome_item = text;
        advanceFromStep(session, 'nome_item');
        await promptStep(ctx, session);
        break;
      }

      case 'palavras_excluidas': {
        session.draft.palavras_excluidas = parseExcludedWords(text);
        advanceFromStep(session, 'palavras_excluidas');
        await promptStep(ctx, session);
        break;
      }

      case 'preco_max': {
        const price = parsePriceInput(text);
        if (price === null || price <= 0) {
          await ctx.reply('Preço inválido. Digite um número positivo em reais (ex.: 1500 ou 1499,90):');
          return;
        }
        session.draft.preco_max = price;
        advanceFromStep(session, 'preco_max');
        await promptStep(ctx, session);
        break;
      }

      // Escolhas críticas proibidas por texto livre!
      case 'garantia_olx':
      case 'envio_olx':
      case 'regiao_escopo':
      case 'regiao_estados':
      case 'regiao_cidades_uf': {
        await ctx.reply('⚠️ Por favor, use apenas os botões abaixo para esta escolha (texto livre não é aceito).');
        await promptStep(ctx, session);
        break;
      }

      case 'regiao_cidades_nome': {
        const norm = normalizeText(text);
        if (AMBIGUOUS_YES_NO.has(norm) || text.length < 2) {
          await ctx.reply(
            `⚠️ "${text}" não parece um nome de cidade válido. Digite o nome da cidade em ${session.pendingUf} ou use os botões:`
          );
          await promptStep(ctx, session);
          return;
        }
        const uf = session.pendingUf;
        const exists = session.draft.cidades.some(
          (c) => c.uf === uf && normalizeText(c.cidade) === norm
        );
        if (!exists) {
          session.draft.cidades.push({ uf, cidade: text.trim() });
        }
        session.pendingUf = null;
        session.step = 'regiao_cidades_uf';
        await promptStep(ctx, session);
        break;
      }

      case 'intervalo_min': {
        const num = Number(text);
        if (!Number.isInteger(num) || num < 5 || num > 10) {
          await ctx.reply('Informe um número inteiro entre 5 e 10 minutos (ou clique em um botão):', {
            reply_markup: buildIntervaloKeyboard(config.intervaloDefault),
          });
          return;
        }
        session.draft.intervalo_min = clampInterval(num, config.intervaloDefault);
        advanceFromStep(session, 'intervalo_min');
        await promptStep(ctx, session);
        break;
      }

      case 'confirmacao':
      case 'editar_campo': {
        // Regra explícita: texto livre na confirmação reexibe o resumo e os botões, sem interpretar o texto!
        await sendConfirmationStep(ctx, session.draft);
        break;
      }

      default:
        break;
    }
  }

  async function handleCallbackQuery(ctx) {
    const chatId = String(ctx.chat.id);
    const data = ctx.callbackQuery && ctx.callbackQuery.data ? String(ctx.callbackQuery.data) : '';

    if (ctx.answerCallbackQuery) {
      await ctx.answerCallbackQuery().catch(() => {});
    }

    // Delete filter callback
    if (data.startsWith('del:')) {
      const filtroId = Number(data.slice(4));
      const user = db.getUserByChatId(chatId);
      if (!user) {
        await ctx.reply('Usuário não encontrado.');
        return;
      }
      const deleted = db.deleteFiltro(filtroId, user.id);
      await ctx.reply(deleted ? `✅ Filtro #${filtroId} removido.` : `Filtro #${filtroId} não encontrado.`);
      return;
    }

    // Manual test filter callback
    if (data.startsWith('test:')) {
      const filtroId = Number(data.slice(5));
      const user = db.getUserByChatId(chatId);
      if (!user) {
        await ctx.reply('Usuário não encontrado.');
        return;
      }
      const filtro = db.getFiltroById(filtroId);
      if (!filtro || filtro.user_id !== user.id) {
        await ctx.reply(`Filtro #${filtroId} não encontrado.`);
        return;
      }

      await ctx.reply(`🔍 Executando checagem do filtro #${filtro.id} (${filtro.nome_item})...`);
      try {
        const scheduler = getScheduler();
        const result = await scheduler.runFilterCheck(filtro, { isManualTest: true });
        await ctx.reply(
          `✅ Teste concluído para "${filtro.nome_item}":\n` +
            `• Coletados da OLX: ${result.totalCollected}\n` +
            `• Compatíveis com o filtro: ${result.totalMatched}\n` +
            `• Novos notificados agora: ${result.notifiedCount}` +
            (result.failedCount > 0 ? `\n• Falhas de envio: ${result.failedCount}` : '')
        );
      } catch (err) {
        await ctx.reply(`❌ Erro ao testar filtro #${filtro.id}: ${err.message}`);
      }
      return;
    }

    const session = sessions.get(chatId);
    if (!session) {
      await ctx.reply('Sessão expirada ou finalizada. Use /addfiltro para iniciar novamente.');
      return;
    }

    if (data === 'add:excluidas:skip' && session.step === 'palavras_excluidas') {
      session.draft.palavras_excluidas = [];
      advanceFromStep(session, 'palavras_excluidas');
      await promptStep(ctx, session);
      return;
    }

    if (data.startsWith('add:garantia:') && session.step === 'garantia_olx') {
      const val = data.split(':')[2];
      if (!['exigir', 'excluir', 'indiferente'].includes(val)) return;
      session.draft.garantia_olx = val;
      advanceFromStep(session, 'garantia_olx');
      await promptStep(ctx, session);
      return;
    }

    if (data.startsWith('add:envio:') && session.step === 'envio_olx') {
      const val = data.split(':')[2];
      if (!['exigir', 'excluir', 'indiferente'].includes(val)) return;
      session.draft.envio_olx = val;
      advanceFromStep(session, 'envio_olx');
      await promptStep(ctx, session);
      return;
    }

    if (data.startsWith('add:regiao_escopo:') && session.step === 'regiao_escopo') {
      const escopo = data.split(':')[2];
      if (escopo === 'brasil') {
        session.draft.escopo_regiao = 'brasil';
        session.draft.estados = [];
        session.draft.cidades = [];
        advanceFromStep(session, 'regiao');
        await promptStep(ctx, session);
        return;
      }
      if (escopo === 'estados') {
        session.draft.escopo_regiao = 'estados';
        session.draft.cidades = [];
        session.step = 'regiao_estados';
        await promptStep(ctx, session);
        return;
      }
      if (escopo === 'cidades') {
        session.draft.escopo_regiao = 'cidades';
        session.step = 'regiao_cidades_uf';
        await promptStep(ctx, session);
        return;
      }
    }

    // State multi-select
    if (data.startsWith('add:uf_toggle:') && session.step === 'regiao_estados') {
      const uf = normalizeUf(data.split(':')[2]);
      if (!uf) return;
      const idx = session.draft.estados.indexOf(uf);
      if (idx >= 0) {
        session.draft.estados.splice(idx, 1);
      } else {
        session.draft.estados.push(uf);
      }
      await promptStep(ctx, session);
      return;
    }

    if (data === 'add:regiao_estados:done' && session.step === 'regiao_estados') {
      if (session.draft.estados.length === 0) {
        await ctx.reply('Selecione pelo menos 1 estado antes de concluir.');
        await promptStep(ctx, session);
        return;
      }
      advanceFromStep(session, 'regiao');
      await promptStep(ctx, session);
      return;
    }

    if (data === 'add:regiao_estados:back' && session.step === 'regiao_estados') {
      session.step = 'regiao_escopo';
      await promptStep(ctx, session);
      return;
    }

    // City + UF selection
    if (data.startsWith('add:cidade_uf:') && session.step === 'regiao_cidades_uf') {
      const uf = normalizeUf(data.split(':')[2]);
      if (!uf) return;
      session.pendingUf = uf;
      session.step = 'regiao_cidades_nome';
      await promptStep(ctx, session);
      return;
    }

    if (data.startsWith('add:regiao_cidades:add_uf:') && session.step === 'regiao_cidades_nome') {
      const uf = normalizeUf(data.split(':')[3]);
      if (uf && !session.draft.estados.includes(uf)) {
        session.draft.estados.push(uf);
      }
      session.pendingUf = null;
      session.step = 'regiao_cidades_uf';
      await promptStep(ctx, session);
      return;
    }

    if (data === 'add:regiao_cidades:pick_uf' && session.step === 'regiao_cidades_nome') {
      session.pendingUf = null;
      session.step = 'regiao_cidades_uf';
      await promptStep(ctx, session);
      return;
    }

    if (
      data === 'add:regiao_cidades:clear' &&
      (session.step === 'regiao_cidades_uf' || session.step === 'regiao_cidades_nome')
    ) {
      session.draft.estados = [];
      session.draft.cidades = [];
      session.pendingUf = null;
      session.step = 'regiao_cidades_uf';
      await promptStep(ctx, session);
      return;
    }

    if (
      data === 'add:regiao_cidades:back' &&
      (session.step === 'regiao_cidades_uf' || session.step === 'regiao_cidades_nome')
    ) {
      session.pendingUf = null;
      session.step = 'regiao_escopo';
      await promptStep(ctx, session);
      return;
    }

    if (
      data === 'add:regiao_cidades:done' &&
      (session.step === 'regiao_cidades_uf' || session.step === 'regiao_cidades_nome')
    ) {
      if (session.draft.estados.length === 0 && session.draft.cidades.length === 0) {
        await ctx.reply('Adicione pelo menos uma cidade ou um estado antes de concluir.');
        await promptStep(ctx, session);
        return;
      }
      session.pendingUf = null;
      advanceFromStep(session, 'regiao');
      await promptStep(ctx, session);
      return;
    }

    if (data.startsWith('add:intervalo:') && session.step === 'intervalo_min') {
      const min = clampInterval(data.split(':')[2], config.intervaloDefault);
      session.draft.intervalo_min = min;
      advanceFromStep(session, 'intervalo_min');
      await promptStep(ctx, session);
      return;
    }

    // Final confirmation step
    if (data === 'add:confirm:save' && session.step === 'confirmacao') {
      const saved = db.createFiltro(session.userId, session.draft);
      sessions.delete(chatId);
      await ctx.reply(
        `✅ Filtro #${saved.id} salvo com sucesso!\n\n${formatarResumoFiltro(saved)}\n\nO monitoramento começará na próxima checagem.`
      );
      return;
    }

    if (data === 'add:confirm:cancel' && session.step === 'confirmacao') {
      sessions.delete(chatId);
      await ctx.reply('❌ Filtro descartado. Nenhum registro foi gravado.');
      return;
    }

    if (data === 'add:confirm:edit' && session.step === 'confirmacao') {
      session.step = 'editar_campo';
      await promptStep(ctx, session);
      return;
    }

    if (data.startsWith('add:edit_field:') && session.step === 'editar_campo') {
      const field = data.split(':')[2];
      if (field === 'back') {
        session.editingFromConfirm = false;
        session.step = 'confirmacao';
        await promptStep(ctx, session);
        return;
      }
      session.editingFromConfirm = true;
      session.step = field === 'regiao' ? 'regiao_escopo' : field;
      await promptStep(ctx, session);
    }
  }

  async function sendWithRetry(chatId, text, maxAttempts = 3) {
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await sendMessageFn(String(chatId), text);
        return;
      } catch (err) {
        lastErr = err;
        const retryAfterSec =
          err && err.parameters && Number(err.parameters.retry_after)
            ? Number(err.parameters.retry_after)
            : attempt * 2;
        if (attempt < maxAttempts) {
          await sleep(retryAfterSec * 1000);
        }
      }
    }
    throw lastErr;
  }

  async function notifyAd(chatId, filtro, ad) {
    const text = formatAdMessage(filtro, ad);
    await sendWithRetry(chatId, text, 3);
  }

  async function alertAdmin(titulo, detalhes) {
    if (!config.adminChatId) return;
    const detailText = detalhes
      ? `\nDetalhes: ${typeof detalhes === 'string' ? detalhes : JSON.stringify(detalhes).slice(0, 1000)}`
      : '';
    const text = `🚨 ALERTA DO BOT OLX\n${titulo}${detailText}`;
    try {
      await sendMessageFn(String(config.adminChatId), text);
    } catch (err) {
      logger.error('telegram', `Falha ao enviar alerta para ADMIN_CHAT_ID: ${err.message}`);
    }
  }

  async function sendAdminMessage(text) {
    if (!config.adminChatId) return;
    try {
      await sendMessageFn(String(config.adminChatId), text);
    } catch (err) {
      logger.error('telegram', `Falha ao enviar mensagem para ADMIN_CHAT_ID: ${err.message}`);
    }
  }

  return {
    sessions,
    handleCommandStart,
    handleCommandAddFiltro,
    handleCommandListarFiltros,
    handleCommandRemoverFiltro,
    handleCommandTestar,
    handleCommandStatus,
    handleCommandCancelar,
    handleTextMessage,
    handleCallbackQuery,
    notifyAd,
    alertAdmin,
    sendAdminMessage,
  };
}

function createTelegramBot({ db, config, logger, getScheduler, getScraper }) {
  const bot = new Bot(config.telegramToken);

  const controller = createBotController({
    db,
    config,
    logger,
    getScheduler,
    getScraper,
    sendMessageFn: async (chatId, text, extra) => {
      await bot.api.sendMessage(chatId, text, extra);
    },
  });

  bot.command('start', (ctx) => controller.handleCommandStart(ctx));
  bot.command('addfiltro', (ctx) => controller.handleCommandAddFiltro(ctx));
  bot.command('listarfiltros', (ctx) => controller.handleCommandListarFiltros(ctx));
  bot.command('removerfiltro', (ctx) => controller.handleCommandRemoverFiltro(ctx));
  bot.command('testar', (ctx) => controller.handleCommandTestar(ctx));
  bot.command('status', (ctx) => controller.handleCommandStatus(ctx));
  bot.command('cancelar', (ctx) => controller.handleCommandCancelar(ctx));

  bot.on('callback_query:data', (ctx) => controller.handleCallbackQuery(ctx));
  bot.on('message:text', (ctx) => controller.handleTextMessage(ctx));

  bot.catch((err) => {
    logger.error('telegram', `Erro no bot Telegram: ${err.message}`, err, { notifyAdmin: true });
  });

  return {
    bot,
    controller,
    async start() {
      await bot.api.setMyCommands([
        { command: 'start', description: 'Iniciar e cadastrar no bot' },
        { command: 'addfiltro', description: 'Criar novo filtro de monitoramento' },
        { command: 'listarfiltros', description: 'Listar filtros ativos' },
        { command: 'removerfiltro', description: 'Remover um filtro' },
        { command: 'testar', description: 'Testar um filtro agora' },
        { command: 'status', description: 'Ver status do bot' },
        { command: 'cancelar', description: 'Cancelar cadastro atual' },
      ]).catch(() => {});
      bot.start({
        onStart: (botInfo) => {
          logger.info('telegram', `Bot Telegram conectado como @${botInfo.username}`);
        },
      });
    },
    async stop() {
      await bot.stop();
    },
  };
}

module.exports = {
  createBotController,
  createTelegramBot,
  parsePriceInput,
  formatAdMessage,
  buildTriStateKeyboard,
  buildRegiaoEscopoKeyboard,
  buildConfirmacaoKeyboard,
};
