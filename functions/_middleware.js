const HOME_LANGUAGE_PATHS = {
  vi: '/vi/',
  th: '/th/',
  id: '/id/'
};

const MAX_PATH_LENGTH = 500;
const MAX_UA_LENGTH = 300;
// 常见搜索引擎爬虫 UA 关键字，命中则标记 is_crawler=1（用于观察哪些平台在抓取站点）。
// 现阶段访问量低，爬虫照常记录；后期流量上来后可改为跳过。
const CRAWLER_PATTERNS = [
  'googlebot', 'bingbot', 'baiduspider', 'yandex', 'duckduckbot',
  'slurp', 'facebookexternalhit', 'twitterbot', 'bytespider', 'ahrefsbot',
  'semrushbot', 'mj12bot', 'dotbot', 'petalbot', 'sogou', '360spider',
  'crawler', 'spider', 'bot/'
];

// 行为特征阈值：伪装正常 UA 的爬虫无法靠 UA 关键字识别，需结合访问频率判定。
// 真人正常浏览不会达到此频率（同 IP 5 分钟内 ≥20 次，或 1 秒内 ≥10 个不同页面）。
const RATE_WINDOW_MINUTES = 5;
const RATE_LIMIT_HITS = 20;
const BURST_WINDOW_SECONDS = 1;
const BURST_LIMIT_URLS = 10;

// 判定某 IP 是否达到爬虫行为阈值（用于无法从 UA 识别的伪装爬虫）
async function isBehavioralCrawler(env, ip) {
  try {
    // 5 分钟窗口内总请求量
    const rate = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM visits WHERE ip = ? AND created_at >= datetime('now', ?)"
    ).bind(ip, `-${RATE_WINDOW_MINUTES} minutes`).first();
    if (rate && Number(rate.c) >= RATE_LIMIT_HITS) return true;

    // 1 秒窗口内不同路径数（秒级连扫特征）
    const burst = await env.DB.prepare(
      "SELECT COUNT(DISTINCT path) AS c FROM visits WHERE ip = ? AND created_at >= datetime('now', ?)"
    ).bind(ip, `-${BURST_WINDOW_SECONDS} seconds`).first();
    if (burst && Number(burst.c) >= BURST_LIMIT_URLS) return true;

    return false;
  } catch (error) {
    console.error('[middleware] behavior crawler check failed:', error);
    return false;
  }
}

// 需要记录的页面类型（首页、产品详情页、文章页），避免记录静态资源与内部 API 请求
function shouldTrack(pathname) {
  const p = pathname.toLowerCase();
  if (p === '/' || p === '/index.html') return true;
  if (p.startsWith('/products/')) return true;
  if (p.startsWith('/articles/')) return true;
  // 多语言首页 /vi/ /th/ /id/ 及多语言产品详情页
  if (/^\/(vi|th|id)(\/index\.html|\/)?$/i.test(p)) return true;
  if (/^\/(vi|th|id)\/products\//i.test(p)) return true;
  if (/^\/(vi|th|id)\/articles\//i.test(p)) return true;
  return false;
}

function detectCrawler(userAgent) {
  const ua = String(userAgent || '').toLowerCase();
  return CRAWLER_PATTERNS.some((pattern) => ua.includes(pattern)) ? 1 : 0;
}

async function recordVisit(env, request) {
  try {
    const url = new URL(request.url);
    const ip = (request.headers.get('CF-Connecting-IP') || '').trim();
    if (!ip) return;

    const userAgent = (request.headers.get('User-Agent') || '').slice(0, MAX_UA_LENGTH);
    const country = (request.headers.get('CF-IPCountry') || '').trim().slice(0, 8);
    const path = url.pathname.slice(0, MAX_PATH_LENGTH);
    const now = new Date().toISOString();

    // 优先用 UA 关键字判定；无法识别时再结合行为频率判定（拦截伪装 UA 的爬虫）
    let isCrawler = detectCrawler(userAgent);
    if (!isCrawler) {
      isCrawler = (await isBehavioralCrawler(env, ip)) ? 1 : 0;
    }

    return env.DB.prepare(
      'INSERT INTO visits (id, ip, path, country, user_agent, is_crawler, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(`v_${crypto.randomUUID()}`, ip, path, country || null, userAgent || null, isCrawler, now).run();
  } catch (error) {
    console.error('[middleware] record visit failed:', error);
    return Promise.resolve();
  }
}

export async function onRequest(context) {
  const { request, env, waitUntil } = context;
  const url = new URL(request.url);

  if (['GET', 'HEAD'].includes(request.method)) {
    if (shouldTrack(url.pathname) && env.DB) {
      waitUntil(recordVisit(env, request));
    }
  }

  if (!['GET', 'HEAD'].includes(request.method)) return context.next();

  const isHomeRequest = url.pathname === '/' || url.pathname === '/index.html';
  const targetPath = HOME_LANGUAGE_PATHS[url.searchParams.get('lang')];
  if (!isHomeRequest || !targetPath) return context.next();

  url.pathname = targetPath;
  url.searchParams.delete('lang');
  return Response.redirect(url.toString(), 301);
}
