import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { getHtml, BlockedError } from './http.ts';
import { ppApi, ppDue, PP_KEY } from './platprices.ts';
import { fetchGs, GS, type GsItem } from './trcards.ts';

const GS_EVERY_MS = 3 * 3_600_000;

// "Oyun Pazarı" verisi: oyun key'leri, cüzdan (bakiye) kartları, abonelikler ve topluluk fırsatları.
//
// Kaynaklar (hepsi robots.txt kurallarına ve istenen bekleme süresine uyularak okunur, bot koruması aşılmaz):
// - Allkeyshop: oyunlar + ABD/İngiltere/Avrupa cüzdan kartları ve abonelikler. robots.txt 5 sn bekleme ister.
//   Mağaza linkleri Allkeyshop'un kendi yönlendirme adresleridir; ziyaretçi tıklayınca mağazaya gider.
// - PlatPrices (yalnızca resmî API, anahtar varsa): PS Store Türkiye indirimleri (TL).
// - HotUKDeals: oyun etiketlerindeki topluluk fırsatları (İngiltere, £).

export type Cat = 'pc' | 'ps' | 'xbox' | 'switch' | 'wallet' | 'sub' | 'soft' | 'pstr';
export type Country = 'TR' | 'US' | 'UK' | 'EU' | 'CA' | 'AU' | 'PL' | 'SA' | 'SE' | 'DK' | 'CZ' | 'HU' | 'RO';
// Ülkenin hesap para birimi (kupür hedefleri için)
export const COUNTRY_CUR: Record<Country, string> = {
  TR: 'TRY', US: 'USD', UK: 'GBP', EU: 'EUR', CA: 'CAD', AU: 'AUD', PL: 'PLN', SA: 'SAR', SE: 'SEK', DK: 'DKK', CZ: 'CZK', HU: 'HUF', RO: 'RON',
};
export interface Offer {
  m: string; p: number; old?: number | null; ed?: string; rg?: string;
  acc?: boolean; cp?: string | null; url: string | null;
}
export interface Product {
  id: string; src: 'aks' | 'pp' | 'gs'; name: string; cat: Cat; url: string; cur: 'EUR' | 'TRY';
  plat?: string; brand?: string; country?: Country; face?: string;
  image?: string | null; best?: { p: number; m: string } | null; old?: number | null; disc?: number | null;
  ends?: string | null; offers?: Offer[]; rank?: number | null; release?: string | null;
  prank?: number | null; // platform listesindeki sıra (PS/Xbox/Nintendo/PC sekmeleri bu sırayla dizilir)
  checked_at?: string | null; seen_at: string;
}
export interface Deal {
  id: string; title: string; url: string; image: string | null; price: string | null;
  merchant: string | null; temp: number | null; tag: string; at: string;
}
interface CatalogEntry { at: string; items: { id: string; name: string; url: string; face: string | null }[] }
interface Data {
  updated_at: string; pp_at: string | null; hud_at: string | null; platform_at?: string | null;
  rates: Record<string, number> | null; gs_at?: string | null;
  products: Product[]; deals: Deal[];
  catalog: { sitemap_at: string | null; sig?: string; sets: Record<string, CatalogEntry & { brand: string; cat: 'wallet' | 'sub'; country: Country; page: string }> };
  logos: Record<string, string>;
}

const here = dirname(fileURLToPath(import.meta.url));
const FILE = process.env.KEYS_FILE ?? join(here, '..', 'docs', 'data', 'keys.json');
const LOGO_DIR = process.env.KEYS_LOGO_DIR ?? join(dirname(FILE), 'logos');
// Allkeyshop'a nazik olmak için çalıştırma başına az istek ve istekler arası en az 10 sn
// (robots.txt 5 sn istiyor; yoğun denemede bağlantı geçici olarak kesildiği için daha seyrek gidilir)
const DETAIL_PER_RUN = Number(process.env.KEYS_DETAIL ?? 16); // her çalıştırmada en eski N ürünün teklifleri yenilenir
const SETS_PER_RUN = Number(process.env.KEYS_SETS ?? 4); // her çalıştırmada en eski N kart koleksiyonu yenilenir
const AKS_GAP_MS = 10_000;
const HUD_EVERY_MS = 2 * 3_600_000; // HotUKDeals 2 saatte bir
const DAY = 86_400_000;
const KEEP_MS = 4 * DAY; // 4 gün listelerde görünmeyen oyun düşer (kartlar katalogda olduğu sürece kalır)
const MAX_OFFERS = 15;
const PP_PAGES = Number(process.env.KEYS_PP_PAGES ?? 2); // ücretsiz planda sayfa başı 25 oyun

const AKS = 'https://www.allkeyshop.com/blog/';
const HUD = 'https://www.hotukdeals.com/tag/';
const HUD_TAGS = ['gaming', 'psn', 'xbox', 'xbox-game-pass', 'playstation-plus', 'pc-games', 'nintendo-eshop'];

