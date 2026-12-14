import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { getHtml, sleep } from './http.ts';
import { parsePrice } from './parse.ts';

// Anlık fırsat kaynakları: yakaladin, onual (aggregator) ve herkese açık Telegram kanalları.
// Amazon/Trendyol/N11/Hepsiburada burada YOK: kazıma kuralları ve bot koruması nedeniyle.
export interface FlashDeal {
  store: string; title: string; url: string; price: number | null;
  image_url: string | null; posted_at: string | null; source: string;
  coupon?: { code: string | null; text: string } | null;
  added_at: string;
  history?: { at: string; price: number }[];
}
export interface FlashCoupon {
  store: string; code: string | null; text: string; url: string | null; source: string; added_at: string;
}

const here = dirname(fileURLToPath(import.meta.url));
const FILE = process.env.FLASH_FILE ?? join(here, '..', 'data', 'flash.json');
const KEEP_MS = 3 * 86_400_000; // 3 günden eski fırsatlar listeden düşer

const abs = (href: string | undefined, base: string) => {
  try { return href ? new URL(href, base).toString() : null; } catch { return null; }
};

// Telegram gönderilerindeki süs karakterleri: kutu çizgileri (━), oklar, emoji, değişken seçiciler.
const DECOR = /[─-╿←-⇿☀-➿️‍]|\p{Extended_Pictographic}/gu;
export const hasWord = (s: string) => /[A-Za-zÇĞİÖŞÜçğıöşü]{3}/.test(s);

// Başlığı kısa ve öz tut: ayırıcıdan, parantezden, model/renk ekinden önceki kısmı al, en fazla ~55 karakter.
// Parantez içi (model kodu vb.) atılır; ama parantezden önceki kısım tek başına anlamsızsa
// ("iPad (8. nesil) için Smart Cover") parantez açılır, içerik korunur. Eskiden "iPad" diye kesiliyordu.
export function shortTitle(raw: string): string {
  let t = raw.replace(/[®™]/g, '').replace(DECOR, ' ').replace(/\s+/g, ' ').trim();
  const p = t.search(/[([]/);
  if (p >= 0) {
    const head = t.slice(0, p).trim();
    t = head.length >= 14 && head.includes(' ')
      ? t.replace(/\s*[([][^)\]]*[)\]]/g, ' ')
      : t.replace(/[()[\]]/g, ' ');
    t = t.replace(/\s+/g, ' ').trim();
  }
  const parts = t.split(/\s+[-–|]\s+|,\s|\s*\|\s*/).map((s) => s.replace(/[\s\-–|,:;]+$/, '').trim()).filter(Boolean);
  t = parts[0] ?? '';
  if (t.length < 10 && parts[1]) t = `${t} ${parts[1]}`;
  if (t.length > 55) {
    const cut = t.slice(0, 55);
    t = (cut.includes(' ') ? cut.slice(0, cut.lastIndexOf(' ')) : cut).trim() + '…';
  }
  return t;
}

