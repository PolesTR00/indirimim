import * as cheerio from 'cheerio';
import type { Availability, Listing, StoreConfig } from './types.ts';

type AnyNode = Record<string, any>;
type Doc = cheerio.CheerioAPI;

export function parsePrice(text: string): number | null {
  // "12.999,00 TL" ve "1299 TL" biçimlerini destekler
  const t = text.replace(/\s+/g, ' ');
  // "₺2.499,00" (sembol önce) ve "12.999,00 TL" (sembol sonra) biçimleri
  const m = t.match(/(?:TL|₺)\s*(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?)/)
    ?? t.match(/(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?)\s*(?:TL|₺)/);
  if (!m) return null;
  const n = Number(m[1].replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function extractId(url: string): string {
  const all = [...url.matchAll(/\d{4,}/g)];
  return all.length ? all[all.length - 1][0] : url;
}

export function mapAvailability(v?: string): Availability {
  if (!v) return 'UNKNOWN';
  if (/InStock|LimitedAvailability|OnlineOnly/i.test(v)) return 'IN_STOCK';
  if (/OutOfStock|SoldOut|Discontinued/i.test(v)) return 'SOLD_OUT';
  return 'UNKNOWN';
}

// schema.org Product verisi (JSON-LD). Çoğu e-ticaret sitesi stok bilgisini burada tutar.
function jsonLdProducts($: Doc): AnyNode[] {
  const found: AnyNode[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    const o = node as AnyNode;
    if (o['@graph']) visit(o['@graph']);
    if (o.itemListElement) visit([o.itemListElement].flat().map((e: AnyNode) => e?.item ?? e));
    if ([o['@type']].flat().join(' ').includes('Product')) found.push(o);
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try { visit(JSON.parse($(el).contents().text())); } catch { /* bozuk JSON-LD atlanır */ }
  });
  return found;
}

function fromJsonLd(p: AnyNode): Partial<Listing> {
  const offer = [p.offers].flat().find(Boolean) ?? {};
  const availability = mapAvailability(offer.availability);
  const price = Number(offer.price ?? offer.lowPrice);
  const img = [p.image].flat()[0];
  return {
    name: typeof p.name === 'string' ? p.name.trim() : undefined,
    url: typeof (p.url ?? offer.url) === 'string' ? (p.url ?? offer.url) : undefined,
    imageUrl: typeof img === 'string' ? img : (img?.url ?? null),
    modelCode: p.mpn ?? p.model ?? p.sku ?? null,
    price: Number.isFinite(price) && price > 0 ? price : null,
    availability,
    cartActive: availability === 'IN_STOCK',
  };
}

// "Sepete Ekle" butonu aktif mi? Buton var, devre dışı değil ve metinde tükendi yok.
function buttonState($: Doc, scope: cheerio.Cheerio<any>, text: string) {
  const soldOut = /tükendi|stokta yok|temin edilemiyor/i.test(text);
  const btn = scope.find('button, a').filter((_, el) => /sepete\s*ekle/i.test($(el).text()));
  const enabled = btn.toArray().some((el) => {
    const b = $(el);
    return !b.is('[disabled]') && b.attr('aria-disabled') !== 'true' && !/disabled/i.test(b.attr('class') ?? '');
  });
  const cartActive = enabled && !soldOut;
  const availability: Availability = cartActive ? 'IN_STOCK' : soldOut ? 'SOLD_OUT' : 'UNKNOWN';
  return { cartActive, availability };
}

// Gürgençler gibi sayfalar ürün verisini window.insider_object.listing içinde JSON olarak taşır.
export function parseInsider(html: string, cfg: StoreConfig): Listing[] {
  const m = html.match(/window\.insider_object\.listing\s*=\s*(\{[\s\S]*?\});/);
  if (!m) return [];
  let items: AnyNode[] = [];
  try { items = JSON.parse(m[1]).items ?? []; } catch { return []; }
  return items.map((x): Listing => {
    const sale = Number(x.unit_sale_price);
    const list = Number(x.unit_price);
    const inStock = Number(x.stock) > 0;
    return {
      store: cfg.slug,
      externalId: String(x.id),
      url: new URL(x.url, cfg.baseUrl).toString(),
      name: String(x.name).trim(),
      price: sale > 0 ? sale : (list > 0 ? list : null),
      imageUrl: x.product_image_url ?? null,
      modelCode: null,
      availability: inStock ? 'IN_STOCK' : 'SOLD_OUT',
      cartActive: inStock,
    };
  });
}

export function parseOutletList(html: string, cfg: StoreConfig): Listing[] {
  if (cfg.embedded === 'insider') return parseInsider(html, cfg);
  const $ = cheerio.load(html);
  const byUrl = new Map<string, Listing>();

  for (const p of jsonLdProducts($)) {
    const d = fromJsonLd(p);
    if (!d.url || !d.name) continue;
    const url = new URL(d.url, cfg.baseUrl).toString();
    byUrl.set(url, {
      store: cfg.slug, externalId: extractId(url), url, name: d.name,
      price: d.price ?? null, imageUrl: d.imageUrl ?? null, modelCode: d.modelCode ?? null,
      availability: d.availability ?? 'UNKNOWN', cartActive: d.cartActive ?? false,
    });
  }

  if (cfg.cards) {
    const c = cfg.cards;
    $(c.card).each((_, el) => {
      const card = $(el);
      const link = card.is('a') ? card : card.find('a[href]').first();
      const href = link.attr('href');
      if (!href) return;
      const url = new URL(href, cfg.baseUrl).toString();
      const name = (card.find(c.name).first().text() || link.attr('title') || link.attr('aria-label') || '')
        .replace(/\s+/g, ' ').trim();
      if (!name || byUrl.has(url)) return;
      const priceNode = card.find(c.price);
      const ins = priceNode.find('ins');
      const cls = card.attr('class') ?? '';
      // Buton metni öncelikli: "Sepete Ekle" → IN_STOCK, "Stok Tükenmiş" → SOLD_OUT (Ecovacs gibi siteler).
      // Yalnızca Ecovacs'a özgü sınıflar: Evofone'da her kartta "Sepete Ekle" var, stok bilgisi değil.
      const btnText = card.find('a.addSptBt, a.dontStokBt').text().replace(/\s+/g, ' ');
      const availability: Availability = /Stok\s*T[üu]ken/i.test(btnText) ? 'SOLD_OUT'
        : /Sepete\s*Ekle/i.test(btnText) ? 'IN_STOCK'
        : !c.stock ? 'UNKNOWN'
        : /\binstock\b/.test(cls) ? 'IN_STOCK'
        : /outofstock/.test(cls) ? 'SOLD_OUT' : 'UNKNOWN';
      byUrl.set(url, {
        store: cfg.slug, externalId: extractId(url), url, name,
        price: parsePrice((ins.length ? ins : priceNode).first().text()),
        imageUrl: card.find('img').first().attr('src') ?? null,
        modelCode: null, availability, cartActive: availability === 'IN_STOCK',
      });
    });
  }

  // JSON-LD yoksa: ürün linki kalıbına uyan kartları HTML'den oku
  $('a[href]').each((_, a) => {
    const url = new URL($(a).attr('href') ?? '', cfg.baseUrl).toString();
    if (!cfg.productUrl.test(url) || byUrl.has(url)) return;
    const card = $(a).closest('article, li, [class*="product"], [class*="card"]');
    const scope = card.length ? card : $(a).parent();
    const text = scope.text().replace(/\s+/g, ' ');
    const name = ($(a).attr('title') || $(a).text() || scope.find('h2, h3').first().text()).replace(/\s+/g, ' ').trim();
    if (name.length < 3) return;
    byUrl.set(url, {
      store: cfg.slug, externalId: extractId(url), url, name,
      price: parsePrice(text), imageUrl: scope.find('img').first().attr('src') ?? null,
      modelCode: null, ...buttonState($, scope, text),
    });
  });

  return [...byUrl.values()];
}

export function parseDetail(html: string): Partial<Listing> {
  const $ = cheerio.load(html);
  const p = jsonLdProducts($)[0];
  if (p) {
    const d = fromJsonLd(p);
    if (d.availability !== 'UNKNOWN') return d;
  }
  const scope = $('main, [class*="product-detail"], [class*="pdp"]').first();
  const root = scope.length ? scope : $('body');
  const text = root.text().replace(/\s+/g, ' ');
  return { price: parsePrice(text), ...buttonState($, root, text) };
}