// Cüzdan/abonelik markaları (Allkeyshop sitemap adındaki anahtar) ve taranan ülkeler.
// Allkeyshop'ta Türkiye kartı yok (sitemap'te Türkiye koleksiyonu bulunmuyor).
const CARD_BRANDS: { key: string; brand: string; cat: 'wallet' | 'sub' }[] = [
  { key: 'steam-gift-card', brand: 'Steam Cüzdan', cat: 'wallet' },
  { key: 'playstation-gift-card', brand: 'PSN Cüzdan', cat: 'wallet' },
  { key: 'xbox-gift-card', brand: 'Xbox Cüzdan', cat: 'wallet' },
  { key: 'nintendo-gift-card', brand: 'Nintendo eShop', cat: 'wallet' },
  { key: 'battlenet-gift-card', brand: 'Battle.net', cat: 'wallet' },
  { key: 'ea-gift-card', brand: 'EA', cat: 'wallet' },
  { key: 'razer-gold-gift-card', brand: 'Razer Gold', cat: 'wallet' },
  { key: 'valorant-points-gift-card', brand: 'Valorant Points', cat: 'wallet' },
  { key: 'league-of-legends-riot-points-gift-card', brand: 'LoL Riot Points', cat: 'wallet' },
  { key: 'roblox-gift-card', brand: 'Roblox', cat: 'wallet' },
  { key: 'google-play-gift-card', brand: 'Google Play', cat: 'wallet' },
  { key: 'playstation-plus-subscription', brand: 'PlayStation Plus', cat: 'sub' },
  { key: 'xbox-game-pass-ultimate-subscription', brand: 'Game Pass Ultimate', cat: 'sub' },
  { key: 'xbox-game-pass-pc-subscription', brand: 'PC Game Pass', cat: 'sub' },
  { key: 'ea-play-pro-subscription', brand: 'EA Play Pro', cat: 'sub' },
];
// Allkeyshop'ta kart koleksiyonu olan ülkeler (prepaids-sitemap, Aralık 2026). Türkiye yok: Türkiye kartları GameSatış'tan.
// Avro bölgesindeki diğer ülkeler (Bulgaristan, Finlandiya, Yunanistan, Slovakya, Litvanya) İrlanda ile aynı € kartlarını taşır; eklenmedi.
const CARD_COUNTRIES: Record<string, Country> = {
  'united-states': 'US', 'united-kingdom': 'UK', ireland: 'EU', canada: 'CA', australia: 'AU', poland: 'PL', 'saudi-arabia': 'SA',
  sweden: 'SE', denmark: 'DK', 'czech-republic': 'CZ', hungary: 'HU', romania: 'RO',
};
// Yeni ülkelerde yalnızca oyun platformlarının kartları taranır: her kupürün teklifleri ayrı sayfadan okunuyor ve
// her markayı her ülkede taramak Allkeyshop'a günde yüzlerce fazladan istek demek.
const MAIN_CARD_KEYS = new Set(['steam-gift-card', 'playstation-gift-card', 'xbox-gift-card', 'nintendo-gift-card', 'playstation-plus-subscription', 'xbox-game-pass-ultimate-subscription']);
const FIRST_COUNTRIES = new Set<Country>(['US', 'UK', 'EU']);
// Kupür hedefleri ülke parasıyla: 10–100 € civarı kartlar seçilir (ör. 40–400 zł, 100–1000 kr)
const CUR_SCALE: Record<string, number> = { CAD: 1.5, AUD: 1.5, PLN: 4, SAR: 4, SEK: 10, DKK: 7, CZK: 25, HUF: 400, RON: 5 };

// Platform listeleri (6 saatte bir). Ana sayfanın listeleri neredeyse tamamen PC oyunudur; konsol oyunları için:
//  - Bir platformun herhangi bir ürün sayfası, o platformun en popüler 60 oyununu (fiyat + mağaza) gömülü taşır
//    (sidebar.playstation / xbox / nintendo.popular).
//  - /blog/games/<platform>-games/ katalog sayfası, popülerliğe göre ilk 24 oyunu kapak ve en ucuz teklifle taşır.
// Katalogun sonraki sayfaları /api üzerinden gelir; robots.txt /api'yi yasakladığı için okunmaz.
const PLATFORM_EVERY_MS = 6 * 3_600_000;
const FAMILIES: { cat: Cat; sidebar: string | null; catalogs: string[] }[] = [
  { cat: 'ps', sidebar: 'buy-gta-6-ps5-compare-prices/', catalogs: ['games/ps5-games/', 'games/ps4-games/'] },
  { cat: 'xbox', sidebar: 'buy-gta-6-xbox-series-compare-prices/', catalogs: ['games/xbox-series-games/', 'games/xbox-one-games/'] },
  { cat: 'switch', sidebar: 'buy-the-legend-of-zelda-tears-of-the-kingdom-nintendo-switch-compare-prices/', catalogs: ['games/nintendo-switch-2-games/', 'games/nintendo-switch-games/'] },
  { cat: 'pc', sidebar: null, catalogs: ['games/pc-games/'] },
];
// Hazır hesap satışları key değildir: platform listelerine alınmaz
const isAccountUrl = (u: string) => /-account-compare-prices/.test(u);
const CARD_TARGETS = [10, 20, 25, 50, 100];

