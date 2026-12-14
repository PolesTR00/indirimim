import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import * as cheerio from 'cheerio';
import { getHtml, BlockedError } from './http.ts';
import { fetchOfficial, priceNum, type Official } from './subs-official.ts';

// Abonelik Pazarı botu: dizi/film/spor/müzik üyelikleri için Türk pazar yerlerindeki ilanlar + resmi fiyatlar.
// Kaynak seçimi (Aralık 2026 incelemesi): yalnızca robots.txt'i açık, bot isteğini engellemeyen ve kullanım
// koşullarında otomatik okumayı yasaklamayan siteler okunur: GameSatış ve Hesap.com.tr.
// İtemSatış (koşullar "api, script veya başka yazılımlarla veri çekmeyi" yasaklıyor), Kopazar (koşullar fiyat listesi
// çıkarmayı yasaklıyor), ByNoGame / Oyunfor / GamsGo (bot isteğini reddediyor) okunmaz; sayfada yalnızca bağlantıları verilir.

const OUT_FILE = process.env.SUBS_FILE ?? 'docs/data/subs.json';
const MARKET_EVERY_MS = 2 * 3_600_000; // pazar yerleri 2 saatte bir
// Aynı siteye istekler arasındaki en kısa süre. Hesap.com.tr'nin güvenlik duvarı sık isteği reddediyor, orada daha yavaş gidilir.
const GAP_MS: Record<string, number> = { 'GameSatış': 4_000, 'Hesap.com.tr': 12_000 };
const MAX_PAGES = 3;                   // kategori başına en fazla 3 sayfa

export type Kind = 'code' | 'own' | 'family' | 'profile' | 'shared' | 'account';
export interface Offer {
  id: string; svc: string; market: string; title: string; price: number; url: string;
  seller?: string; kind: Kind; months: number | null; mguess?: boolean; face?: string | null;
  rating?: string | null; stock?: number | null; note?: string;
  src?: string; seen?: string; // okunduğu kaynak sayfa ve zaman
}
interface Market { name: string; home: string; status: 'ok' | 'blocked' | 'terms'; note: string; links?: Record<string, string> }
interface Data {
  updated_at: string; mk_at: string | null; official: Record<string, Official>;
  offers: Offer[]; markets: Market[]; log?: string[];
}

const GS = 'https://www.gamesatis.com';
const HC = 'https://hesap.com.tr';

// Kaynak sayfalar. kind: sayfadaki her ürünün türü belliyse (resmi e-pin satışı) burada verilir; yoksa başlıktan çıkarılır.
// svc: 'auto' ise servis ilan başlığından bulunur (karışık "diğer hesaplar" sayfası).
interface Page { market: 'GameSatış' | 'Hesap.com.tr'; url: string; svc: string; kind?: Kind; paged?: boolean; note?: string }
const PAGES: Page[] = [
  { market: 'Hesap.com.tr', url: `${HC}/ilanlar/netflix-hesap-satin-al`, svc: 'netflix', paged: true },
  { market: 'Hesap.com.tr', url: `${HC}/urunler/netflix-hediye-karti-satin-al`, svc: 'netflix', kind: 'code' },
  { market: 'Hesap.com.tr', url: `${HC}/ilanlar/disney-plus-hesap-satin-al`, svc: 'disney', paged: true },
  { market: 'Hesap.com.tr', url: `${HC}/ilanlar/hbo-max-hesap-satin-al`, svc: 'hbomax', paged: true },
  { market: 'Hesap.com.tr', url: `${HC}/ilanlar/amazon-prime-hesap-satin-al`, svc: 'prime', paged: true },
  { market: 'Hesap.com.tr', url: `${HC}/urunler/tod-tv-paket-satin-al`, svc: 'tod', kind: 'code' },
  { market: 'Hesap.com.tr', url: `${HC}/urunler/s-sport-plus-satin-al`, svc: 'ssport', kind: 'code' },
  { market: 'Hesap.com.tr', url: `${HC}/ilanlar/spotify-premium-satin-al`, svc: 'spotify', paged: true },
  { market: 'Hesap.com.tr', url: `${HC}/ilanlar/youtube-premium-satin-al`, svc: 'youtube', paged: true },
  { market: 'Hesap.com.tr', url: `${HC}/urunler/apple-store-hediye-karti-satin-al`, svc: 'applemusic', kind: 'code', note: 'Apple hesabına TL bakiye yükler; Apple Music ödemesi bu bakiyeden alınır' },
  { market: 'GameSatış', url: `${GS}/netflix-hesap-satisi`, svc: 'netflix', paged: true },
  { market: 'GameSatış', url: `${GS}/netflix-hediye-karti`, svc: 'netflix', kind: 'code' },
  { market: 'GameSatış', url: `${GS}/tod-tv`, svc: 'tod', kind: 'code' },
  { market: 'GameSatış', url: `${GS}/s-sport-plus`, svc: 'ssport', kind: 'code' },
  { market: 'GameSatış', url: `${GS}/spotify-hesap-satisi`, svc: 'spotify', paged: true },
  { market: 'GameSatış', url: `${GS}/itunes-hediye-karti-tl`, svc: 'applemusic', kind: 'code', note: 'Apple hesabına TL bakiye yükler; Apple Music ödemesi bu bakiyeden alınır' },
  { market: 'GameSatış', url: `${GS}/diger-hesap-satislari`, svc: 'auto', paged: true },
];

