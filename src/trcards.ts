import * as cheerio from 'cheerio';
import { getHtml, BlockedError } from './http.ts';

// Türkiye'de etkinleşen kartlar: GameSatış (Türk e-pin pazaryeri) kategori sayfaları.
// Allkeyshop'ta Türkiye kartı olmadığı için TL fiyatlı Türkiye kartları buradan okunur. robots.txt bu sayfalara izin veriyor;
// kullanıcı sözleşmesinde otomatik okumayı yasaklayan madde yok. 3 saatte bir, sayfalar arasında 4 sn beklenerek okunur.
export const GS = 'https://www.gamesatis.com';
const GS_GAP_MS = 4_000;

export interface GsPage { path: string; brand: string; cat: 'wallet' | 'sub'; note: string }
export const GS_PAGES: GsPage[] = [
  { path: '/playstation-tr-card', brand: 'PSN Cüzdan', cat: 'wallet', note: 'PSN Türkiye kartı: Türkiye bölgeli PlayStation hesabına TL yükler' },
  { path: '/xbox-live-hediye-karti-tr', brand: 'Xbox Cüzdan', cat: 'wallet', note: 'Xbox Türkiye kartı: Türkiye bölgeli Microsoft hesabına TL yükler' },
  { path: '/steam-cuzdan-kodu-usd', brand: 'Steam Cüzdan', cat: 'wallet', note: 'Türkiye Steam hesapları 2023\'ten beri dolar kullanır; satıcı bu kodları Türkiye hesabına uygun diye listeliyor' },
  { path: '/google-play-hediye-karti-tl', brand: 'Google Play', cat: 'wallet', note: 'Google Play Türkiye kartı: Türkiye hesabına TL yükler' },
  { path: '/valorant-vp', brand: 'Valorant Points', cat: 'wallet', note: 'Valorant VP: satıcının bölge notunu kontrol et (Türkiye sunucusu hesabı)' },
];

export interface GsItem { name: string; url: string; label: string; seller: string; price: number; face: string | null }

// "1.525,50 ₺" → 1525.5
export const trNum = (t: string): number | null => {
  const m = String(t).replace(/\s/g, '').match(/([\d.]+(?:,\d+)?)/);
  if (!m) return null;
  const n = Number(m[1].replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : null;
};

// Kupür: ilan adındaki tutar ve para birimi ("Playstation Gift Card 250 TRY", "Steam 400 AED Cüzdan Kodu", "Valorant 825 VP")
export function gsFace(name: string): string | null {
  const m = name.match(/(\d[\d.]*)\s*-?\s*(TRY|TL|USD|\$|AED|MYR|EUR|EURO|VP)(?![a-zçğıöşü])/i);
  if (!m) return null;
  const sym: Record<string, string> = { try: '₺', tl: '₺', usd: '$', $: '$', aed: 'AED', myr: 'MYR', eur: '€', euro: '€', vp: 'VP' };
  return `${m[1].replace(/\./g, '')} ${sym[m[2].toLowerCase()] ?? m[2]}`;
}

export function parseGs(html: string): GsItem[] {
  const $ = cheerio.load(html);
  const out: GsItem[] = [];
  const seen = new Set<string>();
  $('.gs-product-preview-card').each((_, el) => {
    const card = $(el);
    const href = card.closest('a[href]').attr('href') ?? '';
    const name = card.find('.gs-product-preview-card-name').first().text().replace(/\s+/g, ' ').trim();
    const price = trNum(card.find('.gs-product-preview-card-price').first().text());
    if (!href || !name || price == null || seen.has(href)) return;
    seen.add(href);
    out.push({
      name, url: href.startsWith('http') ? href : GS + href, price,
      label: (card.find('.gs-product-preview-card-label').first().attr('title') ?? '').trim(),
      seller: (card.find('.gs-product-preview-card-seller-name [title]').first().attr('title') ?? '').trim(),
      face: gsFace(name),
    });
  });
  return out;
}

// Tüm sayfalar okunur; engellenirse kalanlar atlanır. Dönen: sayfa → ilanlar (okunamayan sayfa listede yok)
export async function fetchGs(log: string[]): Promise<Map<GsPage, GsItem[]>> {
  const got = new Map<GsPage, GsItem[]>();
  for (const pg of GS_PAGES) {
    try { got.set(pg, parseGs(await getHtml(GS + pg.path, GS_GAP_MS))); }
    catch (e) { log.push(`gamesatis ${pg.path}: ${(e as Error).message}`); if (e instanceof BlockedError) break; }
  }
  return got;
}
