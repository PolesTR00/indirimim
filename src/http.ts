// Açık bot kimliği, robots.txt'e uyum, mağaza başına 3 sn bekleme.
// Bot korumasını aşmaya yönelik kod yoktur: engel algılanınca durulur.
export class BlockedError extends Error {}

export const UA = 'IndirimimBot/0.1 (kisisel kullanim; dusuk hizli tarama)';
const GAP_MS = 3000;
const lastHit = new Map<string, number>();
type Robots = { disallow: string[]; allow: string[]; delayMs: number };
const robots = new Map<string, Robots>();

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function parseRobots(txt: string): Robots {
  const out: Robots = { disallow: [], allow: [], delayMs: 0 };
  let applies = false;
  for (const raw of txt.split('\n')) {
    const line = raw.split('#')[0].trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (key === 'user-agent') applies = val === '*' || /indirimim/i.test(val);
    else if (!applies || !val) continue;
    else if (key === 'disallow') out.disallow.push(val);
    else if (key === 'allow') out.allow.push(val);
    // Site istekler arasında bekleme süresi isterse (Crawl-delay) ona uyulur
    else if (key === 'crawl-delay' && Number(val) > 0) out.delayMs = Math.min(Number(val), 60) * 1000;
  }
  return out;
}

async function robotsFor(origin: string): Promise<Robots> {
  if (!robots.has(origin)) {
    let rules: Robots = { disallow: [], allow: [], delayMs: 0 };
    try {
      const r = await fetch(`${origin}/robots.txt`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) });
      if (r.ok) rules = parseRobots(await r.text());
    } catch { /* robots okunamazsa varsayılan: izin var */ }
    robots.set(origin, rules);
  }
  return robots.get(origin)!;
}

async function isDisallowed(url: string): Promise<boolean> {
  const u = new URL(url);
  const r = await robotsFor(u.origin);
  // En uzun eşleşen kural kazanır (Allow, aynı uzunluktaki Disallow'u ezer)
  const best = (list: string[]) => Math.max(-1, ...list.filter((p) => u.pathname.startsWith(p)).map((p) => p.length));
  const d = best(r.disallow);
  return d >= 0 && d > best(r.allow);
}

export async function politeCheck(url: string, minGapMs = 0): Promise<void> {
  if (await isDisallowed(url)) throw new BlockedError(`robots.txt bu adresi kapsıyor: ${url}`);
  const u = new URL(url);
  const host = u.host;
  const gap = Math.max(GAP_MS, minGapMs, (await robotsFor(u.origin)).delayMs + 500);
  const wait = gap - (Date.now() - (lastHit.get(host) ?? 0));
  if (wait > 0) await sleep(wait);
  lastHit.set(host, Date.now());
}

// minGapMs: aynı siteye istekler arasında en az bu kadar beklenir (robots.txt'in istediğinden uzunsa)
export async function getHtml(url: string, minGapMs = 0): Promise<string> {
  await politeCheck(url, minGapMs);

  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'tr-TR,tr;q=0.9', Accept: 'text/html' },
    signal: AbortSignal.timeout(25_000),
  });
  if ([401, 403, 429, 503].includes(res.status) || res.headers.get('cf-mitigated')) {
    throw new BlockedError(`HTTP ${res.status} — site isteği engelliyor`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);

  const text = await res.text();
  // Yalnızca gerçek doğrulama sayfası engel sayılır. Normal sayfalarda da bulunan Cloudflare
  // arka plan betiği (/cdn-cgi/challenge-platform/scripts/...) engel değildir.
  if (/<title>\s*just a moment|cf-chl-|_cf_chl_opt|captcha-delivery\.com|px-captcha/i.test(text)) {
    throw new BlockedError('bot koruması sayfası algılandı');
  }
  return text;
}
