import { runSubsScan } from './subs.ts';

// Yalnızca Abonelik Pazarı: ayrı iş olarak yarım saatte bir çalışır (.github/workflows/subs.yml)
console.log(await runSubsScan());
