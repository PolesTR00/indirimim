import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { getHtml } from './http.ts';
import { ppApi, ppDue, ppDay, PP_KEY } from './platprices.ts';

// İndirim takvimi: hangi mağazada hangi indirim, hangi tarihler arasında.
// Otomatik kaynaklar: Steam'in resmî takvimi (partner.steamgames.com) ve, API anahtarı varsa,
// PlatPrices API'sinden PS Store Türkiye indirim kampanyaları. Diğer mağazalar (Eneba, Xbox, Epic …)
// için resmî bir tarih kaynağı yok: onlar docs/data/sales-manual.json dosyasına elle eklenir, tarih uydurulmaz.

export interface SaleEvent {
  id: string; store: string; title: string; start: string | null; end: string | null;
  note?: string | null; url?: string | null; image?: string | null; src: 'platprices' | 'steam' | 'manual';
}

const here = dirname(fileURLToPath(import.meta.url));
const FILE = process.env.SALES_FILE ?? join(here, '..', 'docs', 'data', 'sales.json');
const MANUAL = process.env.SALES_MANUAL ?? join(dirname(FILE), 'sales-manual.json');
const PP_SALES_PAGE = 'https://platprices.com/sales?region=TR';
// l=english: bot Türkçe dil başlığı gönderdiği için aksi halde Türkçe sayfa gelir ve tarihler okunamaz
const STEAM = 'https://partner.steamgames.com/doc/marketing/upcoming_events?l=english';

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const mon = (s: string | undefined) => (s ? MONTHS[s.slice(0, 3).toLowerCase()] : undefined);
const iso = (y: number, m: number, d: number) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const clean = (t: string) => t.replace(/\s+/g, ' ').trim();

// "November 30 – December 21, 2026", "November 15 – 30, 2026", "Dec. 21, 2023 – Jan. 17, 2024",
// "17 December, 2026 - 4 January, 2027"
export function parseRange(text: string): { start: string | null; end: string | null } {
  const t = clean(text.replace(/\./g, '').replace(/[–—]/g, '-'));
  const parts = t.split(/\s*-\s*/);
  const a = parts[0] ?? '', b = parts.slice(1).join(' ');
  const one = (s: string) => {
    let m = s.match(/^([A-Za-z]+)\s+(\d{1,2})(?:,?\s*(\d{4}))?$/); // Month D, YYYY
    if (m && mon(m[1]) !== undefined) return { m: mon(m[1]) as number | undefined, d: +m[2], y: m[3] ? +m[3] : undefined };
    m = s.match(/^(\d{1,2})\s+([A-Za-z]+)(?:,?\s*(\d{4}))?$/); // D Month, YYYY
    if (m && mon(m[2]) !== undefined) return { m: mon(m[2]) as number | undefined, d: +m[1], y: m[3] ? +m[3] : undefined };
    m = s.match(/^(\d{1,2})(?:,?\s*(\d{4}))?$/); // D, YYYY (ay başlangıçtan alınır)
    if (m) return { m: undefined as number | undefined, d: +m[1], y: m[2] ? +m[2] : undefined };
    return null;
  };
  const A = one(a), B = b ? one(b) : null;
  if (!A || A.m === undefined) return { start: null, end: null };
  const endM = B?.m ?? A.m;
  const endY = B?.y ?? A.y;
  if (endY === undefined) return { start: null, end: null };
  const startY = A.y ?? (A.m > endM ? endY - 1 : endY);
  return { start: iso(startY, A.m, A.d), end: B ? iso(endY, endM, B.d) : null };
}

const TR_SEASON: Record<string, string> = { Winter: 'Kış', Spring: 'Bahar', Summer: 'Yaz', Autumn: 'Sonbahar' };

export function parseSteam(html: string): SaleEvent[] {
  const $ = cheerio.load(html);
  $('script,style').remove();
  const root = $('.documentation_bbcode').first().length ? $('.documentation_bbcode').first() : $('body');
  root.find('*').each((_, el) => { $(el).prepend(' | '); });
  const text = clean(root.text()).replace(/(\s*\|\s*)+/g, ' | ');
  const out: SaleEvent[] = [];
  // Tarih biçimi isteğin geldiği yere göre değişiyor: yerelde "17 December, 2026 - 4 January, 2027",
  // GitHub sunucusunda (ABD) "December 17, 2026 - January 4, 2027". İkisini de parseRange okur.
  for (const m of text.matchAll(/(Winter|Spring|Summer|Autumn) Sale (\d{4}) \| ([^|]*?\d{4}[^|]*?)(?= \||$)/g)) {
    const r = parseRange(m[3]);
    if (!r.start) continue;
    out.push({ id: `steam-${m[1].toLowerCase()}-${m[2]}`, store: 'Steam', title: `Steam ${TR_SEASON[m[1]]} İndirimi ${m[2]}`, ...r, note: 'Steam genelinde mevsimlik büyük indirim (resmî takvim)', url: 'https://store.steampowered.com/', src: 'steam' });
  }
  // Steam Next Fest: "Next Fest | June 14 - 21, 2027" (yeni oyun demoları festivali)
  for (const m of text.matchAll(/Next Fest \| ((?:[A-Za-z]+ \d{1,2}|\d{1,2} [A-Za-z]+)[^|]*?\d{4})(?= \||$)/g)) {
    const r = parseRange(m[1]);
    if (!r.start) continue;
    out.push({ id: `steam-next-fest-${r.start}`, store: 'Steam', title: 'Steam Next Fest', ...r, note: 'Yeni oyunların ücretsiz demo festivali; çıkış öncesi indirimler', url: 'https://store.steampowered.com/', src: 'steam' });
  }
  // Tematik festivaller: "2027 Fests ... | Jan 14 | Jan 18 | Desktop Companion Fest |"
  for (const block of text.matchAll(/(\d{4}) Fests(.*?)(?=\d{4} Fests|$)/g)) {
    const year = +block[1];
    for (const f of block[2].matchAll(/\| ([A-Z][a-z]{2}) (\d{1,2}) \| ([A-Z][a-z]{2}) (\d{1,2}) \| ([^|]*?Fest) \|/g)) {
      const sm = mon(f[1]), em = mon(f[3]);
      if (sm === undefined || em === undefined) continue;
      out.push({
        id: `steam-${f[5].toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${year}`, store: 'Steam', title: `Steam ${f[5]}`,
        start: iso(year, sm, +f[2]), end: iso(em < sm ? year + 1 : year, em, +f[4]),
        note: 'Tematik festival: türe özel indirimler', url: 'https://store.steampowered.com/', src: 'steam',
      });
    }
  }
  return out;
}

