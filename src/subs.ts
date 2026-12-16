import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import * as cheerio from 'cheerio';
import { getHtml, BlockedError } from './http.ts';
import { fetchOfficial, priceNum, type Official } from './subs-official.ts';

// Abonelik Pazarı botu: dizi/film/spor/müzik üyelikleri için Türk pazar yerlerindeki ilanlar + resmi fiyatlar.
// Kaynak seçimi (Aralık 2026 incelemesi): yalnızca robots.txt'i açık, bot isteğini engellemeyen ve kullanım
// koşullarında otomatik okumayı yasaklamayan siteler okunur: GameSatış, Hesap.com.tr, Klasgame, Turkcell Pasaj, epinline, dundle.
// HBO Max / Disney+ / Prime Video / YouTube Premium hesap ilanı yalnızca Hesap.com.tr'de var ve site güvenlik duvarı botu
// çoğunlukla reddediyor; bu yüzden YouTube Premium için Google Play TL kodları (Android'de YouTube uygulamasından ödeme),
// Disney+ için Klasgame'in kartları, HBO Max ve Prime Video için Turkcell One paketleri gösterilir.
// İtemSatış (koşullar "api, script veya başka yazılımlarla veri çekmeyi" yasaklıyor), Kopazar (koşullar fiyat listesi
// çıkarmayı yasaklıyor), Pazarama ve n11 (koşullar robotu yasaklıyor), ByNoGame / Oyunfor / GamsGo / Hepsiburada / Trendyol
// (bot isteğini reddediyor) okunmaz; sayfada yalnızca bağlantıları verilir.

const OUT_FILE = process.env.SUBS_FILE ?? 'docs/data/subs.json';
const MARKET_EVERY_MS = 25 * 60_000;    // pazar yerleri her turda (iş yarım saatte bir tetiklenir)
const MAX_PAGES = 3;                   // kategori başına en fazla 3 sayfa
const KEEP_MS = 30 * 3_600_000;        // okunamayan sayfanın ilanları en fazla 30 saat gösterilir

export type Kind = 'code' | 'own' | 'family' | 'profile' | 'shared' | 'account';
export interface Offer {
  id: string; svc: string; market: string; title: string; price: number; url: string;
  seller?: string; kind: Kind; months: number | null; mguess?: boolean; face?: string | null;
  rating?: string | null; stock?: number | null; note?: string;
  src?: string; seen?: string; // okunduğu kaynak sayfa ve zaman
  first?: string;               // ilanın ilk görüldüğü zaman (sayfada "Yeni" etiketi için)
}
interface Market { name: string; home: string; status: 'ok' | 'blocked' | 'terms'; note: string; links?: Record<string, string>; read_at?: string | null }
// Operatör paketi (Turkcell One): birden çok servis tek aylık fiyata, faturalı hatta 12 ay taahhütle
export interface Bundle { name: string; price: number; platforms: string; svcs: string[]; url: string; seen: string }
interface Data {
  updated_at: string; mk_at: string | null; official: Record<string, Official>;
  offers: Offer[]; bundles?: Bundle[]; markets: Market[]; log?: string[];
  pages_at?: Record<string, string>; // her kaynak sayfanın en son okunduğu zaman
}

const GS = 'https://www.gamesatis.com';
const HC = 'https://hesap.com.tr';
const KG = 'https://www.klasgame.com';
const TC = 'https://www.turkcell.com.tr';

// Okunan pazar yerleri. gap: aynı siteye iki istek arasındaki en kısa süre (Hesap.com.tr'nin güvenlik duvarı sık isteği reddediyor).
type MarketName = 'GameSatış' | 'Hesap.com.tr' | 'Klasgame' | 'Turkcell Pasaj' | 'epinline' | 'dundle';
const MK: Record<MarketName, { home: string; id: string; gap: number; note: string }> = {
  'Hesap.com.tr': { home: `${HC}/`, id: 'hc', gap: 12_000, note: 'Satıcı ilanları ve e-pin ürünleri' },
  'GameSatış': { home: `${GS}/`, id: 'gs', gap: 4_000, note: 'Satıcı ilanları ve e-pin ürünleri' },
  'Klasgame': { home: `${KG}/`, id: 'kg', gap: 5_000, note: 'Disney+ ve Google Play TL kartları (mağazanın kendi satışı)' },
  'Turkcell Pasaj': { home: `${TC}/pasaj`, id: 'tp', gap: 5_000, note: 'Google Play TL kodları (Turkcell satıyor)' },
  'epinline': { home: 'https://www.epinline.com/', id: 'ep', gap: 5_000, note: 'Google Play TL kodları' },
  'dundle': { home: 'https://dundle.com/tr/', id: 'dn', gap: 5_000, note: 'Google Play TL kodları' },
};
const GPLAY = 'Google Play bakiyesi: Android\'de YouTube uygulamasından Premium alırken bu bakiyeyle ödenebilir';
const KG_DISNEY = 'Klasgame: Android uygulamasında kullanılan, yalnızca Türkiye hesabında geçerli bakiye kartı; teslimat onaydan sonra';

