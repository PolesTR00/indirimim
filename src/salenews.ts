import * as cheerio from 'cheerio';
import { getHtml } from './http.ts';
import type { SaleEvent } from './sales.ts';

// Mağazaların şu an vitrinde gösterdiği indirimler ve resmî bloglardaki indirim duyuruları.
// Her kaynak mağazanın kendi açık verisi: Steam mağaza API'si, Epic'in ücretsiz oyun listesi, GOG ve Nintendo
// ana sayfalarındaki indirim afişleri, PlayStation Blog ve Xbox Wire RSS akışları. Tarih yalnızca kaynakta
// yazıyorsa konur; yazmıyorsa etkinlik "şu an aktif" (live) olarak işaretlenir, tarih uydurulmaz.

// Boşlukları toplar, başlıklardaki emojileri atar
const clean = (t: string) => t.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '').replace(/\s+/g, ' ').trim();
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const titleCase = (s: string) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
// "BioShockFranchiseSale" → "BioShock Franchise Sale" (yalnızca sayfa başlığı okunamazsa)
const unCamel = (s: string) => s.replace(/([a-z0-9])(Franchise|Publisher|Sale|Fest|Week|Weekend|Event|Bundle)/g, '$1 $2').replace(/(\d{4})$/, ' $1').trim();

const json = async (url: string) => JSON.parse(await getHtml(url));
type Prev = Map<string, SaleEvent>;

// ---- Steam: vitrin (Spotlight), Günün Fırsatı, Ücretsiz Hafta Sonu ----
const STEAM_FEAT = 'https://store.steampowered.com/api/featuredcategories?cc=TR&l=english';

export async function steamLive(prev: Prev, log: string[]): Promise<SaleEvent[]> {
  const j = await json(STEAM_FEAT);
  // İndirimin bitiş zamanı yalnızca listelerdeki oyunlarda var (discount_expiration, unix saniye)
  const exp = new Map<number, number>();
  for (const k of ['specials', 'top_sellers', 'new_releases', 'coming_soon']) {
    for (const it of j?.[k]?.items ?? []) if (it?.discount_expiration) exp.set(Number(it.id), Number(it.discount_expiration) * 1000);
  }
  const out: SaleEvent[] = [];
  const seen = new Set<string>();
  const push = (e: SaleEvent) => { if (!seen.has(e.id)) { seen.add(e.id); out.push(e); } };
  for (const key of Object.keys(j ?? {})) {
    if (!/^\d+$/.test(key)) continue;
    const sec = j[key];
    for (const it of sec?.items ?? []) {
      if (sec.name === 'Daily Deal' && it?.id && it?.name) {
        const end = exp.get(Number(it.id));
        push({
          id: `steam-daily-${it.id}`, store: 'Steam', kind: 'deal', live: true, title: `Günün Fırsatı: ${clean(it.name)}`,
          start: null, end: end ? day(end) : null, disc: Number(it.discount_percent) || null,
          note: 'Steam\'in 24 saatlik günün fırsatı', url: `https://store.steampowered.com/app/${it.id}/`,
          image: it.header_image ?? null, src: 'live', regions: ['ALL'],
        });
        continue;
      }
      const url = String(it?.url ?? '');
      const label = clean(String(it?.name ?? ''));
      if (!url || !label) continue;
      const sale = url.match(/store\.steampowered\.com\/sale\/([A-Za-z0-9_-]+)/);
      const app = url.match(/store\.steampowered\.com\/app\/(\d+)/);
      if (sale) {
        const id = `steam-sale-${sale[1].toLowerCase()}`;
        let name = prev.get(id)?.title;
        if (!name) {
          try {
            const $ = cheerio.load(await getHtml(url));
            name = clean($('meta[property="og:title"]').attr('content') ?? $('title').text()).replace(/^Steam\s*::\s*/i, '').replace(/\s*on Steam$/i, '');
          } catch (e) { log.push(`steam sale ${sale[1]}: ${(e as Error).message}`); }
          if (!name || name.length > 90) name = unCamel(sale[1]);
        }
        push({
          id, store: 'Steam', kind: 'sale', live: true, title: name, start: null, end: null,
          note: `${titleCase(label)} · Steam ana sayfasında şu an öne çıkan indirim`, url, image: it.header_image ?? null, src: 'live', regions: ['ALL'],
        });
      } else if (app) {
        const appId = Number(app[1]);
        const kind = /free/i.test(label) ? 'free' : 'deal';
        const id = `steam-${kind === 'free' ? 'freeweekend' : 'spot'}-${appId}`;
        let game = prev.get(id)?.game ?? null;
        if (!game) {
          try {
            const d = await json(`https://store.steampowered.com/api/appdetails?appids=${appId}&cc=TR&l=english&filters=basic`);
            game = d?.[appId]?.data?.name ? clean(d[appId].data.name) : null;
          } catch (e) { log.push(`steam app ${appId}: ${(e as Error).message}`); }
        }
        if (!game) continue;
        const end = exp.get(appId);
        push({
          id, store: 'Steam', kind, live: true, game,
          title: kind === 'free' ? `Ücretsiz Hafta Sonu: ${game}` : /weekend/i.test(label) ? `Hafta Sonu Fırsatı: ${game}` : `${titleCase(label)}: ${game}`,
          start: null, end: end ? day(end) : null,
          note: kind === 'free' ? 'Oyun sınırlı süre ücretsiz oynanabilir; bu sürede genelde indirimde de olur' : 'Steam ana sayfasında öne çıkan indirim',
          url: `https://store.steampowered.com/app/${appId}/`, image: it.header_image ?? null, src: 'live', regions: ['ALL'],
        });
      }
    }
  }
  return out;
}

