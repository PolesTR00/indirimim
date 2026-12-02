export type Availability = 'IN_STOCK' | 'SOLD_OUT' | 'UNKNOWN';

export interface Listing {
  store: string;
  externalId: string;
  url: string;
  name: string;
  price: number | null;
  imageUrl: string | null;
  modelCode: string | null;
  availability: Availability;
  cartActive: boolean;
}

export interface StoreConfig {
  slug: string;
  name: string;
  baseUrl: string;
  outletUrls: string[];
  // Sayfalama parametresi (ör. "p" → ?p=2). Verilmezse "sayfa" kullanılır.
  pageParam?: string;
  // Ürün detay linklerini ayırt eden kalıp (her mağaza için doğrulanmalı)
  productUrl: RegExp;
  // Kart tabanlı sayfalar için (JSON-LD yoksa) seçiciler
  cards?: { card: string; name: string; price: string; stock?: boolean };
  // JavaScript ile yüklenen sayfalar için tarayıcı (Playwright)
  render?: { waitFor?: string };
  // Sayfa içine gömülü JSON ile ürün listesi (ör. insider_object)
  embedded?: 'insider';
}