// Mağaza logoları: bilinen alan adının simgesi bir kez indirilip docs/data/logos altına kaydedilir
// (ziyaretçinin tarayıcısı üçüncü taraf siteye istek atmaz).
const DOMAINS: Record<string, string> = {
  gamesats: 'gamesatis.com', // "GameSatış" (ı harfi slug'da düşer)
  kinguin: 'kinguin.net', eneba: 'eneba.com', g2a: 'g2a.com', gamivo: 'gamivo.com', difmark: 'difmark.com',
  keyekey: 'keyekey.com', driffle: 'driffle.com', instantgaming: 'instant-gaming.com', loaded: 'loaded.com',
  cdkeys: 'loaded.com', wyrel: 'wyrel.com', lootbar: 'lootbar.gg', hrk: 'hrkgame.com', gamesplanet: 'gamesplanet.com',
  fanatical: 'fanatical.com', greenmangaming: 'greenmangaming.com', gmg: 'greenmangaming.com', gameseal: 'gameseal.com',
  k4g: 'k4g.com', mmoga: 'mmoga.com', voidu: 'voidu.com', yuplay: 'yuplay.com', '2game': '2game.com',
  gamersgate: 'gamersgate.com', dlgamer: 'dlgamer.com', royalcdkeys: 'royalcdkeys.com', gamingdragons: 'gamingdragons.com',
  gameboost: 'gameboost.com', etailcard: 'etailcard.com', humble: 'humblebundle.com', steam: 'store.steampowered.com',
  psstore: 'store.playstation.com', playstation: 'store.playstation.com', xboxstore: 'xbox.com', microsoft: 'microsoft.com',
  epic: 'store.epicgames.com', gog: 'gog.com', nintendo: 'nintendo.com', amazon: 'amazon.com', gamesload: 'gamesload.com',
  scdkey: 'scdkey.com', electronicfirst: 'electronicfirst.com', gamersoutlet: 'gamers-outlet.net', playasia: 'play-asia.com',
  offgamers: 'offgamers.com', seagm: 'seagm.com', codashop: 'codashop.com', dundle: 'dundle.com', recharge: 'recharge.com',
  punktid: 'punktid.com', gamecodesale: 'gamecodesale.com', shopto: 'shopto.net', currys: 'currys.co.uk', argos: 'argos.co.uk',
  game: 'game.co.uk', ubisoft: 'store.ubisoft.com', battlenet: 'battle.net', ea: 'ea.com', rakuten: 'rakuten.co.uk',
  ebay: 'ebay.co.uk', very: 'very.co.uk', smythstoys: 'smythstoys.com', zavvi: 'zavvi.com', thegamecollection: 'thegamecollection.net',
  allyouplay: 'allyouplay.com', gamebillet: 'gamebillet.com', indiegala: 'indiegala.com', noctre: 'noctre.com',
  planetkey: 'planetkey.de', mtcgame: 'mtcgame.com', joybuggy: 'joybuggy.com', gamesdeal: 'gamesdeal.com',
  bitrefill: 'bitrefill.com', mygiftcardsupply: 'mygiftcardsupply.com', topupgg: 'topup.gg', ozon: 'ozon.ru',
};
export const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
function domainOf(merchant: string): string | null {
  const s = slug(merchant);
  if (DOMAINS[s]) return DOMAINS[s];
  const key = Object.keys(DOMAINS).sort((a, b) => b.length - a.length).find((k) => k.length >= 3 && s.startsWith(k));
  return key ? DOMAINS[key] : null;
}

const num = (t: string | null | undefined) => {
  const m = String(t ?? '').replace(/\s/g, '').replace(/,(?=\d{3}\b)/g, '').match(/(\d+(?:[.,]\d{1,2})?)/);
  return m ? Number(m[1].replace(',', '.')) : null;
};
const clean = (t: string) => t.replace(/\s+/g, ' ').trim();
const idOf = (url: string) => new URL(url).pathname.replace(/^\/blog\//, '').replace(/\/$/, '').replace(/[^a-z0-9]+/gi, '-').toLowerCase();

// Sayfadaki marker'dan sonraki JSON nesnesini parantez eşleştirerek çıkarır (script içindeki gömülü veri)
function jsonAfter(html: string, marker: string): any | null {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  const start = html.indexOf('{', i + marker.length);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(html.slice(start, j + 1)); } catch { return null; }
    }
  }
  return null;
}

function ldAll($: cheerio.CheerioAPI): any[] {
  const out: any[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const d = JSON.parse($(el).text());
      out.push(...(Array.isArray(d) ? d : d['@graph'] ?? [d]));
    } catch { /* bozuk JSON-LD atlanır */ }
  });
  return out;
}