// ---- Epic Games: ücretsiz oyunlar (şimdiki ve sıradaki) + adı geçen indirim dönemi ----
const EPIC_FREE = 'https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions?locale=en-US&country=TR&allowCountries=TR';

export async function epicLive(): Promise<SaleEvent[]> {
  const j = await json(EPIC_FREE);
  const out: SaleEvent[] = [];
  const sales = new Map<string, { start: string; end: string | null }>();
  for (const el of j?.data?.Catalog?.searchStore?.elements ?? []) {
    const cur = el?.promotions?.promotionalOffers?.[0]?.promotionalOffers ?? [];
    const up = el?.promotions?.upcomingPromotionalOffers?.[0]?.promotionalOffers ?? [];
    const offer = [...cur, ...up].find((o: any) => o?.discountSetting?.discountPercentage === 0);
    if (!offer?.startDate) continue;
    const title = clean(String(el.title ?? ''));
    const start = String(offer.startDate).slice(0, 10), end = offer.endDate ? String(offer.endDate).slice(0, 10) : null;
    const saleName = title.match(/-\s*((?:[A-Z][A-Za-z]+\s)+Sale\s\d{4})$/)?.[1];
    const mystery = /mystery game/i.test(title);
    if (saleName) {
      const s = sales.get(saleName);
      if (!s || start < s.start) sales.set(saleName, { start, end: null });
    }
    const slug = [el.productSlug, el.catalogNs?.mappings?.[0]?.pageSlug, el.offerMappings?.[0]?.pageSlug]
      .find((s) => typeof s === 'string' && s && s !== '[]');
    const img = (el.keyImages ?? []).find((k: any) => /Wide|Thumbnail/.test(k?.type))?.url ?? null;
    out.push({
      id: `epic-free-${slug ?? el.id}`, store: 'Epic Games', kind: 'free',
      title: mystery ? `Gizemli ücretsiz oyun${saleName ? ` (${saleName})` : ''}` : `Ücretsiz: ${title}`,
      start, end, note: mystery ? 'Epic hangi oyun olduğunu açılış saatinde gösterir; süresi içinde alan kütüphanesinde tutar' : 'Süresi içinde alan oyunu kalıcı olarak kütüphanesinde tutar',
      url: slug ? `https://store.epicgames.com/tr/p/${String(slug).replace(/\/home$/, '')}` : 'https://store.epicgames.com/tr/free-games',
      image: mystery ? null : img, src: 'live', regions: ['ALL'],
    });
  }
  for (const [name, s] of sales) {
    out.push({
      id: `epic-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, store: 'Epic Games', kind: 'sale', title: `Epic Games ${name}`,
      start: s.start, end: null, note: 'Epic ücretsiz oyun listesinde bu indirim dönemini duyurdu; bitiş tarihi henüz açıklanmadı',
      url: 'https://store.epicgames.com/tr/', src: 'live', regions: ['ALL'],
    });
  }
  return out;
}

// ---- GOG: ana sayfadaki indirim afişi (ör. /winter-sale) ----
export async function gogLive(): Promise<SaleEvent[]> {
  const $ = cheerio.load(await getHtml('https://www.gog.com/en/'));
  const hrefs = new Set<string>();
  $('a[class*="promo-banner"]').each((_, a) => {
    const h = $(a).attr('href') ?? '';
    if (/^https:\/\/www\.gog\.com\/(?:en\/)?[a-z0-9-]*(?:sale|deals?|promo)[a-z0-9-]*\/?$/i.test(h)) hrefs.add(h);
  });
  return [...hrefs].map((h) => {
    const slug = h.replace(/\/$/, '').split('/').pop() ?? 'sale';
    return {
      id: `gog-${slug}`, store: 'GOG', kind: 'sale' as const, live: true, title: `GOG ${titleCase(slug.replace(/-/g, ' '))}`,
      start: null, end: null, note: 'GOG ana sayfasında şu an gösterilen indirim (DRM\'siz PC oyunları)', url: h, src: 'live' as const, regions: ['ALL'],
    };
  });
}

// ---- Nintendo eShop ABD: "Sales & deals" sayfasındaki kampanyalar (Türkiye'de Nintendo eShop yok) ----
export async function nintendoLive(): Promise<SaleEvent[]> {
  const base = 'https://www.nintendo.com';
  const $ = cheerio.load(await getHtml(`${base}/us/store/sales-and-deals/`));
  const out: SaleEvent[] = [];
  const seen = new Set<string>();
  $('a[href^="/us/store/sales-and-deals/"]').each((_, a) => {
    const href = $(a).attr('href') ?? '';
    const slug = href.split('/').filter(Boolean).pop() ?? '';
    const name = clean($(a).text());
    if (!slug || slug === 'sales-and-deals' || seen.has(slug) || !name || name.length > 60 || /best.?sellers|new.?releases|coming.?soon|all\b/i.test(slug + ' ' + name)) return;
    seen.add(slug);
    out.push({
      id: `nintendo-us-${slug}`, store: 'Nintendo', kind: 'sale', live: true, title: `Nintendo eShop: ${name} indirimi`,
      start: null, end: null, note: 'ABD Nintendo eShop\'ta şu an listelenen indirim kampanyası', url: base + href, src: 'live', regions: ['US'],
    });
  });
  return out;
}

// ---- Resmî bloglar: PlayStation Blog ve Xbox Wire RSS'indeki indirim duyuruları ----
const FEEDS = [
  { store: 'PlayStation', url: 'https://blog.playstation.com/feed/', src: 'PlayStation Blog' },
  { store: 'Xbox', url: 'https://news.xbox.com/en-us/feed/', src: 'Xbox Wire' },
];
// Başlıkta geçmesi gereken indirim sözcükleri (oyun duyurularını, "Share of the Week" gibi yazıları dışarıda bırakır)
const SALE_WORDS = /\b(sale|deals|discounts?|savings|days of play|black friday|cyber monday|price drops?|% off|holiday offers?|countdown|ultimate offers?|free weekend|free play days)\b/i;
const MONTH = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const decode = (s: string) => cheerio.load(`<p>${s}</p>`)('p').text();

// "…runs through January 6", "…until Dec. 31", "…ends January 4" → yıl, yazının tarihinden çıkarılır
export function endFromText(text: string, pub: Date): string | null {
  const m = text.match(/\b(?:through|thru|until|till|ends?(?: on)?|runs? (?:through|until))\s+(?:[A-Z][a-z]+day,?\s+)?([A-Z][a-z]{2})[a-z]*\.?\s+(\d{1,2})\b/);
  if (!m) return null;
  const mi = MONTH.indexOf(m[1].toLowerCase());
  if (mi < 0) return null;
  let y = pub.getUTCFullYear();
  if (mi < pub.getUTCMonth() - 1) y++; // aralıkta yazılıp ocakta biten indirim
  return `${y}-${String(mi + 1).padStart(2, '0')}-${String(+m[2]).padStart(2, '0')}`;
}

export function parseFeed(xml: string, feed: (typeof FEEDS)[number]): SaleEvent[] {
  const $ = cheerio.load(xml, { xml: true });
  const out: SaleEvent[] = [];
  $('item').each((_, el) => {
    const it = $(el);
    const title = clean(decode(it.find('title').first().text()));
    const link = clean(it.find('link').first().text());
    const pub = new Date(it.find('pubDate').first().text());
    if (!title || !link || isNaN(+pub) || !SALE_WORDS.test(title)) return;
    const desc = clean(decode(it.find('description').first().text())).slice(0, 400);
    const region = title.match(/^\[([^\]]+)\]/)?.[1] ?? null; // PlayStation Blog bölge etiketi: "[Asia] …"
    out.push({
      id: `blog-${link.replace(/^https?:\/\/[^/]+\//, '').replace(/[^a-z0-9]+/gi, '-').replace(/-+$/, '').slice(-80)}`,
      store: feed.store, kind: 'news', title: title.replace(/^\[[^\]]+\]\s*/, ''), start: day(+pub), end: endFromText(`${title} ${desc}`, pub),
      note: `${feed.src} duyurusu${region ? ` (${region} bölgesi)` : ''}${desc ? `: ${desc.slice(0, 180)}${desc.length > 180 ? '…' : ''}` : ''}`,
      url: null, news_url: link, src: 'blog', regions: region ? [region.toUpperCase()] : ['ALL'],
    });
  });
  return out;
}

export async function blogNews(log: string[]): Promise<SaleEvent[]> {
  const out: SaleEvent[] = [];
  for (const f of FEEDS) {
    try { const x = parseFeed(await getHtml(f.url), f); out.push(...x); log.push(`${f.src}: ${x.length} indirim yazısı`); }
    catch (e) { log.push(`${f.src}: ${(e as Error).message}`); }
  }
  return out;
}
