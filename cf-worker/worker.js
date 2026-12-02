// Onual fırsatlarını her 5 dakikada bir Cloudflare Worker ile çeker ve GitHub'daki
// docs/data/flash.json dosyasına yazar. GitHub Actions'taki sunucu Onual tarafından
// engellendiği (HTTP 403) için bu iş Cloudflare üzerinde yapılır. Ücretsiz katmanda çalışır.
//
// Gerekli gizli anahtar (kendi bilgisayarında bir kez girilir, koda yazılmaz):
//   GITHUB_TOKEN = repo'ya "Contents: Read and write" yetkisi olan GitHub token'ı

const SRC = 'https://onual.com/';
const REPO = 'PolesTR00/indirimim';
const PATH = 'docs/data/flash.json';
const KEEP_MS = 3 * 86_400_000; // 3 günden eski fırsatlar listeden düşer (flash.ts ile aynı)
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(run(env));
  },
};

async function run(env) {
  const res = await fetch(SRC, { headers: { 'User-Agent': UA, 'Accept-Language': 'tr-TR,tr;q=0.9', Accept: 'text/html' } });
  if (!res.ok) throw new Error(`onual HTTP ${res.status}`);
  const fresh = await parseOnual(res);
  if (fresh.length === 0) throw new Error('onual: 0 ürün (sayfa değişmiş olabilir)');

  // Yarış durumunda (GitHub Actions aynı anda yazarsa) en fazla 3 kez dene.
  for (let attempt = 0; attempt < 3; attempt++) {
    const file = await gh(env, 'GET');
    if (file.status !== 200) throw new Error(`GitHub GET ${file.status}`);
    const meta = await file.json();
    const data = JSON.parse(decodeB64(meta.content));
    const deals = merge(data.deals ?? [], fresh);
    const body = JSON.stringify({ updated_at: new Date().toISOString(), deals, coupons: data.coupons ?? [] }, null, 2);
    const put = await gh(env, 'PUT', {
      message: 'onual güncellendi (cloudflare)',
      content: encodeB64(body),
      sha: meta.sha,
      branch: 'main',
    });
    if (put.status === 200 || put.status === 201) return `onual: ${fresh.length} ürün işlendi`;
    if (put.status !== 409) throw new Error(`GitHub PUT ${put.status}`);
  }
  throw new Error('GitHub: 3 denemede de yazılamadı');
}

// Onual kart yapısı: a.product-card > .product-title, .product-price, img.product-image, .product-store-logo-badge
async function parseOnual(res) {
  const items = [];
  let cur = null;
  const now = new Date().toISOString();
  const rw = new HTMLRewriter()
    .on('a.product-card', {
      element(el) {
        cur = { title: '', priceText: '', store: 'Bilinmiyor', image: null, url: abs(el.getAttribute('href')?.split('#')[0]) };
        items.push(cur);
        el.onEndTag(() => { cur = null; });
      },
    })
    .on('.product-title', { text(t) { if (cur) cur.title += t.text; } })
    .on('.product-price', { text(t) { if (cur) cur.priceText += t.text; } })
    .on('.product-store-logo-badge', { element(el) { if (cur) cur.store = el.getAttribute('title') || cur.store; } })
    .on('img.product-image', { element(el) { if (cur && !cur.image) cur.image = abs(el.getAttribute('src')); } });
  await rw.transform(res).arrayBuffer();

  return items
    .filter((c) => c.url && c.title.trim())
    .map((c) => ({
      store: c.store,
      title: shortTitle(c.title),
      url: c.url,
      price: parsePrice(c.priceText),
      image_url: c.image,
      posted_at: null,
      source: 'onual',
      added_at: now,
      coupon: null,
    }));
}

// Mevcut dosyayla birleştir: Onual'dan gelenler güncellenir, Onual'da artık olmayanlar kalkar,
// diğer kaynaklar olduğu gibi kalır. İlk görülme zamanı ve fiyat geçmişi korunur.
function merge(prevDeals, fresh) {
  const now = new Date().toISOString();
  const prevBy = new Map(prevDeals.map((d) => [d.url, d]));
  const others = prevDeals.filter((d) => d.source !== 'onual');
  const onual = fresh.map((f) => {
    const old = prevBy.get(f.url);
    const hist = [...(old?.history ?? [])];
    if (f.price != null && (hist.length === 0 || hist[hist.length - 1].price !== f.price)) hist.push({ at: now, price: f.price });
    return { ...f, added_at: old?.added_at ?? now, history: hist.slice(-60) };
  });
  const cutoff = Date.now() - KEEP_MS;
  return [...others, ...onual]
    .filter((d) => !d.added_at || Date.parse(d.added_at) >= cutoff)
    .sort((a, b) => String(b.added_at).localeCompare(String(a.added_at)))
    .slice(0, 200);
}

function parsePrice(text) {
  const m = String(text || '').match(/\d[\d.\s]*(?:,\d{1,2})?/);
  if (!m) return null;
  const n = Number(m[0].replace(/\s/g, '').replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function shortTitle(raw) {
  let t = raw.replace(/[®™]/g, '').replace(/\s+/g, ' ').trim();
  t = t.split(/\s+[-–|]\s+|\s*\(|\s*\[|,\s|\s*\|\s*/)[0].trim();
  if (t.length > 55) {
    const cut = t.slice(0, 55);
    t = (cut.includes(' ') ? cut.slice(0, cut.lastIndexOf(' ')) : cut).trim() + '…';
  }
  return t;
}

const abs = (href, base = SRC) => {
  try { return href ? new URL(href, base).toString() : null; } catch { return null; }
};

function gh(env, method, payload) {
  return fetch(`https://api.github.com/repos/${REPO}/contents/${PATH}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'indirimim-worker',
      ...(payload ? { 'Content-Type': 'application/json' } : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
}

function decodeB64(b64) {
  const bin = atob(b64.replace(/\n/g, ''));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function encodeB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