// Botla okunmayan pazar yerleri: ziyaretçiye yalnızca ilgili sayfanın bağlantısı gösterilir
const OTHER_MARKETS: Market[] = [
  {
    name: 'İtemSatış', home: 'https://www.itemsatis.com/kategoriler/platformlar.html', status: 'terms',
    note: 'Kullanım koşulları otomatik veri çekmeyi yasaklıyor',
    links: {
      netflix: 'https://www.itemsatis.com/ilanlar/netflix-hesap-satis.html',
      disney: 'https://www.itemsatis.com/ilanlar/disney-plus-ortak-hesap.html',
      hbomax: 'https://www.itemsatis.com/ilanlar/hbo-max-hesap.html',
    },
  },
  {
    name: 'GamsGo', home: 'https://www.gamsgo.com/tr/', status: 'blocked', note: 'Bot erişimine kapalı; uluslararası paylaşımlı üyelik sitesi',
    links: {
      netflix: 'https://www.gamsgo.com/tr/marketplace/netflix-premium-1-month',
      disney: 'https://www.gamsgo.com/tr/marketplace/disney-premium-1-month',
      prime: 'https://www.gamsgo.com/tr/marketplace/prime-video-prime-1-month',
      tod: 'https://www.gamsgo.com/tr/marketplace/tod-tv-accounts-all-in-1-month',
      hbomax: 'https://www.gamsgo.com/tr/details/max',
      spotify: 'https://www.gamsgo.com/tr/details/spotify',
    },
  },
  { name: 'ByNoGame', home: 'https://www.bynogame.com/', status: 'blocked', note: 'Bot erişimine kapalı' },
  { name: 'Oyunfor', home: 'https://www.oyunfor.com/', status: 'blocked', note: 'Bot erişimine kapalı' },
  { name: 'Kopazar', home: 'https://www.kopazar.com/', status: 'terms', note: 'Kuralları fiyat listesi çıkarmayı yasaklıyor' },
];

const norm = (t: unknown) => String(t ?? '').replace(/[\s ]+/g, ' ').trim();
const low = (t: string) => t.toLocaleLowerCase('tr');

// İlan başlığından servis (karışık sayfa için)
const SVC_WORDS: [string, RegExp][] = [
  ['netflix', /netfl[iı]x/i], ['disney', /disney/i], ['hbomax', /\bhbo\b/i], ['prime', /prime video|amazon prime/i],
  ['tod', /\btod\b|bein/i], ['ssport', /s ?sport/i], ['spotify', /spot[iı]fy/i], ['applemusic', /apple music/i],
  ['youtube', /youtube premium|yt premium|youtube music/i],
];
export function svcOf(title: string): string | null {
  for (const [k, re] of SVC_WORDS) if (re.test(title)) return k;
  return null;
}