// Kaynak sayfalar. kind: sayfadaki her ürünün türü belliyse (resmi e-pin satışı) burada verilir; yoksa başlıktan çıkarılır.
// svc: 'auto' ise servis ilan başlığından bulunur (karışık "diğer hesaplar" sayfası).
// maxFace: bakiye kartlarından en fazla bu tutara kadar olanlar alınır (1000 TL'lik kart üyelik karşılaştırmasında anlamsız)
interface Page { market: MarketName; url: string; svc: string; kind?: Kind; paged?: boolean; note?: string; maxFace?: number }
const PAGES: Page[] = [
  // Başka yerde ilanı olmayan servisler önce: güvenlik duvarı ilk istekten sonra kesebiliyor
  { market: 'Hesap.com.tr', url: `${HC}/ilanlar/hbo-max-hesap-satin-al`, svc: 'hbomax', paged: true },
  { market: 'Hesap.com.tr', url: `${HC}/ilanlar/disney-plus-hesap-satin-al`, svc: 'disney', paged: true },
  { market: 'Hesap.com.tr', url: `${HC}/ilanlar/amazon-prime-hesap-satin-al`, svc: 'prime', paged: true },
  { market: 'Hesap.com.tr', url: `${HC}/ilanlar/youtube-premium-satin-al`, svc: 'youtube', paged: true },
  { market: 'Hesap.com.tr', url: `${HC}/ilanlar/netflix-hesap-satin-al`, svc: 'netflix', paged: true },
  { market: 'Hesap.com.tr', url: `${HC}/urunler/netflix-hediye-karti-satin-al`, svc: 'netflix', kind: 'code' },
  { market: 'Hesap.com.tr', url: `${HC}/urunler/tod-tv-paket-satin-al`, svc: 'tod', kind: 'code' },
  { market: 'Hesap.com.tr', url: `${HC}/urunler/s-sport-plus-satin-al`, svc: 'ssport', kind: 'code' },
  { market: 'Hesap.com.tr', url: `${HC}/ilanlar/spotify-premium-satin-al`, svc: 'spotify', paged: true },
  { market: 'Hesap.com.tr', url: `${HC}/urunler/apple-store-hediye-karti-satin-al`, svc: 'applemusic', kind: 'code', note: 'Apple hesabına TL bakiye yükler; Apple Music ödemesi bu bakiyeden alınır' },
  { market: 'GameSatış', url: `${GS}/netflix-hesap-satisi`, svc: 'netflix', paged: true },
  { market: 'GameSatış', url: `${GS}/netflix-hediye-karti`, svc: 'netflix', kind: 'code' },
  { market: 'GameSatış', url: `${GS}/tod-tv`, svc: 'tod', kind: 'code' },
  { market: 'GameSatış', url: `${GS}/s-sport-plus`, svc: 'ssport', kind: 'code' },
  { market: 'GameSatış', url: `${GS}/spotify-hesap-satisi`, svc: 'spotify', paged: true },
  { market: 'GameSatış', url: `${GS}/itunes-hediye-karti-tl`, svc: 'applemusic', kind: 'code', note: 'Apple hesabına TL bakiye yükler; Apple Music ödemesi bu bakiyeden alınır' },
  { market: 'GameSatış', url: `${GS}/diger-hesap-satislari`, svc: 'auto', paged: true },
  { market: 'GameSatış', url: `${GS}/google-play-hediye-karti-tl`, svc: 'youtube', kind: 'code', note: GPLAY, maxFace: 250 },
  { market: 'Klasgame', url: `${KG}/hediye-kartlari-gift-cards/disney-plus-gift-cards`, svc: 'disney', kind: 'code', note: KG_DISNEY, maxFace: 500 },
  { market: 'Klasgame', url: `${KG}/google-play-apple-store-oyun/bakiye`, svc: 'youtube', kind: 'code', note: GPLAY, maxFace: 250 },
  { market: 'Turkcell Pasaj', url: `${TC}/pasaj/c/oyun-pinleri-uyelikler-823`, svc: 'youtube', kind: 'code', note: GPLAY, maxFace: 250 },
  { market: 'epinline', url: 'https://www.epinline.com/google-play-tl-c-53', svc: 'youtube', kind: 'code', note: GPLAY, maxFace: 250 },
  { market: 'dundle', url: 'https://dundle.com/tr/google-play/', svc: 'youtube', kind: 'code', note: GPLAY, maxFace: 250 },
];
const TC_ONE = `${TC}/turkcellone`;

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
  {
    name: 'Hepsiburada', home: 'https://www.hepsiburada.com/', status: 'blocked', note: 'Bot erişimine kapalı; satıcıların 1 aylık üyelik ilanları var',
    links: {
      hbomax: 'https://www.hepsiburada.com/ara?q=hbo+max+1+ayl%C4%B1k',
      disney: 'https://www.hepsiburada.com/ara?q=disney+plus+1+ayl%C4%B1k',
      prime: 'https://www.hepsiburada.com/ara?q=prime+video+1+ayl%C4%B1k',
      youtube: 'https://www.hepsiburada.com/ara?q=youtube+premium+1+ayl%C4%B1k',
    },
  },
  {
    name: 'Trendyol', home: 'https://www.trendyol.com/', status: 'blocked', note: 'Bot erişimine kapalı; satıcıların üyelik ilanları var',
    links: {
      hbomax: 'https://www.trendyol.com/sr?q=hbo%20max%20%C3%BCyelik',
      disney: 'https://www.trendyol.com/sr?q=disney%20plus%20%C3%BCyelik',
      prime: 'https://www.trendyol.com/sr?q=prime%20video%20%C3%BCyelik',
      youtube: 'https://www.trendyol.com/sr?q=youtube%20premium%20%C3%BCyelik',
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

// Ayrıştırıcıların ortak satır tipi
interface Row { title: string; price: number; url: string; label?: string; seller?: string; rating?: string | null; stock?: number | null; region?: string }

function urlHash(u: string): string {
  let h = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < u.length; i++) { h ^= u.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}
const offerKey = (o: Offer) => `${o.svc}|${o.url}`;

function mkOffer(p: Page, svc: string, raw: Row, seen: string): Offer {
  const text = `${raw.title} ${raw.label ?? ''}`;
  const kind = p.kind ?? kindOf(text);
  let months = monthsOf(text), mguess = false;
  const face = kind === 'code' ? faceOf(raw.title) : null;
  // Hesap ilanlarının çoğu 30 günlüktür; süre yazmıyorsa 1 ay varsayılır ve kartta belirtilir
  if (months == null && !face && kind !== 'code') { months = 1; mguess = true; }
  // Kimlik ilan adresinden türetilir (adresin sonundaki 100/250 gibi tutarlar farklı ilanlarda çakışıyordu)
  const id = `${MK[p.market].id}-${svc}-${urlHash(raw.url)}`;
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

// JSON-LD blokları (bozuk olan atlanır)
function ldBlocks($: cheerio.CheerioAPI): any[] {
  const out: any[] = [];
  $('script[type="application/ld+json"]').each((_, s) => {
    try { out.push(...[].concat(JSON.parse($(s).text()))); } catch { /* atla */ }
  });
  return out;
}
const okStock = (a: unknown) => !a || /InStock/i.test(String(a));

// Klasgame (Next.js): ürün listesi sayfanın içindeki RSC verisinde (self.__next_f.push) JSON dizisi olarak gelir
function balancedJson(s: string, start: number): any {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') { if (--depth === 0) return JSON.parse(s.slice(start, i + 1)); }
  }
  return null;
}
export function parseKgPage(html: string): Row[] {
  let flight = '';
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    try { flight += JSON.parse(m[1]); } catch { /* atla */ }
  }
  const at = flight.indexOf('"products":[');
  let list: any[] = [];
  try { list = at >= 0 ? balancedJson(flight, at + 11) ?? [] : []; } catch { list = []; }
  return list
    // "TR'de GEÇMEZ" yazan dolar/euro kartları ve stokta olmayanlar alınmaz
    .filter((p) => p?.name && p.slug && Number(p.price) > 0 && p.stock_state !== 'out' && !/GEÇMEZ/i.test(String(p.short_description ?? '')) && /\bTL\b/i.test(p.name))
    .map((p) => ({ title: norm(p.name), price: Number(p.price), url: new URL(String(p.slug), KG + '/').href, seller: 'Klasgame', region: norm(p.region) }));
}

// Turkcell Pasaj kategori sayfası: JSON-LD ItemList (yalnızca Google Play kodları alınır)
export function parsePasajPage(html: string): Row[] {
  const out: Row[] = [];
  for (const b of ldBlocks(cheerio.load(html))) {
    if (b?.['@type'] !== 'ItemList') continue;
    for (const el of b.itemListElement ?? []) {
      const it = el.item ?? el;
      const price = Number(it?.offers?.price);
      const url = String(it?.['@id'] ?? it?.url ?? '').replace(/#.*$/, '');
      if (!/google play/i.test(it?.name ?? '') || !(price > 0) || !url || !okStock(it?.offers?.availability)) continue;
      out.push({ title: norm(it.name), price, url, seller: 'Turkcell' });
    }
  }
  return out;
}

// epinline (Hyper e-ticaret altyapısı): .product-item kartları; fiyat sepete ekle düğmesindeki JSON'da
export function parseEpinlinePage(html: string): Row[] {
  const $ = cheerio.load(html);
  const out: Row[] = [];
  $('.product-item').each((_, e) => {
    const c = $(e);
    const n = c.find('.product-name').first();
    const title = norm(n.attr('title') || n.text());
    let sale: any = null;
    try { sale = JSON.parse(decodeURIComponent(c.find('.add-basket-button').attr('data-sale') ?? '')); } catch { /* yok */ }
    const price = Number(sale?.SalePrice) || priceNum(c.find('.sales-price').first().text().replace(/,(?=\d{3}\b)/g, ''));
    const href = c.find('.product-detail a[href]').first().attr('href') ?? c.find('a[href]').first().attr('href');
    if (!title || !price || !href || (sale && Number(sale.IsSaleActive) === 0)) return;
    out.push({ title, price, url: new URL(href, 'https://www.epinline.com/').href, seller: sale?.StoreName || 'epinline' });
  });
  return out;
}

// dundle: JSON-LD Product.offers; yalnızca TL kodlar (sku "...-try"). Kodların ayrı sayfası yok, bağlantıya sku eklenir.
export function parseDundlePage(html: string): Row[] {
  const $ = cheerio.load(html);
  const out: Row[] = [];
  for (const b of ldBlocks($)) {
    if (b?.['@type'] !== 'Product' || !Array.isArray(b.offers)) continue;
    for (const o of b.offers) {
      const sku = String(o?.sku ?? '');
      const ps = o?.priceSpecification ?? o;
      const price = Number(ps?.price);
      const face = sku.match(/-(\d+)-try$/)?.[1];
      if (!face || ps?.priceCurrency !== 'TRY' || !(price > 0) || !okStock(o.availability)) continue;
      out.push({ title: `Google Play Hediye Kodu ${face} TL`, price, url: `https://dundle.com/tr/google-play/#${sku}`, seller: 'dundle' });
    }
  }
  return out;
}

// Turkcell One paket tablosu (sık sorulan sorular): Paket | Platformlar | "690 TL/ay"
const BUNDLE_SVCS: [string, RegExp][] = [['hbomax', /hbo/i], ['disney', /disney/i], ['prime', /amazon prime|prime video/i], ['youtube', /youtube premium/i], ['netflix', /netflix/i]];
export function parseTcOne(html: string, seen: string): Bundle[] {
  const $ = cheerio.load(html);
  const out: Bundle[] = [];
  $('table tr').each((_, r) => {
    const td = $(r).find('td');
    if (td.length < 3) return;
    const name = norm(td.eq(0).text()), platforms = norm(td.eq(1).text()), pt = norm(td.eq(2).text());
    const price = /ay/i.test(pt) ? priceNum(pt) : null;
    if (!/turkcell one/i.test(name) || !price) return;
    out.push({ name, price, platforms, svcs: BUNDLE_SVCS.filter(([, re]) => re.test(platforms)).map(([k]) => k), url: TC_ONE, seen });
  });
  return out;
}

const PARSE: Record<MarketName, (html: string) => Row[]> = {
  'GameSatış': parseGsPage, 'Hesap.com.tr': parseHcPage, 'Klasgame': parseKgPage,
  'Turkcell Pasaj': parsePasajPage, 'epinline': parseEpinlinePage, 'dundle': parseDundlePage,
};

// Sonraki sayfa yalnızca site gerçekten bağlantı veriyorsa okunur (olmayan sayfaya istek atılmaz).
// Hesap.com.tr: a[rel=next]. GameSatış: sonsuz kaydırma, ?page=N; sayfa doluysa (24+ ilan) bir sonrakine bakılır.
function nextUrl(html: string, p: Page, n: number, rows: number): string | null {
  if (p.market === 'Hesap.com.tr') {
    const href = cheerio.load(html)('a[rel="next"], a[data-sayfa-sonraki]').first().attr('href');
    return href ? new URL(href, HC).href : null;
  }
  if (p.market !== 'GameSatış') return null;
  return rows >= 24 ? `${p.url}${p.url.includes('?') ? '&' : '?'}page=${n + 1}` : null;
}

async function scanMarkets(log: string[], seenAt: string, pagesAt: Record<string, string>): Promise<{ offers: Offer[]; okPages: Set<string> }> {
  const offers: Offer[] = [];
  const okPages = new Set<string>();
  // Her site kendi sırasıyla okunur; iki site aynı anda (istek aralığı site başına tutulur).
  // Bir sitede en uzun süredir okunamayan sayfa önce istenir: güvenlik duvarı birkaç istekten sonra keserse
  // her turda başka sayfalar okunur ve birkaç turda hepsi güncellenir.
  const markets = [...new Set(PAGES.map((p) => p.market))];
  const last = (p: Page) => Date.parse(pagesAt[p.url] ?? '') || 0;
  await Promise.all(markets.map(async (mk) => {
    for (const p of PAGES.filter((x) => x.market === mk).sort((a, b) => last(a) - last(b))) {
      const seen = new Set<string>();
      let url: string | null = p.url;
      for (let n = 1; url && n <= (p.paged ? MAX_PAGES : 1); n++) {
        let html: string;
        try { html = await getHtml(url, MK[mk].gap); }
        catch (e) {
          log.push(`${mk} ${url.replace(/^https?:\/\/[^/]+/, '')}: ${(e as Error).message}`);
          // Site isteği reddettiyse (403/429, güvenlik duvarı) bu turda o siteye başka istek atılmaz
          if (e instanceof BlockedError) return;
          break;
        }
        okPages.add(p.url);
        pagesAt[p.url] = seenAt;
        const rows: Row[] = PARSE[mk](html);
        if (!rows.length && n === 1) log.push(`${mk} ${url.replace(/^https?:\/\/[^/]+/, '')}: sayfada ilan bulunamadı`);
        url = nextUrl(html, p, n, rows.length);
        let fresh = 0;
        for (const r of rows) {
          if (seen.has(r.url)) continue;
          seen.add(r.url);
          fresh++;
          // Bölgeye kilitli kartlardan yalnızca Türkiye olanlar (Avrupa Netflix kartı Türkiye hesabında çalışmaz)
          if (r.region && !/^(TR|S\.?L[İI]G|)$/i.test(r.region)) continue;
          const svc = p.svc === 'auto' ? svcOf(r.title) : p.svc;
          if (!svc) continue;
          if (p.maxFace && Number(faceOf(r.title)?.replace(/\D/g, '') ?? 0) > p.maxFace) continue;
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

  const fresh = (seen?: string) => now.getTime() - Date.parse(seen ?? '') < KEEP_MS;
  let offers = prev?.offers ?? [];
  let bundles = prev?.bundles ?? [];
  let mkAt = prev?.mk_at ?? null;
  const pagesAt: Record<string, string> = { ...(prev?.pages_at ?? {}) };
  // Eski veride sayfa zamanı yoksa ilanların okunma zamanından çıkarılır
  for (const o of prev?.offers ?? []) if (o.src && o.seen && !(pagesAt[o.src] >= o.seen)) pagesAt[o.src] = o.seen;
  const due = !mkAt || now.getTime() - Date.parse(mkAt) >= MARKET_EVERY_MS || process.env.SUBS_FORCE === '1';
  if (due) {
    const { offers: got, okPages } = await scanMarkets(log, now.toISOString(), pagesAt);
    // Okunamayan sayfanın eski ilanları bir süre korunur; okunan sayfalar tamamen yenilenir
    const keep = offers.filter((o) => o.src && !okPages.has(o.src) && PAGES.some((p) => p.url === o.src));
    if (got.length) {
      // Önceki taramada olmayan ilan yenidir; ilk kez veri oluşuyorsa hiçbiri "yeni" sayılmaz
      const firstBy = new Map((prev?.offers ?? []).map((o) => [offerKey(o), o.first]));
      const stamp = (o: Offer): Offer => ({ ...o, first: firstBy.has(offerKey(o)) ? firstBy.get(offerKey(o)) : prev ? now.toISOString() : undefined });
      offers = dedupe([...got.map(stamp), ...keep]); mkAt = now.toISOString();
    }
    else log.push('pazar yerlerinden ilan okunamadı; eski ilanlar korundu');
    try {
      const b = parseTcOne(await getHtml(TC_ONE, MK['Turkcell Pasaj'].gap), now.toISOString());
      if (b.length) bundles = b;
      else log.push('Turkcell One: paket tablosu bulunamadı');
    } catch (e) { log.push(`Turkcell One: ${(e as Error).message}`); }
  }
  // Uzun süre okunamayan sitenin ilanları sayfadan kalkar (satılmış olabilir); paketler bir hafta tutulur
  const before = offers.length;
  offers = offers.filter((o) => fresh(o.seen));
  if (offers.length < before) log.push(`${before - offers.length} eski ilan kaldırıldı (30 saattir okunamadı)`);
  bundles = bundles.filter((b) => now.getTime() - Date.parse(b.seen) < 7 * 86_400_000);

  const data: Data = {
    updated_at: now.toISOString(), mk_at: mkAt, official,
    offers: offers.sort((a, b) => a.svc.localeCompare(b.svc) || a.price - b.price),
    bundles,
    markets: [
      ...(Object.keys(MK) as MarketName[]).map((name): Market => {
        // Site bu turda bota izin vermediyse ve elde ilanı kalmadıysa ziyaretçiye bağlantıları gösterilir
        const has = offers.some((o) => o.market === name);
        return {
          name, home: MK[name].home, status: has ? 'ok' : 'blocked',
          read_at: PAGES.filter((p) => p.market === name).map((p) => pagesAt[p.url] ?? '').sort().pop() || null,
          note: has ? MK[name].note : 'Şu an okunamıyor (site bot isteğini reddetti ya da sayfa değişti)',
          links: Object.fromEntries(PAGES.filter((p) => p.market === name && p.svc !== 'auto').reverse().map((p) => [p.svc, p.url])), // servis başına ilk sayfa
        };
      }),
      ...OTHER_MARKETS,
    ],
    log: log.slice(0, 30),
    pages_at: Object.fromEntries(PAGES.filter((p) => pagesAt[p.url]).map((p) => [p.url, pagesAt[p.url]])),
  };
  await mkdir(dirname(OUT_FILE), { recursive: true });
  await writeFile(OUT_FILE, JSON.stringify(data, null, 1) + '\n');
  const per = Object.entries(offers.reduce<Record<string, number>>((a, o) => ((a[o.svc] = (a[o.svc] ?? 0) + 1), a), {})).map(([k, v]) => `${k} ${v}`).join(', ');
  return `abonelik pazarı: ${offers.length} ilan (${per})${due ? '' : ' — pazar yerleri bu turda okunmadı'} | resmi fiyat: ${Object.values(official).filter((o) => o.plans.length).length} servis${log.length ? ' | notlar: ' + log.join(' ; ') : ''}`;
}
