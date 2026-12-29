'use strict';

const fs = require('node:fs');
const puppeteer = require('puppeteer-core');
const { normalizeUf } = require('../filtros/regiao');

class OlxBlockedError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'OlxBlockedError';
    this.details = details;
  }
}

class OlxLayoutError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'OlxLayoutError';
    this.details = details;
  }
}

const DEFAULT_CHROMIUM_PATHS = [
  '/data/data/com.termux/files/usr/bin/chromium-browser',
  '/data/data/com.termux/files/usr/bin/chromium',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/snap/bin/chromium',
];

function detectChromiumPath(configuredPath) {
  if (configuredPath) {
    return configuredPath;
  }
  for (const candidate of DEFAULT_CHROMIUM_PATHS) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return '';
}

function isRunningInProot() {
  if (process.env.PROOT_TMP_DIR) return true;
  try {
    const version = fs.readFileSync('/proc/version', 'utf8');
    if (/proot/i.test(version)) return true;
  } catch {
    // ignore
  }
  return false;
}

function parsePriceBRL(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/R\$/gi, '')
    .replace(/\s+/g, '')
    .replace(/\./g, '')
    .replace(',', '.');
  const match = cleaned.match(/(\d+(?:\.\d{1,2})?)/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function extractIdFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const match = url.match(/-(\d{6,})(?:[?#].*)?$/);
  if (match) return match[1];
  const alt = url.match(/\/(\d{7,})(?:[/?#].*)?$/);
  return alt ? alt[1] : null;
}

function extractUfFromUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const match = url.match(/^https?:\/\/([a-z]{2})\.olx\.com\.br/i);
  if (match) return normalizeUf(match[1]);
  const pathMatch = url.match(/\/estado-([a-z]{2})\//i);
  return pathMatch ? normalizeUf(pathMatch[1]) : '';
}

function parseLocationText(locText, fallbackUrl = '') {
  const result = {
    cidade: '',
    estado: extractUfFromUrl(fallbackUrl),
  };
  if (!locText || typeof locText !== 'string') return result;

  const trimmed = locText.trim();
  // Formats: "Niterói, RJ", "São Paulo - SP", "Campinas, São Paulo - SP", "Niterói - Rio de Janeiro, RJ"
  const ufMatch = trimmed.match(/(?:,|-|\s)\s*([A-Z]{2})\b/);
  if (ufMatch) {
    const uf = normalizeUf(ufMatch[1]);
    if (uf) result.estado = uf;
  }

  // City is usually before comma or hyphen
  const beforeUf = trimmed.replace(/(?:,|-)\s*[A-Z]{2}\b.*$/, '').trim();
  const parts = beforeUf.split(/\s*[-–,]\s*/).filter(Boolean);
  if (parts.length > 0) {
    // If "Bairro, Cidade" or "Cidade" - take last meaningful city segment if two parts, or first if "Cidade - Bairro"?
    // On OLX cards, location is typically "Cidade, UF" or "Cidade - Bairro, UF" or "Bairro, Cidade - UF"
    result.cidade = parts[0].trim();
  }
  return result;
}

function buildSearchTargets(filtro) {
  const escopo = (filtro.escopo_regiao || 'brasil').toLowerCase();
  const ufsSet = new Set();

  if (escopo !== 'brasil') {
    for (const uf of filtro.estados || []) {
      const n = normalizeUf(uf);
      if (n) ufsSet.add(n);
    }
    if (escopo === 'cidades') {
      for (const pair of filtro.cidades || []) {
        const n = normalizeUf(pair && pair.uf);
        if (n) ufsSet.add(n);
      }
    }
  }

  // If brasil or > 3 states, query /brasil once and filter locally to reduce page loads
  if (escopo === 'brasil' || ufsSet.size === 0 || ufsSet.size > 3) {
    return [{ scopeLabel: 'brasil', basePath: 'https://www.olx.com.br/brasil' }];
  }

  return Array.from(ufsSet).map((uf) => ({
    scopeLabel: uf,
    basePath: `https://www.olx.com.br/estado-${uf.toLowerCase()}`,
  }));
}

function buildSearchUrl(basePath, filtro, page = 1) {
  const url = new URL(basePath);
  if (filtro.nome_item) {
    url.searchParams.set('q', String(filtro.nome_item).trim());
  }
  if (filtro.preco_max && Number.isFinite(Number(filtro.preco_max))) {
    // Keep upper bound inclusive in OLX URL; matcher enforces strictly < preco_max
    url.searchParams.set('pe', String(Math.ceil(Number(filtro.preco_max))));
  }
  // Sort by most recent
  url.searchParams.set('sf', '1');
  if (page > 1) {
    url.searchParams.set('o', String(page));
  }
  return url.toString();
}

function detectBlockOrCaptcha({ status, title = '', html = '' }) {
  if (status === 403 || status === 429) {
    return `HTTP ${status} recebido da OLX`;
  }
  const combined = `${title}\n${html.slice(0, 25000)}`.toLowerCase();
  const blockSignatures = [
    'attention required! | cloudflare',
    'cf-browser-verification',
    'cf-challenge',
    'challenge-platform',
    'just a moment...',
    'g-recaptcha',
    'hcaptcha',
    'turnstile',
    'verify you are human',
    'verifique que você é humano',
    'nao sou um robo',
    'não sou um robô',
    'access denied',
    'px-captcha',
    'datadome',
  ];
  for (const sig of blockSignatures) {
    if (combined.includes(sig)) {
      return `Bloqueio/CAPTCHA detectado (${sig})`;
    }
  }
  return null;
}

function isEmptySearchPage({ title = '', text = '' }) {
  const combined = `${title}\n${text}`.toLowerCase();
  const emptyPhrases = [
    'nenhum anúncio encontrado',
    'nenhum anuncio encontrado',
    'ops! nenhum anúncio',
    'ops! nenhum anuncio',
    'não encontramos anúncios',
    'nao encontramos anuncios',
    'nenhum resultado encontrado',
    '0 resultados',
  ];
  return emptyPhrases.some((p) => combined.includes(p));
}

function normalizeNextDataAd(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const url = raw.url || raw.friendlyUrl || '';
  const id = String(raw.listId || raw.id || extractIdFromUrl(url) || '');
  const titulo = String(raw.subject || raw.title || '').trim();
  if (!id || !titulo || !url) return null;

  const preco = parsePriceBRL(raw.priceValue !== undefined ? raw.priceValue : raw.price);

  const locDetails = raw.locationDetails || {};
  let estado = normalizeUf(locDetails.uf || raw.state || '');
  let cidade = String(locDetails.municipality || locDetails.city || raw.city || '').trim();

  if ((!estado || !cidade) && raw.location) {
    const parsedLoc = parseLocationText(raw.location, url);
    if (!estado) estado = parsedLoc.estado;
    if (!cidade) cidade = parsedLoc.cidade;
  }
  if (!estado) {
    estado = extractUfFromUrl(url);
  }

  // Garantia OLX / OLX Pay
  let garantiaOlx = false;
  if (typeof raw.olxPay === 'boolean') {
    garantiaOlx = raw.olxPay;
  } else if (raw.olxPay && typeof raw.olxPay === 'object') {
    garantiaOlx = Boolean(raw.olxPay.enabled ?? raw.olxPay.active ?? true);
  } else if (typeof raw.hasOlxPay === 'boolean') {
    garantiaOlx = raw.hasOlxPay;
  } else if (Array.isArray(raw.badges)) {
    garantiaOlx = raw.badges.some((b) => /garantia|olx\s*pay/i.test(String(b)));
  }

  // Envio OLX / Entrega Fácil
  let envioOlx = false;
  if (typeof raw.olxDelivery === 'boolean') {
    envioOlx = raw.olxDelivery;
  } else if (raw.olxDelivery && typeof raw.olxDelivery === 'object') {
    envioOlx = Boolean(raw.olxDelivery.enabled ?? raw.olxDelivery.active ?? true);
  } else if (typeof raw.hasOlxDelivery === 'boolean') {
    envioOlx = raw.hasOlxDelivery;
  } else if (Array.isArray(raw.badges)) {
    envioOlx = raw.badges.some((b) => /entrega|envio|frete/i.test(String(b)));
  }

  return {
    id,
    titulo,
    preco,
    url,
    estado,
    cidade,
    garantia_olx: garantiaOlx,
    envio_olx: envioOlx,
  };
}

function findNextDataAdsAndPagination(nextData) {
  if (!nextData || typeof nextData !== 'object') {
    return { ads: [], totalPages: null, hasNextPage: false, foundContainer: false };
  }

  const pageProps = nextData.props && nextData.props.pageProps;
  if (!pageProps || typeof pageProps !== 'object') {
    return { ads: [], totalPages: null, hasNextPage: false, foundContainer: false };
  }

  let rawAds = null;
  if (Array.isArray(pageProps.ads)) {
    rawAds = pageProps.ads;
  } else if (pageProps.searchResult && Array.isArray(pageProps.searchResult.ads)) {
    rawAds = pageProps.searchResult.ads;
  } else if (pageProps.listingProps && Array.isArray(pageProps.listingProps.ads)) {
    rawAds = pageProps.listingProps.ads;
  }

  if (!Array.isArray(rawAds)) {
    return { ads: [], totalPages: null, hasNextPage: false, foundContainer: false };
  }

  const ads = rawAds.map(normalizeNextDataAd).filter(Boolean);

  const totalOfAds = Number(pageProps.totalOfAds ?? pageProps.totalAds ?? NaN);
  const pageSize = Number(pageProps.pageSize ?? 50);
  const currentPage = Number(pageProps.page ?? 1);
  let totalPages = null;
  if (Number.isFinite(totalOfAds) && totalOfAds >= 0 && pageSize > 0) {
    totalPages = Math.max(1, Math.ceil(totalOfAds / pageSize));
  }

  const hasNextPage = totalPages !== null ? currentPage < totalPages : ads.length >= 40;
  return {
    ads,
    totalPages,
    hasNextPage,
    foundContainer: true,
  };
}

/**
 * Parses HTML string (used both in browser fallback and unit tests without browser).
 */
function parseOlxHtml(html) {
  const nextMatch = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (nextMatch) {
    try {
      const json = JSON.parse(nextMatch[1]);
      const extracted = findNextDataAdsAndPagination(json);
      if (extracted.foundContainer) {
        return extracted;
      }
    } catch {
      // fallback to regex/DOM parsing
    }
  }

  return {
    ads: [],
    totalPages: null,
    hasNextPage: false,
    foundContainer: false,
  };
}

function randomDelayMs(minMs, maxMs) {
  const span = Math.max(0, maxMs - minMs);
  return minMs + Math.floor(Math.random() * (span + 1));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createOlxScraper({ config, logger }) {
  let browser = null;
  let launchingPromise = null;

  async function getBrowser() {
    if (browser && browser.connected) {
      return browser;
    }
    if (launchingPromise) {
      return launchingPromise;
    }

    launchingPromise = (async () => {
      const executablePath = detectChromiumPath(config.chromiumPath);
      if (!executablePath) {
        throw new Error(
          'Executável do Chromium não encontrado. Instale com "pkg install x11-repo && pkg install chromium" no Termux ou defina CHROMIUM_PATH no .env.'
        );
      }

      const args = [
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-extensions',
        '--disable-sync',
        '--disable-translate',
        '--mute-audio',
      ];

      if (config.chromiumNoSandbox || isRunningInProot()) {
        args.push('--no-sandbox', '--disable-setuid-sandbox');
      }

      logger.info('scraper', `Iniciando Chromium em ${executablePath}`, {
        noSandbox: args.includes('--no-sandbox'),
      });

      const instance = await puppeteer.launch({
        executablePath,
        headless: config.headless ? 'new' : false,
        args,
        defaultViewport: { width: 1280, height: 800 },
      });

      instance.on('disconnected', () => {
        if (browser === instance) {
          browser = null;
        }
      });

      browser = instance;
      return browser;
    })();

    try {
      return await launchingPromise;
    } finally {
      launchingPromise = null;
    }
  }

  async function extractFromPage(page) {
    return page.evaluate(() => {
      const nextScript = document.querySelector('#__NEXT_DATA__');
      let nextData = null;
      if (nextScript && nextScript.textContent) {
        try {
          nextData = JSON.parse(nextScript.textContent);
        } catch {
          nextData = null;
        }
      }

      const domCards = [];
      const cardSelectors = [
        'section[data-ds-component="DS-AdCard"]',
        'div[data-ds-component="DS-AdCard"]',
        'li[data-lurker_list_id]',
        'a[data-ds-component="DS-NewAdCard-Link"]',
      ];
      const nodes = document.querySelectorAll(cardSelectors.join(','));
      nodes.forEach((node) => {
        const linkEl = node.tagName === 'A' ? node : node.querySelector('a[href*="olx.com.br"]');
        const url = linkEl ? linkEl.href : '';
        const titleEl =
          node.querySelector('h2') ||
          node.querySelector('[data-ds-component="DS-Text"]') ||
          linkEl;
        const titulo = titleEl ? titleEl.textContent.trim() : '';

        const text = node.innerText || '';
        const priceMatch = text.match(/R\$\s*[\d.,]+/);
        const precoText = priceMatch ? priceMatch[0] : '';

        const locEl =
          node.querySelector('[aria-label*="Localização"]') ||
          node.querySelector('p[class*="location"]') ||
          Array.from(node.querySelectorAll('p, span')).find((el) =>
            /,\s*[A-Z]{2}\b|-\s*[A-Z]{2}\b/.test(el.textContent || '')
          );
        const location = locEl ? locEl.textContent.trim() : '';

        const lower = text.toLowerCase();
        const garantia = lower.includes('garantia') || lower.includes('olx pay') || lower.includes('parcele sem juros');
        const envio = lower.includes('entrega fácil') || lower.includes('entrega facil') || lower.includes('frete');

        if (url && titulo) {
          domCards.push({ url, titulo, precoText, location, garantia, envio });
        }
      });

      const hasNextDom = Boolean(
        document.querySelector('a[data-ds-component="DS-Pagination-Next"], a[aria-label*="Próxima"], button[aria-label*="Próxima"]')
      );

      return {
        title: document.title || '',
        bodyText: (document.body && document.body.innerText ? document.body.innerText.slice(0, 5000) : ''),
        nextData,
        domCards,
        hasNextDom,
      };
    });
  }

  async function scrapePage(browserInstance, url) {
    let page = null;
    try {
      page = await browserInstance.newPage();
      await page.setUserAgent(
        'Mozilla/5.0 (Linux; Android 11; Moto E7 Power) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
      );
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        const type = req.resourceType();
        if (type === 'image' || type === 'font' || type === 'media') {
          req.abort().catch(() => {});
        } else {
          req.continue().catch(() => {});
        }
      });

      const response = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 45000,
      });

      // Wait briefly for Next.js / dynamic cards if needed
      await sleep(800);

      const status = response ? response.status() : 0;
      const html = await page.content();
      const evaluated = await extractFromPage(page);

      const blockReason = detectBlockOrCaptcha({
        status,
        title: evaluated.title,
        html,
      });
      if (blockReason) {
        throw new OlxBlockedError(blockReason, { status, url });
      }

      if (status >= 400) {
        throw new Error(`HTTP ${status} ao acessar ${url}`);
      }

      // Strategy 1: __NEXT_DATA__
      if (evaluated.nextData) {
        const nextParsed = findNextDataAdsAndPagination(evaluated.nextData);
        if (nextParsed.foundContainer) {
          return {
            ads: nextParsed.ads,
            hasNextPage: nextParsed.hasNextPage,
            isEmpty: nextParsed.ads.length === 0,
          };
        }
      }

      // Strategy 2: DOM cards fallback
      if (evaluated.domCards.length > 0) {
        const ads = evaluated.domCards
          .map((card) => {
            const id = extractIdFromUrl(card.url);
            if (!id) return null;
            const loc = parseLocationText(card.location, card.url);
            return {
              id,
              titulo: card.titulo,
              preco: parsePriceBRL(card.precoText),
              url: card.url,
              estado: loc.estado,
              cidade: loc.cidade,
              garantia_olx: Boolean(card.garantia),
              envio_olx: Boolean(card.envio),
            };
          })
          .filter(Boolean);

        return {
          ads,
          hasNextPage: evaluated.hasNextDom || ads.length >= 40,
          isEmpty: ads.length === 0,
        };
      }

      // Check empty search state explicitly before assuming layout change
      if (isEmptySearchPage({ title: evaluated.title, text: evaluated.bodyText })) {
        return {
          ads: [],
          hasNextPage: false,
          isEmpty: true,
        };
      }

      throw new OlxLayoutError('Layout HTML da OLX não reconhecido: nenhum card ou __NEXT_DATA__ encontrado', {
        url,
        title: evaluated.title,
      });
    } finally {
      if (page) {
        await page.close().catch(() => {});
      }
    }
  }

  async function searchAds(filtro, { maxPages = 100 } = {}) {
    const browserInstance = await getBrowser();
    const targets = buildSearchTargets(filtro);
    const collectedById = new Map();

    for (let tIdx = 0; tIdx < targets.length; tIdx += 1) {
      const target = targets[tIdx];
      let pageNum = 1;
      let previousIdsSignature = '';

      while (pageNum <= maxPages) {
        const searchUrl = buildSearchUrl(target.basePath, filtro, pageNum);
        logger.debug('scraper', `Buscando página ${pageNum} (${target.scopeLabel})`, { searchUrl });

        const pageResult = await scrapePage(browserInstance, searchUrl);
        if (pageResult.isEmpty || pageResult.ads.length === 0) {
          break;
        }

        const currentIdsSignature = pageResult.ads.map((a) => a.id).join(',');
        if (currentIdsSignature === previousIdsSignature) {
          // OLX repeated same page; stop pagination
          break;
        }
        previousIdsSignature = currentIdsSignature;

        for (const ad of pageResult.ads) {
          if (!collectedById.has(ad.id)) {
            collectedById.set(ad.id, ad);
          }
        }

        if (!pageResult.hasNextPage) {
          break;
        }

        pageNum += 1;
        const waitMs = randomDelayMs(config.scrapeDelayMinMs, config.scrapeDelayMaxMs);
        await sleep(waitMs);
      }

      if (tIdx < targets.length - 1) {
        const waitMs = randomDelayMs(config.scrapeDelayMinMs, config.scrapeDelayMaxMs);
        await sleep(waitMs);
      }
    }

    return Array.from(collectedById.values());
  }

  async function close() {
    if (browser) {
      try {
        await browser.close();
      } catch {
        // ignore
      }
      browser = null;
    }
  }

  function isBrowserRunning() {
    return Boolean(browser && browser.connected);
  }

  return {
    searchAds,
    close,
    isBrowserRunning,
  };
}

module.exports = {
  OlxBlockedError,
  OlxLayoutError,
  detectChromiumPath,
  parsePriceBRL,
  extractIdFromUrl,
  extractUfFromUrl,
  parseLocationText,
  buildSearchTargets,
  buildSearchUrl,
  detectBlockOrCaptcha,
  isEmptySearchPage,
  normalizeNextDataAd,
  findNextDataAdsAndPagination,
  parseOlxHtml,
  createOlxScraper,
};
