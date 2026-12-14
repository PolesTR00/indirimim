import { runKeysScan } from './keys.ts';
import { runSalesScan } from './sales.ts';
import { runSubsScan } from './subs.ts';

// Oyun Pazarı (fiyatlar + indirim takvimi) ve Abonelik Pazarı. Biri hata verirse diğerleri yine çalışır.
for (const job of [runSalesScan, runKeysScan, runSubsScan]) {
  try { console.log(await job()); } catch (e) { console.error(`${job.name} hata:`, e); process.exitCode = 1; }
}