export function catOf(type: string | undefined, platform: string | undefined, url: string): Cat {
  const t = String(type ?? '').toLowerCase(), p = String(platform ?? '').toLowerCase();
  if (/subscription/.test(t) || /-subscription-/.test(url)) return 'sub';
  if (/gift|card|prepaid|currency/.test(t) || /\/prepaids\//.test(url)) return 'wallet';
  if (/software/.test(t)) return 'soft';
  if (/playstation/.test(p) || /-ps[45]-compare/.test(url)) return 'ps';
  if (/xbox/.test(p) || /-xbox-/.test(url)) return 'xbox';
  if (/switch|nintendo/.test(p) || /nintendo-switch/.test(url)) return 'switch';
  return 'pc';
}
const PLAT: Record<string, string> = {
  pc: 'PC', 'playstation-5': 'PS5', 'playstation-4': 'PS4', 'xbox-series-x': 'Xbox Series', 'xbox-one': 'Xbox One', switch: 'Switch',
  'switch-2': 'Switch 2',
};

// Popüler listedeki kart/abonelik adını ("Steam Gift Card EUR", "PS Plus Extra Subscription") katalogdaki
// marka adına ve bölgeye çevirir. Oyunla ilgisi olmayan kartlar (Netflix vb.) null döner ve listelenmez.
const BRAND_RULES: [RegExp, string, 'wallet' | 'sub'][] = [
  [/game ?pass ultimate/i, 'Game Pass Ultimate', 'sub'],
  [/game ?pass pc|pc game ?pass/i, 'PC Game Pass', 'sub'],
  [/game ?pass/i, 'Game Pass', 'sub'],
  [/ps ?plus|playstation plus/i, 'PlayStation Plus', 'sub'],
  [/ea play/i, 'EA Play Pro', 'sub'],
  [/world of warcraft/i, 'World of Warcraft', 'sub'],
  [/steam/i, 'Steam Cüzdan', 'wallet'],
  [/playstation|\bpsn\b/i, 'PSN Cüzdan', 'wallet'],
  [/xbox/i, 'Xbox Cüzdan', 'wallet'],
  [/nintendo|eshop/i, 'Nintendo eShop', 'wallet'],
  [/battle\.?net|blizzard/i, 'Battle.net', 'wallet'],
  [/razer/i, 'Razer Gold', 'wallet'],
  [/valorant/i, 'Valorant Points', 'wallet'],
  [/riot|league of legends/i, 'LoL Riot Points', 'wallet'],
  [/roblox/i, 'Roblox', 'wallet'],
  [/google play/i, 'Google Play', 'wallet'],
  [/\bea\b/i, 'EA', 'wallet'],
];
export const KNOWN_BRANDS = new Set([...BRAND_RULES.map((r) => r[1]), ...CARD_BRANDS.map((b) => b.brand)]);
export function brandOf(name: string): { brand: string; cat: 'wallet' | 'sub'; country?: Country } | null {
  const rule = BRAND_RULES.find(([re]) => re.test(name));
  if (!rule) return null;
  const country: Country | undefined = /\bEUR\b|europe/i.test(name) ? 'EU' : /\bUSD\b|united states/i.test(name) ? 'US'
    : /\bGBP\b|united kingdom/i.test(name) ? 'UK' : undefined;
  return { brand: rule[1], cat: rule[2], country };
}

// Allkeyshop sayfalarındaki gömülü listeler (popüler vb.): ad, en ucuz fiyat ve mağaza tek istekte gelir
export function parsePopular(html: string): Partial<Product>[] {
  const pre = jsonAfter(html, '"preloadData":');
  if (!pre) return [];
  const seen = new Set<string>();
  const out: Partial<Product>[] = [];
  let rank = 0;
  for (const key of Object.keys(pre)) {
    for (const it of pre[key]?.items ?? []) {
      if (!it?.url || !it?.name || seen.has(it.url) || !String(it.url).startsWith(AKS)) continue;
      seen.add(it.url);
      let cat = catOf(it.productType, it.platform, it.url);
      let card: ReturnType<typeof brandOf> = null;
      if (cat === 'wallet' || cat === 'sub') {
        card = brandOf(String(it.name));
        if (!card) continue; // oyunla ilgisi olmayan kart
        cat = card.cat;
      }
      out.push({
        id: idOf(it.url), src: 'aks', name: clean(it.name), url: it.url, cur: 'EUR',
        cat, plat: PLAT[it.platform] ?? undefined, brand: card?.brand, country: card?.country,
        rank: ++rank, release: it.releaseDate ?? null,
        // 0 € fiyat değildir (çıkmamış oyun ya da PS Plus ile ücretsiz)
        best: typeof it.price === 'number' && it.price > 0 ? { p: it.price, m: it.merchant ?? '' } : null,
        disc: typeof it.discountPct === 'number' ? it.discountPct : null,
      });
    }
  }
  return out;
}

// Platform katalog sayfası (/blog/games/ps5-games/ …): sayfanın içine gömülü ilk sonuç sayfası
// (cataloginitjs.appData.cachedQueries → products[]: ad, bağlantı, platform, kapak, çıkış tarihi, en ucuz teklif).
// Yalnızca oyunlar alınır; hazır hesap ve DLC kayıtları atlanır.
export function parseCatalog(html: string): Partial<Product>[] {
  const ci = jsonAfter(html, 'var cataloginitjs =');
  const out: Partial<Product>[] = [];
  const seen = new Set<string>();
  for (const q of Object.values<any>(ci?.appData?.cachedQueries ?? {})) {
    for (const it of q?.products ?? []) {
      const url = String(it?.link ?? '');
      if (!url.startsWith(AKS) || !it?.name || it.type !== 'game' || isAccountUrl(url) || seen.has(url)) continue;
      seen.add(url);
      const os = String(it.operating_system?.id ?? '');
      const o = (it.offers ?? []).find((x: any) => typeof x?.price === 'number' && x.price > 0);
      out.push({
        id: idOf(url), src: 'aks', name: clean(it.name), url, cur: 'EUR',
        cat: catOf('game', os, url), plat: PLAT[os] ?? (it.operating_system?.name || undefined),
        image: it.assets?.cover || it.assets?.capsule || undefined, release: it.release_date ?? null,
        best: o ? { p: o.price, m: clean(o.merchant?.name ?? '') } : null,
      });
    }
  }
  return out;
}

// Ürün sayfası: oyunlarda teklif tablosu (mağaza, sürüm, bölge, kupon, fiyat, yönlendirme linki);
// kart sayfalarında tablo boş gelir, teklifler JSON-LD'den ve teklif kimliklerinden kurulur.
export function parseProduct(html: string): { name: string | null; image: string | null; offers: Offer[]; diag: string } {
  const $ = cheerio.load(html);
  const ld = ldAll($).find((x) => x?.['@type'] === 'Product');
  const image = typeof ld?.image === 'string' ? ld.image : ld?.image?.url ?? null;
  const offers: Offer[] = [];
  $('#offerTable tbody tr').each((_, tr) => {
    const row = $(tr);
    const m = clean(row.find('.offers-merchant-name').first().text());
    const link = row.find('a.offers-price-link').first();
    const p = num(link.text());
    if (!m || p == null || p <= 0) return;
    const regionBox = row.find('.region-display-name').first();
    const rg = clean(regionBox.text());
    const tds = row.children('td').toArray();
    // Sütunlar: mağaza | platform+bölge | sürüm | eski fiyat | kupon | fiyat
    const ed = tds[2] ? clean($(tds[2]).text()) : '';
    offers.push({
      m, p,
      old: num(row.find('.old-price').first().text()),
      ed: ed && ed.length < 40 ? ed : undefined,
      rg: rg || undefined,
      acc: /account/i.test(rg) || /account/i.test(regionBox.parent().attr('title') ?? ''),
      cp: clean(row.find('.x-offer-coupon-code').first().text()) || null,
      url: link.attr('href') ?? null,
    });
  });
  if (!offers.length && ld?.offers?.offers?.length) {
    const ids: number[] = jsonAfter(html, 'var prepaidData =')?.legacyIdList ?? [];
    const list = ld.offers.offers as any[];
    // Kimlik listesi teklif listesiyle aynı uzunluktaysa aynı sırada gelir (ilk kimlik en ucuz satıcıya gider)
    const same = ids.length === list.length;
    list.forEach((o, i) => {
      const p = num(o.price);
      if (p == null || p <= 0) return;
      offers.push({ m: clean(o.seller?.name ?? '?'), p, url: same ? `https://www.allkeyshop.com/redirection/offer/eur/${ids[i]}?locale=en` : null });
    });
  }
  offers.sort((a, b) => a.p - b.p);
  const name = ld?.name ? clean(String(ld.name).replace(/^Buy\s+/i, '').replace(/\s*-\s*(Lowest price|Compare).*$/i, '')) : null;
  // Teklif çıkmazsa nedenini günlüğe yazmak için sayfanın yapısı (tablo satırı, JSON-LD teklifi, gömülü değişkenler)
  const ldTypes = ldAll($).map((x) => x?.['@type']).filter(Boolean).join('/');
  const vars = [...html.matchAll(/var\s+([A-Za-z]+Data)\s*=/g)].map((m) => m[1]).slice(0, 6).join(',');
  const diag = `tablo=${$('#offerTable tbody tr').length} ld=${ldTypes || '-'} ldTeklif=${ld?.offers?.offers?.length ?? ld?.offers?.offerCount ?? '-'} değişken=${vars || '-'}`;
  return { name, image, offers: offers.slice(0, MAX_OFFERS), diag };
}

// Kupür yazısı: tutar + para simgesi (sayfadaki CUR_SIGN ile aynı simgeler)
const FACE_SYM: Record<string, string> = {
  usd: '$', $: '$', gbp: '£', '£': '£', eur: '€', '€': '€', cad: 'C$', aud: 'A$', pln: 'zł', sar: 'SAR', sek: 'kr', dkk: 'kr',
  czk: 'Kč', huf: 'Ft', ron: 'lei', try: '₺', tl: '₺',
};
export const faceOf = (name: string) => {
  const m = name.match(/(\d+(?:\.\d+)?)\s*(USD|GBP|EUR|CAD|AUD|PLN|SAR|SEK|DKK|CZK|HUF|RON|TRY|TL|\$|£|€)(?![a-z])/i);
  if (!m) return null;
  const sym = FACE_SYM[m[2].toLowerCase()] ?? '';
  return { amt: Number(m[1]), text: `${m[1]} ${sym}`.trim() };
};

// Kart koleksiyon sayfası: kupür listesi (10 USD, 20 USD …). Hedef tutarlara en yakın olanlar seçilir.
export function parseCollection(html: string, cat: 'wallet' | 'sub', scale = 1): CatalogEntry['items'] {
  const $ = cheerio.load(html);
  const items: { name: string; url: string; f: ReturnType<typeof faceOf> }[] = [];
  for (const d of ldAll($)) {
    for (const it of d?.mainEntity?.itemListElement ?? []) {
      if (it?.url && it?.name) items.push({ name: clean(it.name), url: it.url, f: faceOf(it.name) });
    }
  }
  let pick = items;
  if (cat === 'sub') pick = items.slice(0, 5);
  else {
    const chosen = new Set<string>();
    for (const t of CARD_TARGETS.map((x) => x * scale)) {
      const best = items.filter((i) => i.f && !chosen.has(i.url)).sort((a, b) => Math.abs(a.f!.amt - t) - Math.abs(b.f!.amt - t))[0];
      if (best && Math.abs(best.f!.amt - t) <= t * 0.25) chosen.add(best.url);
    }
    pick = items.filter((i) => chosen.has(i.url)).sort((a, b) => (a.f?.amt ?? 0) - (b.f?.amt ?? 0));
    if (!pick.length) pick = items.slice(0, 4);
  }
  return pick.map((i) => ({ id: idOf(i.url), name: i.name, url: i.url, face: i.f?.text ?? null }));
}

// PlatPrices API oyun nesnesi → PS Store Türkiye ürünü. Fiyatlar kuruş cinsinden tam sayı gelir.
export function ppProduct(g: any, rank: number, now: string): (Partial<Product> & { id: string }) | null {
  const tl = (v: unknown) => (typeof v === 'number' && v >= 0 ? v / 100 : null);
  const p = tl(g?.SalePrice);
  if (!g?.PPID || !g?.ProductName || p == null) return null;
  const base = tl(g.BasePrice);
  const old = base && base > p ? base : null;
  const plat = [g.IsPS5 ? 'PS5' : '', g.IsPS4 ? 'PS4' : ''].filter(Boolean).join(' / ') || 'PS';
  const store = typeof g.PSStoreURL === 'string' ? g.PSStoreURL : null;
  const page = typeof g.PlatPricesURL === 'string' ? g.PlatPricesURL : store;
  if (!page) return null;
  return {
    id: `pp-${g.PPID}`, src: 'pp', name: clean(String(g.ProductName)), cat: 'pstr', cur: 'TRY', country: 'TR',
    plat: g.IsDLC ? `${plat} · DLC` : plat, image: typeof g.Img === 'string' ? g.Img : null, url: page, rank,
    best: { p, m: 'PS Store Türkiye' }, old, disc: typeof g.DiscPerc === 'number' ? g.DiscPerc : null, checked_at: now,
    offers: [{ m: 'PlayStation Store', p, old, rg: 'TÜRKİYE', url: store ?? page }],
  };
}

export function parseHud(html: string, tag: string): Deal[] {
  const $ = cheerio.load(html);
  const now = new Date().toISOString();
  const out: Deal[] = [];
  $('article.thread').each((_, el) => {
    const a = $(el);
    if (/expired/i.test(a.attr('class') ?? '')) return;
    const t = a.find('a.thread-title').first();
    const title = clean(t.text());
    const href = t.attr('href');
    if (!title || !href) return;
    out.push({
      id: (a.attr('id') ?? href).replace('thread_', 'hud-'),
      title, url: new URL(href, 'https://www.hotukdeals.com').toString(),
      image: a.find('img.thread-image').attr('src') ?? null,
      price: clean(a.find('.thread-price').first().text()) || null,
      merchant: clean(a.find('[data-t="merchantLink"]').first().text()) || null,
      temp: num(a.find('.vote-temp').first().text().replace('°', '')),
      tag, at: now,
    });
  });
  return out;
}

async function load(): Promise<Data> {
  const empty: Data = { updated_at: '', pp_at: null, hud_at: null, rates: null, products: [], deals: [], catalog: { sitemap_at: null, sets: {} }, logos: {} };
  try { return { ...empty, ...JSON.parse(await readFile(FILE, 'utf8')) }; } catch { return empty; }
}

// Kurlar: 1 birim → kaç TL. Sayfa kodun etkinleştiği ülkenin para birimine (€, £, $, ₺) bunlarla çevirir.
async function rates(prev: Data['rates']): Promise<Data['rates']> {
  try {
    const list = ['TRY', 'GBP', 'USD', 'CAD', 'AUD', 'PLN', 'SEK', 'DKK', 'CZK', 'HUF', 'RON'];
    const r = await fetch(`https://api.frankfurter.app/latest?from=EUR&to=${list.join(',')}`, { signal: AbortSignal.timeout(15_000) });
    const j: any = await r.json();
    const tr = j?.rates?.TRY;
    if (!(tr > 0) || !(j.rates.USD > 0) || !(j.rates.GBP > 0)) return prev;
    const out: Record<string, number> = { EUR: tr };
    for (const c of list) if (c !== 'TRY' && j.rates[c] > 0) out[c] = tr / j.rates[c];
    out.SAR = out.USD / 3.75; // Suudi riyali dolara sabit (1 $ = 3,75 SAR); Avrupa Merkez Bankası listesinde yok
    return out;
  } catch { /* önceki kur kullanılır */ }
  return prev;
}

async function logos(data: Data, names: Iterable<string>, log: string[]) {
  await mkdir(LOGO_DIR, { recursive: true });
  for (const n of new Set(names)) {
    const s = slug(n);
    if (!s || data.logos[s]) continue;
    const d = domainOf(n);
    if (!d) continue;
    const file = join(LOGO_DIR, `${s}.png`);
    try { await access(file); data.logos[s] = `data/logos/${s}.png`; continue; } catch { /* yok, indir */ }
    try {
      const r = await fetch(`https://www.google.com/s2/favicons?domain=${d}&sz=64`, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) continue;
      await writeFile(file, Buffer.from(await r.arrayBuffer()));
      data.logos[s] = `data/logos/${s}.png`;
    } catch (e) { log.push(`logo ${n}: ${(e as Error).message}`); }
  }
}

export async function runKeysScan(): Promise<string> {
  const data = await load();
  const log: string[] = [];
  const now = new Date().toISOString();
  const byId = new Map(data.products.map((p) => [p.id, p]));
  const upsert = (p: Partial<Product> & { id: string }) => {
    const cur = byId.get(p.id);
    const fresh = Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined));
    const merged = { ...(cur ?? {}), ...fresh, seen_at: now } as Product;
    byId.set(p.id, merged);
    return merged;
  };
  let aksBlocked = false;
  const aksGet = (url: string) => getHtml(url, AKS_GAP_MS);
  // Engel sayfası veya bağlantının hiç kurulamaması (site geçici olarak kesiyor) → bu çalıştırmada Allkeyshop bırakılır
  const aksFail = (what: string, e: unknown) => {
    const code = String((e as any)?.cause?.code ?? '');
    log.push(`${what}: ${(e as Error).message}${code ? ` (${code})` : ''}`);
    if (e instanceof BlockedError || /CONNECT_TIMEOUT|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH/.test(code)) aksBlocked = true;
  };

  // 1) Allkeyshop gömülü listeleri (popüler oyunlar, en ucuz fiyat + mağaza) — her çalıştırmada
  try {
    const pop = parsePopular(await aksGet(AKS));
    for (const p of byId.values()) if (p.src === 'aks') p.rank = null;
    for (const p of pop) upsert(p as Product);
    log.push(`allkeyshop liste: ${pop.length}`);
  } catch (e) { aksFail('allkeyshop liste', e); }

  // 1b) Platform listeleri (PlayStation, Xbox, Nintendo, PC): 6 saatte bir. Her platformda önce popüler 60, sonra
  //     katalogdaki ilk 24 oyun; aynı oyun bir kez sayılır. Sıra (prank) platform sekmelerinde kullanılır.
  if (!aksBlocked && (!data.platform_at || Date.now() - Date.parse(data.platform_at) >= PLATFORM_EVERY_MS)) {
    const ranked: Partial<Product>[] = [];
    const seenIds = new Set<string>();
    const per: string[] = [];
    let pages = 0;
    for (const f of FAMILIES) {
      if (aksBlocked) break;
      const list: Partial<Product>[] = [];
      if (f.sidebar) {
        // Platformun en önde gelen ürün sayfası kullanılır; yoksa bilinen bir sayfa
        const lead = [...byId.values()].filter((p) => p.src === 'aks' && p.cat === f.cat && p.prank && !isAccountUrl(p.url))
          .sort((a, b) => (a.prank ?? 0) - (b.prank ?? 0))[0];
        try { list.push(...parsePopular(await aksGet(lead?.url ?? AKS + f.sidebar)).filter((p) => p.cat === f.cat)); pages++; }
        catch (e) { aksFail(`${f.cat} popüler`, e); }
      }
      for (const path of f.catalogs) {
        if (aksBlocked) break;
        try { list.push(...parseCatalog(await aksGet(AKS + path))); pages++; }
        catch (e) { aksFail(path, e); }
      }
      let r = 0;
      for (const p of list) {
        if (!p.id || seenIds.has(p.id) || isAccountUrl(p.url ?? '')) continue;
        seenIds.add(p.id);
        ranked.push({ ...p, rank: undefined, prank: ++r });
      }
      per.push(`${f.cat} ${r}`);
    }
    if (ranked.length) {
      for (const p of byId.values()) if (p.src === 'aks') p.prank = null;
      for (const p of ranked) {
        // Listedeki tek teklif, teklif tablosundan bulunan key fiyatını ezmesin (tablo daha ayrıntılı)
        const cur = byId.get(p.id!);
        upsert((cur?.offers?.length ? { ...p, best: undefined } : p) as Product);
      }
      data.platform_at = now;
    }
    log.push(`platform listeleri: ${ranked.length} (${per.join(', ')}; ${pages} sayfa)`);
  }

  // 2) Kart/abonelik koleksiyonları: adresler sitemap'ten bulunur (günde bir), koleksiyonlar sırayla yenilenir
  // Ülke listesi değişince sitemap beklemeden yeniden okunur
  const cardSig = Object.keys(CARD_COUNTRIES).join(',');
  if (!aksBlocked && (!data.catalog.sitemap_at || data.catalog.sig !== cardSig || Date.now() - Date.parse(data.catalog.sitemap_at) > DAY)) {
    try {
      const xml = await aksGet(AKS + 'prepaids-sitemap.xml');
      const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
      for (const b of CARD_BRANDS) {
        for (const [cslug, country] of Object.entries(CARD_COUNTRIES)) {
          if (!FIRST_COUNTRIES.has(country) && !MAIN_CARD_KEYS.has(b.key)) continue;
          const page = locs.find((l) => l.includes(`/prepaids/buy-${b.key}-${cslug}-compare-prices/`));
          const key = `${b.key}|${country}`;
          if (page) data.catalog.sets[key] = { ...(data.catalog.sets[key] ?? { at: '', items: [] }), brand: b.brand, cat: b.cat, country, page };
        }
      }
      data.catalog.sitemap_at = now;
      data.catalog.sig = cardSig;
      log.push(`kart koleksiyonu: ${Object.keys(data.catalog.sets).length}`);
    } catch (e) { aksFail('sitemap', e); }
  }
  const staleSets = Object.entries(data.catalog.sets)
    .filter(([, s]) => !s.at || Date.now() - Date.parse(s.at) > DAY)
    .sort((a, b) => (a[1].at ? Date.parse(a[1].at) : 0) - (b[1].at ? Date.parse(b[1].at) : 0))
    .slice(0, aksBlocked ? 0 : SETS_PER_RUN);
  for (const [, s] of staleSets) {
    try { s.items = parseCollection(await aksGet(s.page), s.cat, CUR_SCALE[COUNTRY_CUR[s.country]] ?? 1); s.at = new Date().toISOString(); }
    catch (e) { aksFail(s.brand, e); if (aksBlocked) break; }
  }
  const cardIds = new Set<string>();
  for (const s of Object.values(data.catalog.sets)) {
    for (const c of s.items) {
      cardIds.add(c.id);
      upsert({ id: c.id, src: 'aks', url: c.url, name: c.name, cat: s.cat, brand: s.brand, country: s.country, face: c.face ?? undefined, cur: 'EUR' });
    }
  }

  // 2b) Türkiye'de etkinleşen kartlar (GameSatış, TL): 3 saatte bir. Aynı kupürün farklı satıcı ilanları tek kartta toplanır.
  if (!data.gs_at || Date.now() - Date.parse(data.gs_at) >= GS_EVERY_MS) {
    data.gs_at = now;
    let n = 0;
    for (const [pg, items] of await fetchGs(log)) {
      const groups = new Map<string, GsItem[]>();
      for (const it of items) {
        const k = it.face ?? it.name;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k)!.push(it);
      }
      const ids = new Set<string>();
      for (const [k, list] of groups) {
        const id = `gs-${pg.path.slice(1)}-${slug(k)}`;
        ids.add(id);
        const offers: Offer[] = list.map((it) => ({
          m: 'GameSatış', p: it.price, url: it.url, rg: 'Türkiye',
          ed: [it.seller && `Satıcı: ${it.seller}`, it.label].filter(Boolean).join(' · '),
        })).sort((a, b) => a.p - b.p);
        upsert({
          id, src: 'gs', name: list[0].name, cat: pg.cat, brand: pg.brand, country: 'TR', face: list[0].face ?? undefined,
          cur: 'TRY', url: GS + pg.path, offers, best: { p: offers[0].p, m: 'GameSatış' }, checked_at: now,
        });
        n++;
      }
      // Sayfadan kalkan ilanlar silinir (yalnızca okunabilen sayfalar için)
      for (const [id, p] of byId) if (p.src === 'gs' && p.url === GS + pg.path && !ids.has(id)) byId.delete(id);
    }
    log.push(`gamesatis türkiye kartları: ${n}`);
  }

  // 3) En uzun süredir yenilenmeyen Allkeyshop ürünlerinin teklif tablosu
  // Sıra: hiç fiyatı olmayan kartlar → listeden fiyatı bilinen ama hiç bakılmamış ürünler → en eski bakılanlar
  // Kupürlü cüzdan kartları (10 $, 20 £ …) en önce: ülke ve para birimiyle fiyat gösterebilmek için teklifleri lazım.
  // Popüler listedeki kupürsüz kart/abonelik bağlantıları koleksiyon sayfasıdır, teklif tablosu yoktur: hiç açılmaz.
  const collectionPage = (p: Product) => (p.cat === 'wallet' || p.cat === 'sub') && !p.face;
  const age = (p: Product) => (p.checked_at ? Date.parse(p.checked_at) : p.face ? -2 : p.best ? 1 : -1);
  const queue = [...byId.values()].filter((p) => p.src === 'aks' && !collectionPage(p))
    .sort((a, b) => age(a) - age(b))
    .slice(0, aksBlocked ? 0 : DETAIL_PER_RUN);
  let ok = 0;
  const empties: string[] = [];
  for (const p of queue) {
    try {
      const r = parseProduct(await aksGet(p.url));
      if (!r.offers.length && empties.length < 3) empties.push(`${p.name} (${r.diag})`);
      p.checked_at = new Date().toISOString();
      if (r.image) p.image = r.image;
      if (!p.brand && r.name && r.name.length < p.name.length) p.name = r.name;
      p.offers = r.offers;
      const keys = r.offers.filter((o) => !o.acc);
      const best = (keys.length ? keys : r.offers)[0];
      if (best) p.best = { p: best.p, m: best.m };
      ok++;
    } catch (e) { aksFail(p.name, e); if (aksBlocked) break; }
  }
  log.push(`teklif yenilenen: ${ok}/${queue.length}${empties.length ? ` | teklifsiz: ${empties.join('; ')}` : ''}`);

  // 4) PlatPrices API: son 7 günde indirime giren PS Store Türkiye oyunları (en yüksek indirim önce).
  //    Anahtar yoksa atlanır; kota için birkaç saatte bir yenilenir, arada eski liste korunur.
  if (ppDue(data.pp_at)) {
    data.pp_at = now; // hata olsa da bekleme başlar: başarısız istekler kotayı tüketmesin
    try {
      const rows: any[] = [];
      for (let page = 1; page <= PP_PAGES; page++) {
        const got = await ppApi<any[]>('deals', { hours: 168, sort: 'discount', order: 'desc', limit: 25, page, with_total: 0 });
        rows.push(...(Array.isArray(got) ? got : []));
        if (!Array.isArray(got) || got.length < 25) break;
      }
      const list = rows.map((g, i) => ppProduct(g, i + 1, now)).filter((p) => p !== null);
      if (list.length) {
        for (const [id, p] of byId) if (p.cat === 'pstr') byId.delete(id); // biten indirimler listeden çıkar
        for (const p of list) upsert(p);
      }
      log.push(`ps store tr: ${list.length}`);
    } catch (e) { log.push(`platprices: ${(e as Error).message}`); }
  } else if (!PP_KEY) log.push('platprices: API anahtarı yok, atlandı');

  // 5) HotUKDeals oyun fırsatları (2 saatte bir; arada önceki liste kalır)
  if (!data.hud_at || Date.now() - Date.parse(data.hud_at) >= HUD_EVERY_MS) {
    data.hud_at = now;
    const deals = new Map<string, Deal>();
    for (const tag of HUD_TAGS) {
      try { for (const d of parseHud(await getHtml(HUD + tag), tag)) if (!deals.has(d.id)) deals.set(d.id, d); }
      catch (e) { log.push(`hotukdeals ${tag}: ${(e as Error).message}`); if (e instanceof BlockedError) break; }
    }
    if (deals.size) data.deals = [...deals.values()].sort((a, b) => (b.temp ?? 0) - (a.temp ?? 0)).slice(0, 90);
    log.push(`hotukdeals: ${deals.size}`);
  }

  // Listelerden uzun süre düşen oyunlar silinir; kartlar katalogda olduğu sürece kalır
  // Eski kayıtlardaki kart markaları katalog adlarına çevrilir; oyunla ilgisi olmayan kartlar çıkarılır
  for (const [id, p] of byId) {
    if ((p.cat !== 'wallet' && p.cat !== 'sub') || KNOWN_BRANDS.has(p.brand ?? '')) continue;
    const card = brandOf(p.name);
    if (!card) { byId.delete(id); continue; }
    Object.assign(p, { brand: card.brand, cat: card.cat }, card.country && !p.country ? { country: card.country } : {});
  }
  data.products = [...byId.values()].filter((p) => cardIds.has(p.id) || p.cat === 'pstr' || Date.now() - Date.parse(p.seen_at) < KEEP_MS);
  data.rates = await rates(data.rates);
  await logos(data, [
    ...data.products.flatMap((p) => [p.best?.m ?? '', ...(p.offers ?? []).map((o) => o.m)]),
    ...data.deals.map((d) => d.merchant ?? ''),
  ], log);
  data.updated_at = new Date().toISOString();
  await mkdir(dirname(FILE), { recursive: true });
  await writeFile(FILE, JSON.stringify(data));
  return `oyun pazarı: ${data.products.length} ürün, ${data.deals.length} topluluk fırsatı — ${log.join(' | ')}`;
}
