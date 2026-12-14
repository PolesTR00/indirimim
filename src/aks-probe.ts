// GEÇİCİ keşif betiği: Allkeyshop'ta PlayStation/Xbox/Switch oyunlarının hangi sayfalarda listelendiğini bulmak için.
// Yalnızca okur, robots.txt'e ve istek aralığına uyar; sonuçları günlüğe yazar. Araştırma bitince silinecek.
import { getHtml, UA } from './http.ts';

const AKS = 'https://www.allkeyshop.com/blog/';
const GAP = 8000;
const out = (s: string) => console.log(s);

function jsonAfter(html: string, marker: string): any | null {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  const start = html.indexOf('{', i + marker.length);
  let depth = 0, inStr = false, esc = false;
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) { try { return JSON.parse(html.slice(start, j + 1)); } catch { return null; } }
  }
  return null;
}

function summarizePage(label: string, html: string) {
  const pre = jsonAfter(html, '"preloadData":');
  out(`\n=== ${label} (${html.length} bayt)`);
  if (pre) {
    for (const [k, v] of Object.entries<any>(pre)) {
      const items = v?.items ?? [];
      const plats: Record<string, number> = {};
      for (const it of items) plats[String(it.platform)] = (plats[String(it.platform)] || 0) + 1;
      out(`preload ${k}: ${items.length} öğe, toplam=${v?.total ?? v?.count ?? '?'} platform=${JSON.stringify(plats)} anahtarlar=${Object.keys(v || {}).join(',')}`);
      if (items[0]) out(`  örnek: ${JSON.stringify(items[0]).slice(0, 400)}`);
    }
  } else out('preloadData yok');
  const vars = [...html.matchAll(/(?:var|let|const)\s+([A-Za-z_]+)\s*=\s*[{[]/g)].map((m) => m[1]);
  out(`değişkenler: ${[...new Set(vars)].slice(0, 30).join(',')}`);
  const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => { try { return JSON.parse(m[1]); } catch { return null; } }).filter(Boolean);
  for (const d of ld) for (const x of (Array.isArray(d) ? d : d['@graph'] ?? [d])) {
    const n = x?.mainEntity?.itemListElement?.length ?? x?.itemListElement?.length;
    out(`ld ${x?.['@type']}${n != null ? ` liste=${n}` : ''}`);
  }
  const links = [...html.matchAll(/href="(https:\/\/www\.allkeyshop\.com\/blog\/[^"#?]+)"/g)].map((m) => m[1]);
  const prod = links.filter((l) => /\/buy-.*-compare-prices\/?$/.test(l));
  const bySuffix: Record<string, number> = {};
  for (const l of new Set(prod)) { const m = l.match(/-(pc|ps4|ps5|xbox-one|xbox-series|xbox-series-x|nintendo-switch|switch)-compare-prices/); bySuffix[m?.[1] ?? 'diğer'] = (bySuffix[m?.[1] ?? 'diğer'] || 0) + 1; }
  out(`ürün linkleri: ${new Set(prod).size} ${JSON.stringify(bySuffix)}`);
  const nav = [...new Set(links.filter((l) => /catalogue|category|\/(ps5|ps4|xbox|switch|nintendo|playstation)[^/]*\/?$|top-|best/i.test(l)))];
  out(`gezinme linkleri (${nav.length}): ${nav.slice(0, 60).join(' | ')}`);
  const api = [...new Set([...html.matchAll(/["'](\/?(?:blog\/)?wp-json\/[^"']+|https:\/\/[a-z.]*allkeyshop\.com\/[^"']*api[^"']*)["']/gi)].map((m) => m[1]))];
  out(`api izleri: ${api.slice(0, 20).join(' | ')}`);
}

async function main() {
  const robots = await (await fetch('https://www.allkeyshop.com/robots.txt', { headers: { 'User-Agent': UA } })).text();
  out('=== robots.txt\n' + robots.slice(0, 3000));

  const home = await getHtml(AKS, GAP);
  summarizePage('ana sayfa', home);

  // Sitemap dizini: ürün sitemap'lerinin adlarını göster
  const sm = [...robots.matchAll(/Sitemap:\s*(\S+)/gi)].map((m) => m[1]);
  for (const s of sm.slice(0, 3)) {
    try {
      const xml = await getHtml(s, GAP);
      const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
      out(`\n=== sitemap ${s}: ${locs.length} kayıt\n${locs.slice(0, 80).join('\n')}`);
    } catch (e) { out(`sitemap ${s}: ${(e as Error).message}`); }
  }

  const extra = (process.env.PROBE_URLS || '').split(/\s+/).filter(Boolean);
  const cands = [
    ...new Set([...home.matchAll(/href="(https:\/\/www\.allkeyshop\.com\/blog\/[^"#?]*(?:catalogue|category)[^"#?]*)"/g)].map((m) => m[1])),
  ].filter((u) => /ps5|ps4|playstation|xbox|switch|nintendo/i.test(u)).slice(0, 4);
  for (const u of [...extra, ...cands].slice(0, 8)) {
    try { summarizePage(u, await getHtml(u, GAP)); } catch (e) { out(`\n=== ${u}: ${(e as Error).message}`); }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
