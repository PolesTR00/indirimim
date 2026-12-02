import type { StoreConfig } from './types.ts';

// Outlet/teşhir kategori sayfaları. Troy ve Amazon sonraki aşamada eklenecek.
export const STORES: StoreConfig[] = [
  {
    slug: 'mediamarkt',
    name: 'MediaMarkt',
    baseUrl: 'https://www.mediamarkt.com.tr',
    outletUrls: ['https://www.mediamarkt.com.tr/tr/category/outlet-753011.html'],
    productUrl: /\/tr\/product\/.+-\d+\.html/,
  },
  {
    slug: 'pt',
    name: 'PT Teknoloji',
    baseUrl: 'https://www.pt.com.tr',
    outletUrls: ['https://www.pt.com.tr/outlet'],
    productUrl: /\/[^/?#]+-p-?\d+|\/urun\//,
    cards: { card: 'div.product.type-product', name: '.product-title, .woocommerce-loop-product__title, h2, h3', price: '.price', stock: true },
  },
  {
    slug: 'gurgencler',
    name: 'Gürgençler',
    baseUrl: 'https://www.gurgencler.com.tr',
    outletUrls: ['https://www.gurgencler.com.tr/teklifler-firsatlar/outlet-urunler'],
    productUrl: /\/urun\//,
    // Ürünler JS ile yüklendiği için tarayıcıyla açılır. Bekleme seçicisi DUMP çıktısına göre girilecek.
    embedded: 'insider',
  },
  {
    // Troy eStore outlet. Sunucuda hazır HTML geliyor (tarayıcı gerekmez). Sayfalama ?p=2 ile.
    slug: 'troy',
    name: 'Troy eStore',
    baseUrl: 'https://www.troyestore.com',
    outletUrls: ['https://www.troyestore.com/outlet'],
    pageParam: 'p',
    productUrl: /troyestore\.com\/[^/?#]+_\d+$/,
    cards: { card: 'div.product-card', name: '.detail-title', price: '.new-price' },
  },
  {
    // Xiaomi/Midea/Petkit vb. resmi distribütör. Ticimax altyapısı. Stok seçicisi ham HTML ile doğrulanmadı.
    slug: 'evofone',
    name: 'Evofone',
    baseUrl: 'https://evofone.com',
    outletUrls: ['https://evofone.com/outlet'],
    productUrl: /evofone\.com\/[^/?#]+-outlet\d*$/,
    cards: { card: 'div.productItem', name: '.productName a', price: '.productPrice .discountPriceSpan, .productPrice span' },
  },
  {
    // Ecovacs resmi Türkiye. Entegra altyapısı. Stok seçicisi ham HTML ile doğrulanmadı.
    slug: 'ecovacs',
    name: 'Ecovacs',
    baseUrl: 'https://www.ecovacsturkiye.shop',
    outletUrls: ['https://www.ecovacsturkiye.shop/outlet'],
    productUrl: /\/ecovacs-outlet-[^/?#]+-\d+$/,
    cards: { card: 'div.productBox', name: '.item-product-name', price: '.item-product-priceSale, .item-product-price' },
  },
];
