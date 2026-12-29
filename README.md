# Monitor OLX Brasil (Termux + Telegram)

Bot em Node.js projetado para rodar localmente no **Termux** (Android, ex.: Motorola Moto E7 Power), monitorando anúncios da **OLX Brasil** com Chromium real (`puppeteer-core`) e enviando notificações via **Telegram Bot API**.

---

## Sumário

1. [Arquitetura e Recursos](#arquitetura-e-recursos)
2. [Instalação no Termux](#instalação-no-termux)
3. [Fallback com `proot-distro` (se o Chromium nativo do Termux falhar)](#fallback-com-proot-distro-se-o-chromium-nativo-do-termux-falhar)
4. [Criar o Bot no Telegram e configurar `.env`](#criar-o-bot-no-telegram-e-configurar-env)
5. [Manter ativo no Moto E7 Power (`tmux`, `wake-lock` e bateria)](#manter-ativo-no-moto-e7-power-tmux-wake-lock-e-bateria)
6. [Comandos do Bot e Regras dos Filtros](#comandos-do-bot-e-regras-dos-filtros)
7. [Testes Automatizados](#testes-automatizados)
8. [Limitações e Riscos](#limitações-e-riscos)

---

## Arquitetura e Recursos

- **`index.js`**: entrypoint com encerramento seguro (`SIGINT`/`SIGTERM`).
- **`src/config.js`**: carrega e valida variáveis do `.env`.
- **`src/db.js`**: persistência SQLite isolada, usando nativamente `node:sqlite` (Node 24+ ou 22.5+) com **fallback automático para `sql.js`** (WASM em JS puro, sem compilação nativa C++). Evita `better-sqlite3` por incompatibilidades de compilação no Termux/ARM.
- **`src/filtros/regiao.js` e `src/filtros/matcher.js`**:
  - Busca case-insensitive e sem acentos no título (todas as palavras obrigatórias devem aparecer; palavras excludentes bloqueiam o anúncio).
  - Preço máximo estritamente menor (`preco < preco_max`).
  - `garantia_olx` e `envio_olx`: `"exigir"` | `"excluir"` | `"indiferente"`.
  - `"Brasil"` sempre significa ausência de filtro nesse quesito.
  - Região por regra **OR**: aceita se o estado estiver em `estados` **OU** se o par `{ uf, cidade }` estiver em `cidades`.
- **`src/scraper/olx.js`**:
  - Controla o Chromium do sistema via `puppeteer-core`.
  - Reutiliza uma única instância do navegador entre checagens e fecha páginas ociosas após cada consulta para economizar RAM.
  - Coloca o máximo de filtros possível na URL pública de busca (`q`, `pe`, `sf=1`, `estado-<uf>`, paginação `o=`) e aplica paginação até esgotar resultados.
  - Rate limit com jitter de `2s–5s` entre páginas.
  - Detecta bloqueios/CAPTCHAs (`OlxBlockedError`) e mudanças de layout (`OlxLayoutError`).
- **`src/scheduler.js`**:
  - Checagem periódica (intervalo configurável por filtro entre **5 e 10 minutos**, padrão 8).
  - Primeira checagem notifica **todos** os anúncios compatíveis existentes; checagens seguintes notificam apenas IDs inéditos.
  - Deduplicação por `(user_id, filtro_id, anuncio_id)` gravada **somente após envio bem-sucedido** no Telegram.
  - Backoff exponencial (5 → 10 → 20 → 40 → 60 min) em caso de bloqueio da OLX + alerta imediato ao `ADMIN_CHAT_ID`.
- **`src/bot/telegram.js`**:
  - Máximo de **6 usuários cadastrados**.
  - Escolhas críticas (**Garantia OLX**, **Envio OLX**, **Região**) feitas **exclusivamente por botões inline** (nunca texto livre `"sim"`/`"não"`).
  - Resumo completo em linguagem natural antes de gravar, exigindo clique em **Confirmar** (texto livre nessa etapa apenas reexibe o resumo e os botões).

---

## Instalação no Termux

> Instale o Termux pelo **F-Droid** ou **GitHub Releases** (a versão da Google Play Store é desatualizada).

### 1. Atualizar pacotes e instalar dependências básicas

```bash
pkg update && pkg upgrade -y
pkg install -y git tmux termux-api
```

### 2. Instalar Node.js LTS (preferência Node 24+) e verificar versão

No Termux:

```bash
pkg install -y nodejs-lts
```

Verifique a versão instalada:

```bash
node -v
npm -v
```

- Se exibir **`v24.x.x`** (ou superior), o módulo nativo `node:sqlite` será usado diretamente sem flags ou compilação.
- Se exibir **`v22.x.x`** ou **`v20.x.x`**, o módulo `src/db.js` detecta automaticamente e usa o fallback `sql.js` (WASM) caso `node:sqlite` não esteja disponível.
- *(Opcional)* Se quiser instalar explicitamente Node 24 via `nvm` em ambiente Linux/proot:
  ```bash
  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
  nvm install 24
  node -v
  ```

### 3. Instalar o Chromium nativo do Termux via `x11-repo`

**NÃO** use `npx playwright install chromium` nem downloads automáticos do Puppeteer: eles baixam binários compilados para `glibc` e falham no ambiente Bionic do Termux.

Instale pelo repositório X11 do Termux:

```bash
pkg install -y x11-repo
pkg install -y chromium
```

Verifique onde o binário foi instalado:

```bash
which chromium-browser || which chromium
```

Normalmente o caminho é `/data/data/com.termux/files/usr/bin/chromium-browser`.

### 4. Baixar o projeto e instalar dependências Node

```bash
cd ~
# Copie ou clone o projeto para ~/olx-monitor-bot
cd ~/olx-monitor-bot
npm install
```

> `package.json` usa `puppeteer-core` (não baixa navegador).

---

## Fallback com `proot-distro` (se o Chromium nativo do Termux falhar)

Em alguns aparelhos Android / versões de ROM, o Chromium compilado para o Termux pode fechar com erro de memória ou biblioteca. Nesse caso, use **Debian** ou **Ubuntu** via `proot-distro` (prefira Debian/Ubuntu em vez de Alpine, pois Chromium usa `glibc` e `musl`/Alpine costuma gerar problemas com fontes/bibliotecas).

**Importante:** prefira rodar o **bot inteiro dentro do proot** (Node + Chromium juntos), usando `--no-sandbox` (porque o `proot` não possui namespaces reais de kernel).

### Passos com Debian no `proot-distro`:

```bash
# No Termux:
pkg install -y proot-distro
proot-distro install debian
proot-distro login debian
```

Dentro do Debian (`proot`):

```bash
apt update && apt upgrade -y
apt install -y chromium nodejs npm git curl ca-certificates
```

*(Para instalar Node 24 LTS dentro do Debian proot, caso o repositório padrão traga versão antiga, use NodeSource ou `nvm`.)*

No arquivo `.env` dentro do `proot`:

```env
CHROMIUM_PATH=/usr/bin/chromium
CHROMIUM_NO_SANDBOX=true
```

Inicie o bot dentro do próprio `proot` (dentro de uma sessão `tmux` iniciada no Termux ou dentro do proot).

### Últimas alternativas se Debian/Ubuntu também falhar

1. **Alpine via `proot-distro`** (`proot-distro install alpine` + `apk add chromium nodejs npm`), mantendo `CHROMIUM_NO_SANDBOX=true`.
2. **Firefox headless do `x11-repo`** no Termux (`pkg install x11-repo && pkg install firefox`), exigindo adaptação de `browser: 'firefox'` no `puppeteer-core` se necessário.

---

## Criar o Bot no Telegram e configurar `.env`

1. No Telegram, abra conversa com **`@BotFather`**.
2. Envie `/newbot`, escolha um nome e um username (terminado em `bot`).
3. Copie o **Token** gerado.
4. Para descobrir o `ADMIN_CHAT_ID` (seu ID numérico do Telegram):
   - Abra conversa com **`@userinfobot`** e envie `/start` (ou use `/start` no seu bot e consulte os logs).
5. Crie o arquivo `.env` a partir do exemplo:

```bash
cp .env.example .env
nano .env
```

Preencha ao menos:

```env
TELEGRAM_TOKEN=123456789:ABCdef...
ADMIN_CHAT_ID=987654321
INTERVALO_DEFAULT=8
# Se estiver no Termux padrão, pode deixar vazio ou apontar explicitamente:
CHROMIUM_PATH=/data/data/com.termux/files/usr/bin/chromium-browser
# Altere para true se rodar dentro de proot-distro:
CHROMIUM_NO_SANDBOX=false
```

---

## Manter ativo no Moto E7 Power (`tmux`, `wake-lock` e bateria)

### 1. Desativar otimização de bateria para o Termux no Android

No Android (e especificamente no **Moto E7 Power**), o sistema mata processos em segundo plano se a bateria estiver otimizada:

1. Abra **Configurações** do Android → **Apps e notificações** (ou **Aplicativos**).
2. Toque em **Ver todos os apps** → selecione **Termux**.
3. Toque em **Avançado** → **Bateria** → **Otimização de bateria** (ou **Uso da bateria do app**).
4. Mude o filtro no topo de *"Não otimizados"* para **"Todos os apps"**.
5. Encontre **Termux** e selecione **"Não otimizar"** (ou **"Sem restrições"**).
6. Repita o mesmo processo para o app **Termux:API** (se instalado) e para **Termux:Boot** (se usar inicialização automática).
7. Nas configurações gerais de **Bateria**, desative **Bateria Adaptável** / **Economia de bateria** enquanto o celular estiver dedicado ao bot.
8. Mantenha o aparelho conectado ao carregador (ou com tomada temporizada) e, se desejar, ative **Manter tela ativa ao carregar** nas *Opções do desenvolvedor* caso a ROM ainda suspenda processos com tela apagada.

### 2. Ativar Wake Lock e rodar em `tmux`

No Termux:

```bash
# Impede a CPU de entrar em deep sleep:
termux-wake-lock

# Cria uma sessão persistente no tmux:
tmux new -s olxbot
```

Dentro do `tmux`:

```bash
cd ~/olx-monitor-bot
npm start
```

Para **desanexar** do `tmux` deixando o bot rodando em segundo plano:
- Pressione `Ctrl + B`, solte e pressione `D`.

Para **voltar** à sessão e ver os logs ao vivo:

```bash
tmux attach -t olxbot
```

Para encerrar o bot com segurança dentro do `tmux`, pressione `Ctrl + C`.

---

## Comandos do Bot e Regras dos Filtros

- `/start` — Cadastra seu usuário no bot (limite máximo de 6 usuários).
- `/addfiltro` — Inicia o assistente passo a passo para criar um filtro:
  1. **Nome do item**: busca case-insensitive no título (todas as palavras informadas precisam aparecer).
  2. **Palavras excludentes** *(opcional)*: separadas por vírgula (ex.: `bomba, minerado`) ou botão **Nenhuma (pular)**.
  3. **Preço máximo (BRL)**: notifica apenas preços **estritamente menores** que esse valor (`preco < preco_max`).
  4. **Garantia OLX** *(somente botões)*: `Só com` (`exigir`), `Só sem` (`excluir`), `Tanto faz` (`indiferente`).
  5. **Envio OLX** *(somente botões)*: `Só com` (`exigir`), `Só sem` (`excluir`), `Tanto faz` (`indiferente`).
  6. **Região** *(somente botões para escopo/estados)*: `Brasil todo`, `Escolher estados` ou `Escolher cidades` (pares UF + cidade e/ou estados inteiros, avaliados por **OR**).
  7. **Intervalo**: 5 a 10 minutos (padrão 8).
  8. **Confirmação final**: exibe o resumo completo em linguagem natural e os botões **Confirmar**, **Cancelar** e **Editar**. Nada é salvo antes do clique em **Confirmar**.
- `/listarfiltros` — Lista seus filtros ativos com resumo completo.
- `/removerfiltro` — Exibe botões para apagar um filtro.
- `/testar` — Executa imediatamente a busca de um filtro selecionado.
- `/status` — Mostra uptime, driver SQLite em uso (`node:sqlite` ou `sql.js`), usuários cadastrados, filtros ativos, status do Chromium, backoff e últimos erros.
- `/cancelar` — Cancela o cadastro de filtro em andamento.

---

## Testes Automatizados

Para rodar toda a suíte de testes unitários e de integração (sem precisar de token do Telegram ou Chromium ativo):

```bash
npm test
```

---

## Limitações e Riscos

1. **Bloqueios e CAPTCHAs da OLX**: a OLX Brasil não oferece API pública de anúncios e utiliza proteções anti-bot (como Cloudflare/rate limits/CAPTCHAs). Mesmo utilizando um navegador Chromium real e intervalo conservador (`2s–5s` entre páginas e `5–10 min` por filtro), **a coleta não é garantida** e o bot pode receber bloqueios temporários ou permanentes.
2. **Backoff automático, sem contorno abusivo**: ao detectar HTTP 403/429 ou desafio CAPTCHA, o bot registra o erro, alerta o administrador e aplica backoff exponencial (até 60 min). O bot **não** implementa resolução de CAPTCHA por terceiros, rotação agressiva de proxies ou evasão em massa que viole os Termos de Uso da OLX.
3. **Dependência de HTML e layout**: a extração depende da estrutura atual da página pública da OLX (`__NEXT_DATA__` e seletores de cards DOM). Mudanças no front-end da OLX podem quebrar a extração sem aviso prévio; nesses casos o bot loga `OlxLayoutError` e alerta o administrador, em vez de falhar silenciosamente.
4. **Dependência do Chromium no Android/Termux**: atualizações do Android ou do Termux podem quebrar o binário do Chromium no `x11-repo`, exigindo migração para o fallback via `proot-distro` (Debian/Ubuntu).
5. **Hardware modesto (Moto E7 Power)**: embora o bot reutilize uma única instância do Chromium e feche páginas ociosas, abrir muitas páginas simultâneas em filtros muito genéricos (ex.: termo muito amplo em `"Brasil todo"`) aumenta consumo de RAM e tempo de paginação. Prefira termos específicos e filtros de região quando possível.