// Ne satıldığı: ilan başlığı ve satıcı etiketi
export function kindOf(text: string): Kind {
  const t = low(text);
  if (/hediye kart|gift ?card|e-?pin/.test(t)) return 'code';
  if (/kendi hesab|kendi mail|hesab[ıi]n[ıi]za|hesab[ıi]na|sizin hesab|aktivasyon|yükselt|upgrade/.test(t)) return 'own';
  if (/\baile\b|family|davet|invite|\bduo\b/.test(t)) return 'family';
  if (/ki[şs]iye [öo]zel|[öo]zel profil|ki[şs]isel profil|profil/.test(t)) return 'profile';
  if (/ortak|payla[şs]ım/.test(t)) return 'shared';
  if (/\bkodu?\b|\bcode\b|link/.test(t)) return 'own';
  return 'account';
}

// Süre (ay). Bulunamazsa null.
export function monthsOf(text: string): number | null {
  const t = low(text);
  if (/y[ıi]ll[ıi]k|\b1 y[ıi]l\b|12 ay/.test(t)) return 12;
  const m = t.match(/(\d{1,2})\s*(?:ay|aylık|aylik|month)/);
  if (m) { const n = Number(m[1]); return n >= 1 && n <= 24 ? n : null; }
  const d = t.match(/(\d{1,3})\s*g[üu]n/);
  if (d) { const n = Number(d[1]); return n >= 25 && n <= 35 ? 1 : n >= 85 && n <= 95 ? 3 : Math.round((n / 30) * 100) / 100; }
  if (/\baylık\b|\baylik\b|\bmonthly\b/.test(t)) return 1;
  return null;
}

// Bakiye kartlarının tutarı: "250 TL Netflix Hediye Kartı" → "250 TL"
export function faceOf(text: string): string | null {
  const m = text.match(/(\d[\d.]*)\s*(TL|₺|TRY)\b/i);
  return m ? `${m[1].replace(/\./g, '')} TL` : null;
}

function mkOffer(p: Page, svc: string, raw: { title: string; label?: string; price: number; url: string; seller?: string; rating?: string | null; stock?: number | null }, seen: string): Offer {
  const text = `${raw.title} ${raw.label ?? ''}`;
  const kind = p.kind ?? kindOf(text);
  let months = monthsOf(text), mguess = false;
  const face = kind === 'code' ? faceOf(raw.title) : null;
  // Hesap ilanlarının çoğu 30 günlüktür; süre yazmıyorsa 1 ay varsayılır ve kartta belirtilir
  if (months == null && !face && kind !== 'code') { months = 1; mguess = true; }
  const id = `${p.market === 'GameSatış' ? 'gs' : 'hc'}-${(raw.url.match(/(\d{3,})(?:[^\d]*)$/)?.[1]) ?? raw.url.replace(/^https?:\/\/[^/]+\//, '').replace(/[^a-z0-9]+/gi, '-').slice(-60)}`;
  return {
    id, svc, market: p.market, title: raw.title, price: raw.price, url: raw.url, seller: raw.seller || undefined,
    kind, months: face ? null : months, mguess: mguess || undefined, face, rating: raw.rating || null, stock: raw.stock ?? null,
    note: mguess ? 'Süre ilanda yazmıyor (çoğu 1 aylık)' : p.note,
    src: p.url, seen,
  };
}

// GameSatış kategori sayfası
export function parseGsPage(html: string): { title: string; label: string; price: number; url: string; seller: string; rating: string | null }[] {
  const $ = cheerio.load(html);
  const out: ReturnType<typeof parseGsPage> = [];
  $('a.search-results-item, a:has(> .gs-product-preview-card)').each((_, a) => {
    const c = $(a);
    const title = norm(c.find('.gs-product-preview-card-name').first().text());
    const price = priceNum(c.find('.gs-product-preview-card-price').first().text());
    const href = c.attr('href') ?? '';
    if (!title || !price || !href) return;
    const lab = c.find('.gs-product-preview-card-label').first();
    const r = c.find('.gs-product-preview-card-rating').first();
    const rc = (r.attr('title') ?? '').match(/(\d+)\s*değerlendirme/);
    out.push({
      title, price, url: href.startsWith('http') ? href : GS + href,
      label: norm(lab.attr('title') || lab.text()),
      seller: norm(c.find('.gs-product-preview-card-seller-name [title]').first().attr('title')),
      rating: rc && norm(r.text()) ? `${norm(r.text())} (${rc[1]})` : null,
    });
  });
  return out;
}

