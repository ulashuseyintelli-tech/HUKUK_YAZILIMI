// AYNI ORIGIN /api (app/api/[[...path]]/route.ts): iç API hedefi ÇALIŞMA ANINDA okunur. `next start` ve `next dev`
// bu dosyayı açılışta yükler; varsayılan yalnız burada durur, derleme çıktısına (.next) yazılmaz (owner kararı R8-3).
process.env.API_INTERNAL_URL = (process.env.API_INTERNAL_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  transpilePackages: ["@hukuk/ui", "@hukuk/types"],
  
  // Performans optimizasyonları
  poweredByHeader: false,
  compress: true,
  
  // C37 — release koku runtime icin SALT-OKUNURDUR.
  // `next start` image optimizer'i optimize edilmis goruntuleri
  // `<distDir>/cache/images` altina, yani release kokunun ICINE yazar.
  // `unoptimized: true` bu yuzeyi yapisal olarak kapatir (endpoint donusum
  // yapmaz, cache dizini hic olusmaz). Islevsel kayip yok: uygulama kodunda
  // `next/image` kullanimi olculdu = 0.
  images: {
    unoptimized: true,
  },
  
  // Bundle optimizasyonu
  experimental: {
    optimizePackageImports: ['lucide-react', '@hukuk/ui'],
    // C37: Next 15 önceden üretilmiş sayfayı ilk istekte `.next/server/route-cache` altına kopyalar; sürüm köküne yazılmasın.
    isrFlushToDisk: false,
  },
};

module.exports = nextConfig;