// PlatPrices API satış kampanyası → takvim etkinliği
export function ppSale(s: any): SaleEvent | null {
  const start = ppDay(s?.startsAt), end = ppDay(s?.endsAt);
  if (!s?.id || !s?.name || !(start || end)) return null;
  const n = Number(s.numGames);
  return {
    id: `pp-${s.id}`, store: 'PS Store Türkiye', title: clean(String(s.name)), start, end,
    note: n > 0 ? `${n} oyunda indirim` : null, url: PP_SALES_PAGE,
    image: typeof s.imageURL === 'string' ? s.imageURL : null, src: 'platprices',
  };
}

export async function runSalesScan(): Promise<string> {
  const log: string[] = [];
  let prevFile: { events?: SaleEvent[]; pp_at?: string | null; steam_at?: string | null } = {};
  try { prevFile = JSON.parse(await readFile(FILE, 'utf8')); } catch { /* ilk çalıştırma */ }
  const prev = prevFile.events ?? [];
  const bySrc = (s: SaleEvent['src']) => prev.filter((e) => e.src === s);

  // PS Store Türkiye kampanyaları: yalnızca PlatPrices API anahtarı varsa, kota için birkaç saatte bir
  let pp = bySrc('platprices');
  let ppAt = prevFile.pp_at ?? null;
  if (ppDue(ppAt)) {
    ppAt = new Date().toISOString(); // hata olsa da bekleme başlar: kota korunur
    try {
      const rows = await ppApi<any[]>('sales');
      pp = (Array.isArray(rows) ? rows : []).map(ppSale).filter((e): e is SaleEvent => e !== null);
      log.push(`ps store tr: ${pp.length}`);
    } catch (e) { log.push(`platprices: ${(e as Error).message}`); }
  } else if (!PP_KEY) log.push('platprices: API anahtarı yok, atlandı');
  // Steam takvimi seyrek değişir: 12 saatte bir okunur
  let steam = bySrc('steam');
  let steamAt = prevFile.steam_at ?? null;
  if (!steamAt || Date.now() - Date.parse(steamAt) >= 12 * 3_600_000) {
    steamAt = new Date().toISOString();
    // Yeni okumada eksik kalan (ör. sayfa biçimi değişti) ama henüz bitmemiş eski Steam etkinlikleri korunur
    try {
      const x = parseSteam(await getHtml(STEAM));
      if (x.length) { const ids = new Set(x.map((e) => e.id)); steam = [...x, ...steam.filter((e) => !ids.has(e.id))]; }
      log.push(`steam: ${x.length}`);
    }
    catch (e) { log.push(`steam: ${(e as Error).message}`); }
  }
  let manual: SaleEvent[] = [];
  try {
    const j = JSON.parse(await readFile(MANUAL, 'utf8'));
    manual = (j.events ?? []).filter((e: any) => e?.title && e?.store).map((e: any, i: number) => ({ id: e.id ?? `manual-${i}`, ...e, src: 'manual' }));
  } catch { /* elle eklenen dosya yoksa atla */ }

  // Bitişinden 21 gün geçmiş indirimler gösterilmez
  const cutoff = new Date(Date.now() - 21 * 86_400_000).toISOString().slice(0, 10);
  const events = [...manual, ...pp, ...steam].filter((e) => !e.end || e.end >= cutoff)
    .sort((a, b) => String(a.start ?? '').localeCompare(String(b.start ?? '')));
  await mkdir(dirname(FILE), { recursive: true });
  await writeFile(FILE, JSON.stringify({ updated_at: new Date().toISOString(), pp_at: ppAt, steam_at: steamAt, events }, null, 1));
  return `indirim takvimi: ${events.length} etkinlik — ${log.join(' | ')}`;
}
