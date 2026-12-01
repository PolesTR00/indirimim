// Açık bot kimliği, robots.txt'e uyum, mağaza başına 3 sn bekleme.
// Bot korumasını aşmaya yönelik kod yoktur: engel algılanınca durulur.
export class BlockedError extends Error {}

const UA = 'IndirimimBot/0.1 (kisisel kullanim; dusuk hizli tarama)';
const GAP_MS = 3000;
const lastHit = new Map<string, number>();
const robots = new Map<string, string[]>();

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function parseRobots(txt: string): string[] {
  const rules: string[] = [];
  let applies = false;
  for (const raw of txt.split('\n')) {
    const line = raw.split('#')[0].trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (key === 'user-agent') applies = val === '*' || /indirimim/i.test(val);
    else if (key === 'disallow' && applies && val) rules.push(val);
  }
  return rules;
}

async function isDisallowed(url: string): Promise<boolean> {
  const u = new URL(url);
  if (!robots.has(u.origin)) {
    let rules: string[] = [];
    try {
      const r = await fetch(`${u.origin}/robots.txt`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) });
      if (r.ok) rules = parseRobots(await r.text());
    } catch { /* robots okunamazsa varsayılan: izin var */ }
    robots.set(u.origin, rules);
  }
  return robots.get(u.origin)!.some((p) => u.pathname.startsWith(p));
}

export async function politeCheck(url: string): Promise<void> {
  if (await isDisallowed(url)) throw new BlockedError(`robots.txt bu adresi kapsıyor: ${url}`);
  const host = new URL(url).host;
  const wait = GAP_MS - (Date.now() - (lastHit.get(host) ?? 0));
  if (wait > 0) await sleep(wait);
  lastHit.set(host, Date.now());
}

export async function getHtml(url: string): Promise<string> {
  await politeCheck(url);

  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'tr-TR,tr;q=0.9', Accept: 'text/html' },
    signal: AbortSignal.timeout(25_000),
  });
  if ([401, 403, 429, 503].includes(res.status) || res.headers.get('cf-mitigated')) {
    throw new BlockedError(`HTTP ${res.status} — site isteği engelliyor`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);

  const text = await res.text();
  if (/just a moment\.\.\.|challenge-platform|cf-chl-|captcha-delivery\.com|px-captcha/i.test(text)) {
    throw new BlockedError('bot koruması sayfası algılandı');
  }
  return text;
}
