import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STORES } from './stores.ts';
import { getHtml, sleep, BlockedError } from './http.ts';
import { parseOutletList, parseDetail } from './parse.ts';
import { shortTitle } from './flash.ts';
import type { Availability } from './types.ts';
import * as cheerio from 'cheerio';

// Ürün sayfasındaki kendi görseli (og:image veya ana img).
function pageImage(html: string, base: string): string | null {
  const $ = cheerio.load(html);
  const src = $('meta[property="og:image"]').attr('content') || $('main img, .product img, img').first().attr('src');
  try { return src ? new URL(src, base).toString() : null; } catch { return null; }
}

// Outlet/teşhir taraması: kazıma yalnızca izinli mağazalarda, robots.txt'e uyarak.
// Gürgençler tarayıcı (Playwright) gerektirdiği için buradan atlanır.
export interface OutletItem {
  store: string; store_name: string; title: string; url: string; price: number | null;
  image_url: string | null; availability: Availability; cart_active: boolean; added_at?: string;
}

const here = dirname(fileURLToPath(import.meta.url));
const FILE = process.env.OUTLET_FILE ?? join(here, '..', 'docs', 'data', 'outlet.json');
const MAX_PAGES = 3;
const ENRICH_MAX = 120;

// Troy ürün sayfası: fiyat data-price, stok "Sepete Ekle" (aktif) / "Stok Tükendi" (tükendi) ile anlaşılır.
export function troyDetail(html: string): { price: number | null; availability: Availability; cartActive: boolean } {
  const pm = html.match(/data-price="([\d.]+(?:,\d+)?)"/);
  const price = pm ? Number(pm[1].replace(/\./g, '').replace(',', '.')) : null;
  const addBtn = html.match(/<button[^>]*data-js="btn-add-basket"[^>]*>/);
  if (addBtn && !/\bdisabled\b/.test(addBtn[0])) return { price: price || null, availability: 'IN_STOCK', cartActive: true };
  if (/Stok\s*T[üu]kendi/i.test(html)) return { price: price || null, availability: 'SOLD_OUT', cartActive: false };
  return { price: price || null, availability: 'UNKNOWN', cartActive: false };
}

async function readPrevious(): Promise<OutletItem[]> {
  try { return JSON.parse(await readFile(FILE, 'utf8')).products ?? []; } catch { return []; }
}

export async function runOutletScan(): Promise<string> {
  const previous = await readPrevious();
  const fresh: OutletItem[] = [];
  const failedStores = new Set<string>();
  const messages: string[] = [];

  for (const store of STORES) {
    if (store.render) { messages.push(`${store.name}: tarayıcı gerektiriyor, atlandı`); continue; }
    try {
      for (const base of store.outletUrls) {
        for (let page = 1; page <= MAX_PAGES; page++) {
          const param = store.pageParam ?? 'sayfa';
          const url = page === 1 ? base : `${base}${base.includes('?') ? '&' : '?'}${param}=${page}`;
          if (page > 1) await sleep(3000);
          const html = await getHtml(url);
          const items = parseOutletList(html, store).filter((l) => !/ikinci\s*el/i.test(l.name));
          if (items.length === 0) break;
          for (const l of items) {
            fresh.push({
              store: store.slug, store_name: store.name, title: shortTitle(l.name.replace(/^(outlet|teşhir)\s*[-–|]\s*/i, '')), url: l.url,
              price: l.price, image_url: l.imageUrl, availability: l.availability, cart_active: l.cartActive, added_at: new Date().toISOString(),
            });
          }
          const more = store.pageParam ? html.includes(`${store.pageParam}=${page + 1}"`) : /rel=["']next["']/.test(html);
          if (!more) break;
        }
      }
      messages.push(`${store.name}: tamam`);
    } catch (e) {
      failedStores.add(store.slug);
      messages.push(`${store.name}: ${(e as Error).message}`);
    }
    await sleep(3000);
  }

  // Stok durumu bilinmeyen ürünlerde ürün sayfasına bak (en fazla ENRICH_MAX, aralarda 3 sn).
  // Önceki taramadan bilinen görsel/stok bilgisini taşı; eksik görseli olanlar öncelikli.
  const prevByUrl = new Map(previous.map((p) => [p.url, p]));
  for (const p of fresh) {
    const old = prevByUrl.get(p.url);
    if (old?.added_at) p.added_at = old.added_at;
    if (old) { if (!p.image_url && old.image_url) p.image_url = old.image_url; if (p.availability === "UNKNOWN" && old.availability !== "UNKNOWN" && p.store !== "evofone") { p.availability = old.availability; p.cart_active = old.cart_active; } }
  }
  // Troy ürünleri her taramada yeniden kontrol edilir (fiyat ve stok anlık takip edilsin diye).
  const todo = [...fresh].sort((a, b) => Number(b.store === 'troy') - Number(a.store === 'troy') || Number(!!a.image_url) - Number(!!b.image_url));
  let enriched = 0;
  for (const p of todo) {
    if (enriched >= ENRICH_MAX) break;
    if (p.store !== 'troy' && p.availability !== "UNKNOWN" && p.image_url) continue;
    try {
      const html = await getHtml(p.url);
      const d = p.store === 'troy' ? troyDetail(html) : parseDetail(html);
      enriched++;
      if (!p.image_url) p.image_url = pageImage(html, p.url);
      // Evofone sayfalarında "Sepete Ekle" her üründe var; stok sinyali değil, bu yüzden güvenmiyoruz.
      if (d.availability && d.availability !== "UNKNOWN" && p.store !== "evofone") { p.availability = d.availability; p.cart_active = !!d.cartActive; }
      if (d.price != null) p.price = d.price;
    } catch (e) {
      if (e instanceof BlockedError) { messages.push("ürün sayfaları: engel algılandı, durduruldu"); break; }
      enriched++;
    }
    await sleep(3000);
  }
  if (enriched) messages.push(`${enriched} ürün sayfası kontrol edildi`);

  // Başarısız mağazanın eski verisi korunur; boş kalmasın.
  const keep = previous.filter((p) => failedStores.has(p.store) || !STORES.some((s) => s.slug === p.store && !s.render));
  const seen = new Set<string>();
  const products = [...fresh, ...keep].filter((p) => (seen.has(p.url) ? false : (seen.add(p.url), true)));

  await mkdir(dirname(FILE), { recursive: true });
  await writeFile(FILE, JSON.stringify({ updated_at: new Date().toISOString(), products }, null, 2), 'utf8');
  return `outlet: ${products.length} ürün · ${messages.join(' | ')}`;
}
