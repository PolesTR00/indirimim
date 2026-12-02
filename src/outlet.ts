import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STORES } from './stores.ts';
import { getHtml, sleep } from './http.ts';
import { parseOutletList } from './parse.ts';
import { shortTitle } from './flash.ts';
import type { Availability } from './types.ts';

// Outlet/teşhir taraması: kazıma yalnızca izinli mağazalarda, robots.txt'e uyarak.
// Gürgençler tarayıcı (Playwright) gerektirdiği için buradan atlanır.
export interface OutletItem {
  store: string; store_name: string; title: string; url: string; price: number | null;
  image_url: string | null; availability: Availability; cart_active: boolean;
}

const here = dirname(fileURLToPath(import.meta.url));
const FILE = process.env.OUTLET_FILE ?? join(here, '..', 'docs', 'data', 'outlet.json');
const MAX_PAGES = 3;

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
          const url = page === 1 ? base : `${base}${base.includes('?') ? '&' : '?'}sayfa=${page}`;
          if (page > 1) await sleep(3000);
          const html = await getHtml(url);
          const items = parseOutletList(html, store).filter((l) => !/ikinci\s*el/i.test(l.name));
          if (items.length === 0) break;
          for (const l of items) {
            fresh.push({
              store: store.slug, store_name: store.name, title: shortTitle(l.name), url: l.url,
              price: l.price, image_url: l.imageUrl, availability: l.availability, cart_active: l.cartActive,
            });
          }
          if (!/rel=["']next["']/.test(html)) break;
        }
      }
      messages.push(`${store.name}: tamam`);
    } catch (e) {
      failedStores.add(store.slug);
      messages.push(`${store.name}: ${(e as Error).message}`);
    }
    await sleep(3000);
  }

  // Başarısız mağazanın eski verisi korunur; boş kalmasın.
  const keep = previous.filter((p) => failedStores.has(p.store) || !STORES.some((s) => s.slug === p.store && !s.render));
  const seen = new Set<string>();
  const products = [...fresh, ...keep].filter((p) => (seen.has(p.url) ? false : (seen.add(p.url), true)));

  await mkdir(dirname(FILE), { recursive: true });
  await writeFile(FILE, JSON.stringify({ updated_at: new Date().toISOString(), products }, null, 2), 'utf8');
  return `outlet: ${products.length} ürün · ${messages.join(' | ')}`;
}
