// Yalnızca Onual'ı bilgisayardan çeker ve docs/data/flash.json'a işler. Diğer kaynaklara dokunmaz.
// Çalıştırma: bilgisayarda ayrı bir klonda (bkz. README), `node src/onual-local.ts`
// Her 5 dakikada bir Görev Zamanlayıcı ile çalıştırılır. Onual, bulut sunucularını engellediği için gerekli.
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { getHtml } from './http.ts';
import { parseOnual } from './flash.ts';

const FILE = 'docs/data/flash.json';
const KEEP_MS = 3 * 86_400_000; // flash.ts ile aynı: 3 günden eski fırsatlar düşer

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function writeOnual(): Promise<void> {
  const fresh = parseOnual(await getHtml('https://onual.com/'));
  if (fresh.length === 0) throw new Error('onual: 0 ürün (sayfa değişmiş olabilir)');

  const raw = JSON.parse(await readFile(FILE, 'utf8'));
  const prev: any[] = raw.deals ?? [];
  const prevBy = new Map(prev.map((d) => [d.url, d]));
  const others = prev.filter((d) => d.source !== 'onual');
  const now = new Date().toISOString();

  const onual = fresh.map((f: any) => {
    const old = prevBy.get(f.url);
    const hist: any[] = [...(old?.history ?? [])];
    if (f.price != null && (hist.length === 0 || hist[hist.length - 1].price !== f.price)) hist.push({ at: now, price: f.price });
    return { ...f, added_at: old?.added_at ?? now, history: hist.slice(-60) };
  });

  const cutoff = Date.now() - KEEP_MS;
  const deals = [...others, ...onual]
    .filter((d) => !d.added_at || Date.parse(d.added_at) >= cutoff)
    .sort((a, b) => String(b.added_at).localeCompare(String(a.added_at)))
    .slice(0, 200);

  await writeFile(FILE, JSON.stringify({ updated_at: now, deals, coupons: raw.coupons ?? [] }, null, 2), 'utf8');
  console.log(`onual: ${fresh.length} ürün işlendi`);
}

function hasChanges(): boolean {
  try { git('diff', '--cached', '--quiet', '--', FILE); return false; } catch { return true; }
}

// Her turda en güncel halden başla. Çakışma olursa bu klon sadece bota ait olduğu için sıfırlamak güvenli.
for (let attempt = 1; attempt <= 3; attempt++) {
  git('pull', '-q', '--rebase');
  await writeOnual();
  git('add', FILE);
  if (!hasChanges()) { console.log('onual: değişiklik yok'); break; }
  git('-c', 'user.name=indirimim-bot', '-c', 'user.email=indirimim-bot@users.noreply.github.com', 'commit', '-q', '-m', 'onual güncellendi (yerel)');
  try {
    git('push', '-q', 'origin', 'HEAD');
    console.log('onual: GitHub\'a gönderildi');
    break;
  } catch {
    console.log(`deneme ${attempt}: gönderilemedi, yeniden denenecek`);
    git('reset', '-q', '--hard', 'origin/main');
  }
}
