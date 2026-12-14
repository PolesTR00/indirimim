import { UA } from './http.ts';

// PlatPrices resmî API'si (https://platprices.com/developers).
// Site sayfaları botlara Cloudflare doğrulaması gösteriyor ve API şartları sayfaların taranmasını yasaklıyor;
// bu yüzden PlatPrices verisi yalnızca API anahtarıyla alınır. Anahtar yoksa PlatPrices adımları atlanır.
// Ücretsiz plan: ayda 1000 / günde 250 istek, 2 bölge, ticari olmayan kullanım, PlatPrices'a kaynak linki zorunlu.
export const PP_KEY = process.env.PLATPRICES_API_KEY?.trim() ?? '';
export const PP_REGION = (process.env.PLATPRICES_REGION ?? 'tr').toLowerCase();
// Kota için seyrek: varsayılan 3 saatte bir (fiyatlar + takvim ≈ günde 24 istek, ayda ≈ 750)
const PP_EVERY_MS = Number(process.env.PLATPRICES_EVERY_MIN ?? 180) * 60_000;

export const ppDue = (lastIso: string | null | undefined) =>
  PP_KEY !== '' && (!lastIso || Date.now() - Date.parse(lastIso) >= PP_EVERY_MS);

export async function ppApi<T = any>(path: string, params: Record<string, string | number> = {}): Promise<T> {
  if (!PP_KEY) throw new Error('PLATPRICES_API_KEY tanımlı değil');
  const u = new URL(`https://platprices.com/api/v2/${path}`);
  for (const [k, v] of Object.entries({ region: PP_REGION, ...params })) u.searchParams.set(k, String(v));
  const res = await fetch(u, {
    headers: { 'X-API-Key': PP_KEY, 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  const j: any = await res.json().catch(() => null);
  // Hata mesajında anahtar yer almaz; yalnızca durum ve API'nin hata kodu yazılır
  if (!res.ok || !j?.success) throw new Error(`PlatPrices API ${res.status} ${j?.error?.code ?? ''}`.trim());
  return j.data as T;
}

// API tarih alanları ISO metni ya da unix zaman damgası olabilir → YYYY-AA-GG
export function ppDay(v: unknown): string | null {
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? new Date(n < 1e12 ? n * 1000 : n).toISOString().slice(0, 10) : null;
}