// Hesap.com.tr: /ilanlar/ (satıcı ilanları) ve /urunler/ (sitenin kendi e-pin ürünleri)
export function parseHcPage(html: string): { title: string; price: number; url: string; seller: string; rating: string | null; stock: number | null; region?: string }[] {
  const $ = cheerio.load(html);
  const out: ReturnType<typeof parseHcPage> = [];
  // JSON-LD: fiyatı kart metninde olmayan ilanlar için yedek
  const ld = new Map<string, number>();
  $('script[type="application/ld+json"]').each((_, s) => {
    try {
      for (const x of [].concat(JSON.parse($(s).text()))) {
        if ((x as any)['@type'] !== 'ItemList') continue;
        for (const el of (x as any).itemListElement ?? []) {
          const it = el.item ?? el;
          const p = Number(it?.offers?.price);
          if (it?.url && p > 0) ld.set(it.url, p);
        }
      }
    } catch { /* bozuk blok atlanır */ }
  });
  $('a.premium-card').each((_, a) => {
    const c = $(a);
    const url = c.attr('href') ?? '';
    const title = norm(c.find('.p-title').first().text());
    const price = priceNum(c.find('.p-price .hp-face-a').first().text()) ?? priceNum((norm(c.find('.p-price').first().text()).match(/[\d.]+,\d{2}/) ?? [''])[0]) ?? ld.get(url) ?? null;
    if (!url || !title || !price) return;
    const st = Number(c.find('.p-qty').attr('data-max-stock'));
    out.push({
      title, price, url: url.startsWith('http') ? url : HC + url,
      seller: norm(c.find('.p-seller-name').first().text()),
      rating: norm(c.find('.rating-pro__score').first().text()) || null,
      stock: Number.isFinite(st) && st > 0 ? st : null,
    });
  });
  $('div.prd .saas-list-item').each((_, e) => {
    const c = $(e);
    const t = c.find('a.sli-title').first();
    const url = t.attr('href') ?? '';
    const title = norm(t.text());
    const price = priceNum(c.find('.sli-new-price').first().text());
    if (!url || !title || !price) return;
    out.push({ title, price, url: url.startsWith('http') ? url : HC + url, seller: 'Hesap.com.tr', rating: null, stock: null, region: norm(c.closest('div.prd').attr('data-tab')) });
  });
  return out;
}

// Sonraki sayfa yalnızca site gerçekten bağlantı veriyorsa okunur (olmayan sayfaya istek atılmaz).
// Hesap.com.tr: a[rel=next]. GameSatış: sonsuz kaydırma, ?page=N; sayfa doluysa (24+ ilan) bir sonrakine bakılır.
function nextUrl(html: string, p: Page, n: number, rows: number): string | null {
  if (p.market === 'Hesap.com.tr') {
    const href = cheerio.load(html)('a[rel="next"], a[data-sayfa-sonraki]').first().attr('href');
    return href ? new URL(href, HC).href : null;
  }
  return rows >= 24 ? `${p.url}${p.url.includes('?') ? '&' : '?'}page=${n + 1}` : null;
}

async function scanMarkets(log: string[], seenAt: string): Promise<{ offers: Offer[]; okPages: Set<string> }> {
  const offers: Offer[] = [];
  const okPages = new Set<string>();
  // Her site kendi sırasıyla okunur; iki site aynı anda (istek aralığı site başına tutulur)
  const markets = [...new Set(PAGES.map((p) => p.market))];
  await Promise.all(markets.map(async (mk) => {
    for (const p of PAGES.filter((x) => x.market === mk)) {
      const seen = new Set<string>();
      let url: string | null = p.url;
      for (let n = 1; url && n <= (p.paged ? MAX_PAGES : 1); n++) {
        let html: string;
        try { html = await getHtml(url, GAP_MS[mk]); }
        catch (e) {
          log.push(`${mk} ${url.replace(/^https?:\/\/[^/]+/, '')}: ${(e as Error).message}`);
          // Site isteği reddettiyse (403/429, güvenlik duvarı) bu turda o siteye başka istek atılmaz
          if (e instanceof BlockedError) return;
          break;
        }
        okPages.add(p.url);
        const rows = mk === 'GameSatış' ? parseGsPage(html) : parseHcPage(html);
        url = nextUrl(html, p, n, rows.length);
        let fresh = 0;
        for (const r of rows) {
          if (seen.has(r.url)) continue;
          seen.add(r.url);
          fresh++;
          // Bölgeye kilitli kartlardan yalnızca Türkiye olanlar (Avrupa Netflix kartı Türkiye hesabında çalışmaz)
          if ('region' in r && r.region && !/^(TR|S\.?L[İI]G|)$/i.test(r.region)) continue;
          const svc = p.svc === 'auto' ? svcOf(r.title) : p.svc;
          if (!svc) continue;
          offers.push(mkOffer(p, svc, r, seenAt));
        }
        if (!fresh) break; // son sayfa geçildi
      }
    }
  }));
  return { offers, okPages };
}

