import { runKeysScan } from './keys.ts';
import { runSalesScan } from './sales.ts';

// Oyun Pazarı (fiyatlar + indirim takvimi). Biri hata verirse diğeri yine çalışır.
// Abonelik Pazarı ayrı iştir: src/subs-once.ts (.github/workflows/subs.yml)
for (const job of [runSalesScan, runKeysScan]) {
  try { console.log(await job()); } catch (e) { console.error(`${job.name} hata:`, e); process.exitCode = 1; }
}