// Kupon kodu ve metni: "ENERJİ150 Kodunu sepette kullanın", "300 tl indirim kuponunu kullanın", "KOD: ABC123"
export function extractCoupon(text: string): { code: string | null; text: string } | null {
  const codeMatch = text.match(/🔑\s*([A-ZÇĞİÖŞÜ0-9]{4,})/u)
    ?? text.match(/(?<![A-Za-zÇĞİÖŞÜçğıöşü0-9])([A-ZÇĞİÖŞÜ][A-ZÇĞİÖŞÜ0-9]{3,})\s+[Kk]od\w*/)
    ?? text.match(/\bkupon\s*kodu?[:\s]+([A-ZÇĞİÖŞÜ0-9]{4,})/i)
    ?? text.match(/\bkod[:\s]+([A-ZÇĞİÖŞÜ0-9]{4,})/i);
  const clean = (s: string) => s.split(/FIRSATA|👉|🛍|🔗|📣|📝|📲|💰|🏷|#|@|\s\|\s/)[0].replace(DECOR, ' ').replace(/\s+/g, ' ').trim();
  if (codeMatch) {
    // Kod sonrası koşul: "ENERJİ150 Kodunu sepette kullanın" → "sepette kullanın"
    const after = clean(text.slice(text.indexOf(codeMatch[0]) + codeMatch[0].length).replace(/^\s*kod(?:u|unu)?/i, '').replace(/\(kopyalamak için dokun\)/i, ''));
    return { code: codeMatch[1], text: after.slice(0, 60) || 'Kupon' };
  }
  const m = text.match(/(?:\S+\s+){0,3}\b(?:kupon|kod)\w*(?:\s+\S+){0,2}/i);
  if (!m) return null;
  return { code: null, text: clean(m[0]).replace(/^(?:tl|₺)\s+/i, '').slice(0, 70) || 'Kupon' };
}

export function parseYakaladin(html: string): FlashDeal[] {
  const $ = cheerio.load(html);
  const base = 'https://yakaladin.com/';
  const now = new Date().toISOString();
  const out: FlashDeal[] = [];
  $('article.deal-card').each((_, el) => {
    const c = $(el);
    const url = abs(c.find('a.deal-title-link').attr('href'), base);
    const title = shortTitle(c.find('a.deal-title-link').text());
    if (!url || !title) return;
    out.push({
      store: c.find('.deal-store').text().trim() || 'Bilinmiyor',
      title, url,
      price: parsePrice(c.find('.deal-price').text()),
      image_url: abs(c.find('img').attr('src'), base),
      posted_at: c.find('time.deal-time').attr('datetime') ?? null,
      source: 'yakaladin', added_at: now,
      coupon: null,
    });
  });
  return out;
}

export function parseOnual(html: string): FlashDeal[] {
  const $ = cheerio.load(html);
  const base = 'https://onual.com/';
  const now = new Date().toISOString();
  const out: FlashDeal[] = [];
  $('a.product-card').each((_, el) => {
    const c = $(el);
    const url = abs(c.attr('href')?.split('#')[0], base);
    const title = shortTitle(c.find('.product-title').text());
    if (!url || !title) return;
    out.push({
      store: c.find('.product-store-logo-badge').attr('title') || 'Bilinmiyor',
      title, url,
      price: parsePrice(c.find('.product-price').text()),
      image_url: abs(c.find('img.product-image').attr('src'), base),
      posted_at: null, // sitede göreli süre ("44 dakika önce") var, şimdilik tarih olarak tutmuyoruz
      source: 'onual', added_at: now,
      coupon: null,
    });
  });
  return out;
}

// Telegram herkese açık önizleme (t.me/s/kanal). Sadece genel kanallar çalışır.
export function parseTelegram(html: string, channel: string): { deals: FlashDeal[]; coupons: FlashCoupon[] } {
  const $ = cheerio.load(html);
  const now = new Date().toISOString();
  const deals: FlashDeal[] = [];
  const coupons: FlashCoupon[] = [];
  $('.tgme_widget_message_wrap').each((_, el) => {
    const msg = $(el);
    const body = msg.find('.tgme_widget_message_text');
    if (!body.length) return;
    body.find('br').replaceWith('\n');
    const lines = body.text().split('\n').map((l) => l.trim()).filter(Boolean);
    const text = lines.join(' ').replace(/\s+/g, ' ').trim();
    const link = body.find('a[href]').toArray()
      .map((a) => $(a).attr('href') ?? '')
      .find((h) => /^https?:\/\//.test(h) && !/t\.me\//.test(h))
      ?.replace(/&amp;/g, '&');
    const postedAt = msg.find('time').attr('datetime') ?? null;
    // Kanal gönderisinin kendi fotoğrafı (t.me önizlemesinde zaten açık)
    const photo = msg.find('.tgme_widget_message_photo_wrap').attr('style')?.match(/url\('([^']+)'\)/)?.[1] ?? null;
    const storeMatch = text.match(/\b(Amazon|Trendyol|Hepsiburada|N11|Teknosa|MediaMarkt|Decathlon|Vatan)\b/i);
    const store = storeMatch ? storeMatch[1].replace(/^./, (c) => c.toLocaleUpperCase('tr')) : channel;

    // Kupon duyurusu ("━━ 🎟️ İNDİRİM KUPONU 🎟️ ━━ / 💸 800 TL'ye 200 TL indirim / 🔑 KOD"): ürün değil, kupon listesine gider.
    // Aksi halde başlık "🎟️" ve fiyat sepet alt limiti (800 TL) olarak yanlış görünüyordu.
    const bold = body.find('b').first().text();
    const rawTitle = hasWord(bold) ? bold : lines.find((l) => hasWord(l.replace(DECOR, ''))) ?? text.slice(0, 90);
    // "800 TL'ye 200 TL" kalıbı başlıktaysa bu da bir kupon duyurusudur (amazonozel biçimi).
    const keyLine = lines.find((l) => /^🔑/u.test(l));
    if (/İNDİRİM KUPONU/iu.test(text) || /\d[\d.]*\s*TL['’]?ye\s+\d[\d.]*\s*TL/iu.test(rawTitle)) {
      const code = keyLine?.match(/([A-ZÇĞİÖŞÜ0-9]{4,})/u)?.[1] ?? extractCoupon(text)?.code ?? null;
      const desc = lines.find((l) => /^💸/u.test(l)) ?? (hasWord(rawTitle) && !/KUPONU/iu.test(rawTitle) ? rawTitle : null)
        ?? lines.find((l) => hasWord(l.replace(DECOR, '')) && !/KUPONU|GİT$/iu.test(l)) ?? 'İndirim kuponu';
      coupons.push({ store, code, text: desc.replace(DECOR, ' ').replace(/\s+/g, ' ').trim().slice(0, 120), url: link ?? null, source: `telegram:${channel}`, added_at: now });
      return;
    }

    const title = shortTitle(rawTitle);
    if (!hasWord(title)) return;
    const coupon = extractCoupon(text);

    if (link) {
      deals.push({
        store, title, url: link, price: parsePrice(text), image_url: photo,
        posted_at: postedAt, source: `telegram:${channel}`, added_at: now, coupon,
      });
    } else if (coupon) {
      coupons.push({ store, code: coupon.code, text: coupon.text, url: null, source: `telegram:${channel}`, added_at: now });
    }
  });
  return { deals, coupons };
}

const SOURCES = [
  { url: 'https://yakaladin.com/guncel-firsatlar.php', parse: (h: string) => ({ deals: parseYakaladin(h), coupons: [] as FlashCoupon[] }) },
  // Onual bulut sunucularını 403 ile engelliyor: GitHub'da her 5 dakikada boşuna istek atılmaz.
  // Onual verisi bilgisayardan src/onual-local.ts ile gelir (kurulduysa); önceki onual kayıtları burada korunur.
  { url: 'https://onual.com/', skipInCloud: true, parse: (h: string) => ({ deals: parseOnual(h), coupons: [] as FlashCoupon[] }) },
  { url: 'https://t.me/s/amazonozel', parse: (h: string) => parseTelegram(h, 'amazonozel') },
  { url: 'https://t.me/s/firsatz', parse: (h: string) => parseTelegram(h, 'firsatz') },
];

async function readExisting(): Promise<{ deals: FlashDeal[]; coupons: FlashCoupon[] }> {
  try {
    const raw = JSON.parse(await readFile(FILE, 'utf8'));
    return { deals: raw.deals ?? [], coupons: raw.coupons ?? [] };
  } catch { return { deals: [], coupons: [] }; }
}

export async function runFlashScan(): Promise<string> {
  const prev = await readExisting();
  const newDeals: FlashDeal[] = [];
  const newCoupons: FlashCoupon[] = [];
  const failed: string[] = [];
  const prevUrls = new Set(prev.deals.map((d) => d.url));
  const counts: string[] = [];
  for (const s of SOURCES as { url: string; skipInCloud?: boolean; parse: (h: string) => { deals: FlashDeal[]; coupons: FlashCoupon[] } }[]) {
    if (s.skipInCloud && process.env.GITHUB_ACTIONS === 'true') continue;
    try {
      const { deals, coupons } = s.parse(await getHtml(s.url));
      counts.push(`${new URL(s.url).host}=${deals.length}`);
      newDeals.push(...deals);
      newCoupons.push(...coupons);
    } catch (e) {
      failed.push(`${s.url}: ${(e as Error).message}`);
    }
    await sleep(3000);
  }
  const cutoff = Date.now() - KEEP_MS;
  const fresh = (iso: string | null | undefined) => !iso || Date.parse(iso) >= cutoff;
  // Aynı url tekrar gelirse yeni kaydı al, ama ilk görülme zamanını koru.
  const byUrl = new Map<string, FlashDeal>();
  // Eski sürümün başlıksız kaydettiği kupon duyuruları ("🎟️") listeden temizlenir; kupon olarak yeniden gelirler.
  const isCouponTitle = (t: string) => !hasWord(t) || /\d[\d.]*\s*TL['’]?ye\b/iu.test(t);
  for (const d of [...prev.deals.filter((x) => !isCouponTitle(x.title)), ...newDeals]) {
    const old = byUrl.get(d.url);
    // Fiyat geçmişi: sadece fiyat değiştiğinde yeni nokta eklenir. Geçmiş taramanın başladığı andan itibarendir.
    const hist = [...(old?.history ?? (d as FlashDeal).history ?? [])];
    if (d.price != null && (hist.length === 0 || hist[hist.length - 1].price !== d.price)) {
      hist.push({ at: new Date().toISOString(), price: d.price });
    }
    byUrl.set(d.url, { ...d, added_at: old?.added_at ?? d.added_at, history: hist.slice(-60) });
  }
  const deals = [...byUrl.values()].filter((d) => fresh(d.added_at)).sort((a, b) => b.added_at.localeCompare(a.added_at)).slice(0, 200);
  const cKey = (c: FlashCoupon) => `${c.store}|${c.code ?? c.text}`;
  const cMap = new Map<string, FlashCoupon>();
  for (const c of [...prev.coupons, ...newCoupons]) cMap.set(cKey(c), c);
  const coupons = [...cMap.values()].filter((c) => fresh(c.added_at)).slice(0, 100);

  await mkdir(dirname(FILE), { recursive: true });
  await writeFile(FILE, JSON.stringify({ updated_at: new Date().toISOString(), deals, coupons }, null, 2), 'utf8');
  const msg = `flash: ${deals.length} fırsat, ${coupons.length} kupon · kaynaklar: ${counts.join(', ')} · yeni: ${deals.filter((d) => !prevUrls.has(d.url)).length}${failed.length ? ` · hata: ${failed.join(' | ')}` : ''}`;
  return msg;
}
