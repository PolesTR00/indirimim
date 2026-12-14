// GEÇİCİ keşif betiği (araştırma bitince silinecek): Allkeyshop kart koleksiyonlarında hangi ülkeler var?
// Yalnızca robots.txt'nin izin verdiği sitemap dosyalarını okur; istekler arasında 10 sn bekler.
import { getHtml } from './http.ts';

const AKS = 'https://www.allkeyshop.com/blog/';
const GAP = 10_000;
const get = (u: string) => getHtml(u, GAP);

const idx = await get(AKS + 'sitemap_index.xml');
const maps = [...idx.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
console.log('sitemap sayısı', maps.length);
console.log(maps.filter((m) => /prepaid|gift|card|catalogue/i.test(m)).join('\n'));

const xml = await get(AKS + 'prepaids-sitemap.xml');
const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
console.log('prepaids adres', locs.length);
const BRANDS = ['steam-gift-card', 'playstation-gift-card', 'xbox-gift-card', 'nintendo-gift-card', 'battlenet-gift-card', 'ea-gift-card',
  'razer-gold-gift-card', 'valorant-points-gift-card', 'league-of-legends-riot-points-gift-card', 'roblox-gift-card', 'google-play-gift-card',
  'playstation-plus-subscription', 'xbox-game-pass-ultimate-subscription', 'xbox-game-pass-pc-subscription', 'ea-play-pro-subscription',
  'apple-gift-card', 'itunes-gift-card', 'pubg-mobile-uc', 'fortnite-v-bucks', 'free-fire-diamonds', 'netflix-gift-card', 'spotify-gift-card'];
const byCountry: Record<string, string[]> = {};
const other: string[] = [];
for (const l of locs) {
  const m = l.match(/\/prepaids\/buy-(.+)-compare-prices\/(?:[a-z0-9-]+\/)?$/);
  if (!m) { other.push(l); continue; }
  const b = BRANDS.find((x) => m[1].startsWith(x + '-'));
  if (!b) { other.push(m[1]); continue; }
  const c = m[1].slice(b.length + 1);
  (byCountry[c] ??= []).push(b.replace(/-gift-card|-subscription/, ''));
}
for (const [c, bs] of Object.entries(byCountry).sort((a, b) => b[1].length - a[1].length)) console.log(`${c} (${bs.length}): ${bs.join(', ')}`);
console.log('eşleşmeyen', other.length);
const ob: Record<string, number> = {}; for (const o of other) { const k = o.replace(/-(australia|austria|belgium|brazil|bulgaria|canada|czech-republic|denmark|finland|france|germany|greece|hungary|india|ireland|italy|japan|lithuania|mexico|netherlands|norway|poland|portugal|romania|saudi-arabia|serbia|slovakia|spain|sweden|switzerland|turkey|united-arab-emirates|united-kingdom|united-states|[a-z]+)$/, ''); ob[k] = (ob[k] ?? 0) + 1; } console.log(Object.entries(ob).sort((a, b) => b[1] - a[1]).slice(0, 120).map(([k, n]) => k + ':' + n).join(' '));
console.log('türkiye geçen:', locs.filter((l) => /turk|turkiye|-try-|\btry\b/i.test(l)).join('\n') || 'yok');