// Aynı satıcının aynı başlık ve fiyatla açtığı kopya ilanlar tek karta indirilir
function dedupe(list: Offer[]): Offer[] {
  const by = new Map<string, Offer>();
  for (const o of list) {
    const k = `${o.svc}|${o.market}|${low(o.seller ?? '')}|${low(o.title)}|${o.price}`;
    if (!by.has(k)) by.set(k, o);
  }
  return [...by.values()];
}

export async function runSubsScan(now = new Date()): Promise<string> {
  let prev: Data | null = null;
  try { prev = JSON.parse(await readFile(OUT_FILE, 'utf8')); } catch { /* ilk çalıştırma */ }
  const log: string[] = [];
  const official = await fetchOfficial(prev?.official ?? {}, log, now);

  let offers = prev?.offers ?? [];
  let mkAt = prev?.mk_at ?? null;
  const due = !mkAt || now.getTime() - Date.parse(mkAt) >= MARKET_EVERY_MS || process.env.SUBS_FORCE === '1';
  if (due) {
    const { offers: got, okPages } = await scanMarkets(log, now.toISOString());
    // Okunamayan sayfanın eski ilanları korunur (bir gün kadar); okunan sayfalar tamamen yenilenir
    const keep = offers.filter((o) => o.src && !okPages.has(o.src) && PAGES.some((p) => p.url === o.src) && now.getTime() - Date.parse(o.seen ?? '') < 26 * 3_600_000);
    if (got.length) { offers = dedupe([...got, ...keep]); mkAt = now.toISOString(); }
    else log.push('pazar yerlerinden ilan okunamadı; eski ilanlar korundu');
  }

  const data: Data = {
    updated_at: now.toISOString(), mk_at: mkAt, official,
    offers: offers.sort((a, b) => a.svc.localeCompare(b.svc) || a.price - b.price),
    markets: [
      ...(['Hesap.com.tr', 'GameSatış'] as const).map((name): Market => {
        // Site bu turda bota izin vermediyse ve elde ilanı kalmadıysa ziyaretçiye bağlantıları gösterilir
        const has = offers.some((o) => o.market === name);
        return {
          name, home: name === 'GameSatış' ? `${GS}/` : `${HC}/`, status: has ? 'ok' : 'blocked',
          note: has ? 'Satıcı ilanları ve e-pin ürünleri' : 'Şu an bot erişimine izin vermiyor (güvenlik duvarı)',
          links: Object.fromEntries(PAGES.filter((p) => p.market === name && p.svc !== 'auto').reverse().map((p) => [p.svc, p.url])), // servis başına ilk sayfa
        };
      }),
      ...OTHER_MARKETS,
    ],
    log: log.slice(0, 30),
  };
  await mkdir(dirname(OUT_FILE), { recursive: true });
  await writeFile(OUT_FILE, JSON.stringify(data, null, 1) + '\n');
  const per = Object.entries(offers.reduce<Record<string, number>>((a, o) => ((a[o.svc] = (a[o.svc] ?? 0) + 1), a), {})).map(([k, v]) => `${k} ${v}`).join(', ');
  return `abonelik pazarı: ${offers.length} ilan (${per})${due ? '' : ' — pazar yerleri bu turda okunmadı'} | resmi fiyat: ${Object.values(official).filter((o) => o.plans.length).length} servis${log.length ? ' | notlar: ' + log.join(' ; ') : ''}`;
}
