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

// Sitemap: kayıt sayısı ve ürün adresinin platform ekine göre dağılımı
function summarizeSitemap(label: string, xml: string) {
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  const by: Record<string, number> = {};
  const ex: Record<string, string> = {};
  for (const l of locs) {
    const m = l.match(/-(pc|ps4|ps5|xbox-one|xbox-series-x|xbox-series|xbox-360|nintendo-switch-2|nintendo-switch|switch-2|switch|ps3)-(?:compare|cd-key)/);
    const k = m?.[1] ?? (/-cd-key-compare|-key-compare/.test(l) ? 'pc(cd-key)' : 'diğer');
    by[k] = (by[k] || 0) + 1;
    if (!ex[k]) ex[k] = l;
  }
  out(`\n=== sitemap ${label}: ${locs.length} kayıt ${JSON.stringify(by)}`);
  for (const [k, v] of Object.entries(ex)) out(`  ${k}: ${v}`);
  const mods = [...xml.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]).sort();
  if (mods.length) out(`  lastmod aralığı: ${mods[0]} → ${mods[mods.length - 1]}`);
}

// Sayfadaki büyük gömülü veri bloklarını ve içlerindeki ürün sayısını göster
function embedded(html: string) {
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.length > 3000);
  for (const s of scripts.slice(0, 12)) {
    const head = s.trim().slice(0, 140).replace(/\s+/g, ' ');
    const urls = (s.match(/compare-prices/g) || []).length;
    const plats = [...new Set((s.match(/"platform":"[^"]+"/g) || []))].slice(0, 8).join(' ');
    out(`  script ${s.length} bayt, compare-prices=${urls} ${plats} :: ${head}`);
  }
}

// cataloginitjs ağacı: anahtarlar, dizi uzunlukları; ürün listesine benzeyen ilk diziden bir örnek
function tree(v: any, path: string, depth: number, lines: string[]) {
  if (lines.length > 80) return;
  if (Array.isArray(v)) {
    lines.push(`${path}: dizi[${v.length}]${v.length && typeof v[0] !== 'object' ? ' ' + JSON.stringify(v.slice(0, 4)).slice(0, 120) : ''}`);
    if (v.length && typeof v[0] === 'object' && depth > 0) tree(v[0], path + '[0]', depth - 1, lines);
  } else if (v && typeof v === 'object') {
    const ks = Object.keys(v);
    lines.push(`${path}: {${ks.slice(0, 25).join(',')}${ks.length > 25 ? ',…' + ks.length : ''}}`);
    if (depth > 0) for (const k of ks.slice(0, 25)) if (v[k] && typeof v[k] === 'object') tree(v[k], `${path}.${k}`, depth - 1, lines);
  }
}
function catInit(html: string) {
  const ci = jsonAfter(html, 'var cataloginitjs =');
  if (!ci) { out('  cataloginitjs okunamadı'); return; }
  const lines: string[] = [];
  tree(ci, 'ci', 4, lines);
  for (const l of lines) out('  ' + l.slice(0, 300));
  // compare-prices içeren ilk nesneyi bul ve göster
  const s = JSON.stringify(ci);
  const i = s.indexOf('compare-prices');
  if (i > 0) out('  örnek bölge: ' + s.slice(Math.max(0, i - 700), i + 900));
  const totals = [...s.matchAll(/"(total[A-Za-z_]*|nb_?[a-z_]*|count|found|pages?|per_page)":\s*(\d+)/gi)].slice(0, 12).map((m) => `${m[1]}=${m[2]}`);
  out('  sayaçlar: ' + totals.join(' '));
  const firstIds = [...s.matchAll(/"link":"([^"]+compare-prices[^"]*)"/g)].slice(0, 5).map((m) => m[1].replace(/\\\//g, '/'));
  out('  ilk ürünler: ' + firstIds.join(' | '));
  const cq = ci.appData?.cachedQueries || {};
  for (const [q, v] of Object.entries<any>(cq).slice(0, 4)) {
    const lines2: string[] = [];
    tree(v, 'cq', 3, lines2);
    out(`  sorgu: ${q.replace(/&fields=.*/, '')} (${JSON.stringify(v).length} bayt)`);
    for (const l of lines2.slice(0, 25)) out('    ' + l.slice(0, 300));
  }
  const firstQ: any = Object.values(cq)[0];
  const arr = firstQ && (Object.values(firstQ).find((x: any) => Array.isArray(x) && x.length && x[0]?.link) as any[]
    || Object.values(firstQ?.data || {}).find((x: any) => Array.isArray(x)) as any[]);
  if (arr?.[0]) out('  ilk ürün: ' + JSON.stringify(arr[0]).slice(0, 3000));
  const presets = (ci.appData?.presets || []).filter((p: any) => /ps4|ps5|playstation|xbox|switch|nintendo/i.test(p.path || ''));
  out(`  platform önayarları (${presets.length}): ` + presets.slice(0, 60).map((p: any) => `${p.path}[${p.mode}|${p.listable}|${JSON.stringify(p.filters).slice(0, 90)}]`).join(' ; '));
}

async function main() {
  const robots = await (await fetch('https://www.allkeyshop.com/robots.txt', { headers: { 'User-Agent': UA } })).text();
  const extraOnly = (process.env.PROBE_URLS || '').split(/\s+/).filter(Boolean);
  if (extraOnly.length) {
    for (const u of extraOnly) {
      try {
        const body = await getHtml(u, GAP);
        if (/\.xml$/.test(u)) summarizeSitemap(u, body);
        else if (/\.txt$|\/api\//.test(u)) out(`\n=== ${u} (${body.length} bayt)\n${body.slice(0, 2500)}`);
        else { summarizePage(u, body); embedded(body); if (body.includes('var cataloginitjs')) catInit(body); }
      } catch (e) { out(`\n=== ${u}: ${(e as Error).message}`); }
    }
    return;
  }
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
