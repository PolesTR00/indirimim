import * as cheerio from 'cheerio';
import { getHtml } from './http.ts';

// Abonelik Pazarı: servislerin kendi sitelerindeki resmi Türkiye aylık fiyatları.
// Yalnızca robots.txt'in izin verdiği, sunucuda hazır gelen sayfalar okunur (tarayıcı çalıştırılmaz).
// Disney+ (robots.txt tüm siteyi kapatıyor) ve TOD (bot isteğini reddediyor) için fiyat elle girilir ya da gösterilmez.

export interface Plan { name: string; price: number; was?: number | null; note?: string }
export interface Official {
  url: string;          // ziyaretçinin gideceği resmi sayfa
  plans: Plan[];
  checked_at: string | null;
  how: 'bot' | 'manual' | 'none';
  note?: string;
}

// "1.199,99" → 1199.99 ; "233.25" → 233.25 ; "399" → 399
export function priceNum(t: string): number | null {
  const s = String(t).replace(/[^\d.,]/g, '');
  if (!s) return null;
  let n: number;
  if (/,\d{1,2}$/.test(s)) n = Number(s.replace(/\./g, '').replace(',', '.'));
  else if (/\.\d{3}$/.test(s)) n = Number(s.replace(/\./g, ''));
  else n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

const norm = (t: string) => t.replace(/[\s ⁠​]+/g, ' ').trim();

export function parseNetflix(html: string): Plan[] {
  const $ = cheerio.load(html);
  const t = norm($('.kb-article').text() || $('body').text());
  // Sayfa ülkeyi IP'den seçer; Türk Lirası yoksa (yurt dışı sunucu) fiyatlar başka para biriminde olur
  if (!/Türk Lirası/i.test(t)) return [];
  const out: Plan[] = [];
  for (const m of t.matchAll(/(Temel|Standart|Premium|Özel) plan\s*:\s*Ayda\s*([\d.]+,\d{2})\s*TL/g)) {
    const p = priceNum(m[2]);
    if (p && !out.some((x) => x.name === m[1])) out.push({ name: m[1], price: p });
  }
  const extra = t.match(/Ayda\s*([\d.]+,\d{2})\s*TL ödeyerek 1 ek üye/);
  if (out.length && extra) out.push({ name: 'Ek üye (Standart/Premium planına)', price: priceNum(extra[1])!, note: 'Hane dışından bir kişi eklenir' });
  return out;
}

export function parseSpotify(html: string): Plan[] {
  const $ = cheerio.load(html);
  const raw = $('script#__NEXT_DATA__').text();
  if (!raw) return [];
  const comps: any[] = JSON.parse(raw)?.props?.pageProps?.components ?? [];
  const plans: any[] = comps.find((c) => c?.attributes && Array.isArray(c.attributes.plans))?.attributes.plans ?? [];
  const out: Plan[] = [];
  for (const p of plans) {
    // Kampanya varken ilk açıklama kampanya fiyatıdır ("3 ay ücretsiz"); "Sonra ayda ₺115" normal fiyattır
    const src = String(p.secondaryPriceDescription || p.primaryPriceDescription || '');
    const all = [...src.matchAll(/₺\s*([\d.]+(?:,\d{1,2})?)/g)];
    const price = all.length ? priceNum(all[all.length - 1][1]) : null;
    if (!price) continue;
    const promo = norm(String(p.primaryPriceDescription || ''));
    out.push({ name: `Premium ${norm(String(p.shortPlanName || p.planId))}`, price, note: p.secondaryPriceDescription && promo ? `Kampanya: ${promo}` : undefined });
  }
  return out;
}

export function parseYoutube(html: string): Plan[] {
  let data: any = null;
  for (const m of html.matchAll(/var ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/g)) {
    try { data = JSON.parse(m[1]); break; } catch { /* sonraki */ }
  }
  if (!data) return [];
  const runs = (x: any) => (x?.runs ?? []).map((r: any) => r.text).join('') || x?.simpleText || '';
  let flow: any = null;
  const walk = (o: any): void => {
    if (flow || !o || typeof o !== 'object') return;
    const f = o.optionSelectionFlowStepRenderer;
    if (f?.optionItems?.some((i: any) => i.optionSectionRenderer)) { flow = f; return; }
    for (const v of Object.values(o)) walk(v);
  };
  walk(data);
  const out: Plan[] = [];
  for (const sec of flow?.optionItems ?? []) {
    const s = sec.optionSectionRenderer;
    if (!s) continue;
    const product = norm(runs(s.title)) || 'Premium';
    for (const it of s.optionItems ?? []) {
      const r = it.optionItemRenderer;
      if (!r) continue;
      const sub = norm(runs(r.subtitle));
      const m = sub.match(/₺\s*([\d.]+,\d{2})\s*\/\s*ay/);
      if (!m) continue;
      out.push({ name: `${product} ${norm(runs(r.title))}`, price: priceNum(m[1])!, note: /İlk ay ₺0/i.test(sub) ? 'İlk ay ücretsiz' : undefined });
    }
  }
  return out;
}

export function parseApple(html: string): Plan[] {
  const $ = cheerio.load(html);
  const out: Plan[] = [];
  $('#plans li.gallery-item').each((_, li) => {
    const name = norm($(li).find('h3.tile-eyebrow').first().text());
    const m = norm($(li).find('p.tile-headline').first().text()).match(/([\d.]+,\d{2})\s*TL/);
    const price = m ? priceNum(m[1]) : null;
    if (name && price) out.push({ name, price });
  });
  return out;
}

export function parsePrime(html: string): Plan[] {
  const m = norm(html).match(/Amazon Prime, ayda ₺\s*([\d.]+,\d{2})/);
  const p = m ? priceNum(m[1]) : null;
  return p ? [{ name: 'Amazon Prime üyeliği (Prime Video dahil)', price: p, note: '30 gün ücretsiz deneme' }] : [];
}

export function parseHbo(html: string): Plan[] {
  const $ = cheerio.load(html);
  const out: Plan[] = [];
  $('[data-testid="plan-card"]').each((_, el) => {
    const card = $(el);
    const name = norm(card.find('[data-testid="plan-card-title"]').first().text());
    const box = card.find('[data-testid="price-container"]').first();
    if (!/\/\s*ay/.test(norm(box.text())) || !/TL|₺/.test(box.text())) return;
    const price = priceNum(box.find('.price').first().text());
    const was = priceNum(box.find('[aria-hidden="true"]').first().text());
    if (name && price) out.push({ name, price, was: was && was > price ? was : null, note: was && was > price ? 'Tanışma fiyatı (yeni abonelere, ilk aylar)' : undefined });
  });
  return out;
}

export function parseSsport(html: string): Plan[] {
  const $ = cheerio.load(html);
  const out: Plan[] = [];
  $('div.paket').each((_, el) => {
    const card = $(el);
    const title = norm(card.find('.top p.title').first().text());
    const price = priceNum(card.find('.price-wrapper .price').first().text());
    if (!title || !price) return;
    const yearly = norm(card.find('.bottom').text()).match(/Yıllık Tek Çekim\s*([\d.,]+)\s*TL/i);
    out.push({
      name: title.toLocaleLowerCase('tr').replace(/(^|\s)\S/g, (c) => c.toLocaleUpperCase('tr')),
      price,
      note: yearly ? `Aylık karşılığı; yıllık tek çekim ${yearly[1]} TL` : 'Taahhütsüz',
    });
  });
  return out;
}

interface Src { key: string; url: string; fetch?: string; parse?: (html: string) => Plan[]; everyH: number; manual?: { plans: Plan[]; checked_at: string; note: string } }

// fetch: okunan sayfa (url'den farklıysa). everyH: kaç saatte bir okunur.
export const OFFICIAL_SRC: Src[] = [
  { key: 'netflix', url: 'https://help.netflix.com/tr/node/24926', parse: parseNetflix, everyH: 12 },
  { key: 'spotify', url: 'https://www.spotify.com/tr-tr/premium/', parse: parseSpotify, everyH: 12 },
  { key: 'youtube', url: 'https://www.youtube.com/premium?gl=TR&hl=tr', parse: parseYoutube, everyH: 12 },
  { key: 'applemusic', url: 'https://www.apple.com/tr/apple-music/', parse: parseApple, everyH: 12 },
  { key: 'prime', url: 'https://www.primevideo.com/-/tr_TR/gp/video/offers', parse: parsePrime, everyH: 24 },
  { key: 'hbomax', url: 'https://www.hbomax.com/tr/tr', parse: parseHbo, everyH: 12 },
  { key: 'ssport', url: 'https://www.ssportplus.com/', parse: parseSsport, everyH: 12 },
  {
    key: 'disney', url: 'https://www.disneyplus.com/tr-tr', everyH: 0,
    manual: {
      checked_at: '2026-12-15T00:00:00.000Z',
      note: 'Disney+ sitesi botlara kapalı (robots.txt); fiyat elle girildi, değişmiş olabilir',
      plans: [{ name: 'Reklamlı', price: 249.9 }, { name: 'Reklamsız', price: 449.9 }],
    },
  },
  {
    key: 'tod', url: 'https://www.tod.tv/', everyH: 0,
    manual: { checked_at: '2026-12-15T00:00:00.000Z', note: 'TOD sitesi bot isteklerini reddediyor; güncel paket fiyatı için resmi sayfaya bak', plans: [] },
  },
];

// Süresi dolan kaynaklar okunur; okunamayan ya da boş dönen kaynakta eski fiyat korunur.
export async function fetchOfficial(prev: Record<string, Official>, log: string[], now = new Date()): Promise<Record<string, Official>> {
  const out: Record<string, Official> = { ...prev };
  for (const s of OFFICIAL_SRC) {
    if (s.manual) {
      out[s.key] = { url: s.url, plans: s.manual.plans, checked_at: s.manual.checked_at, how: s.manual.plans.length ? 'manual' : 'none', note: s.manual.note };
      continue;
    }
    const old = prev[s.key];
    const age = old?.checked_at ? now.getTime() - Date.parse(old.checked_at) : Infinity;
    if (old?.plans?.length && age < s.everyH * 3_600_000) continue;
    try {
      const plans = s.parse!(await getHtml(s.fetch ?? s.url));
      if (plans.length) out[s.key] = { url: s.url, plans, checked_at: now.toISOString(), how: 'bot' };
      else log.push(`resmi fiyat ${s.key}: sayfada fiyat bulunamadı, eski değer kaldı`);
    } catch (e) {
      log.push(`resmi fiyat ${s.key}: ${(e as Error).message}`);
    }
  }
  return out;
}
