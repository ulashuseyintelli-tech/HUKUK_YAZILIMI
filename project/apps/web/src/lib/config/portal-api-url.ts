/**
 * CLIENT-CONFIG-P01 — Müvekkil Portal API base-URL çözümleyicisi.
 *
 * NEDEN: Portal'ın bildirim/mesaj/belge çağrıları `fetch("http://localhost:8080/...")`
 * biçiminde SABİT yazılmıştı — `NEXT_PUBLIC_API_URL` hiç okunmuyordu. Bu yüzden web ile
 * API'nin farklı origin'de çalıştığı HER dağıtımda (staging/production) bu üç yüzey
 * sessizce çalışmıyordu: istek kullanıcının kendi localhost'una gidiyor, `catch` blokları
 * hatayı yutuyordu.
 *
 * KAPSAM: Yalnız portal'ın bu görevde düzeltilen çağrı yerleri bu helper'ı kullanır.
 * Repo genelindeki diğer `NEXT_PUBLIC_API_URL || "http://localhost:8080"` kullanımları
 * (staff dashboard, lib/api.ts vb.) bu görevin kapsamı DIŞINDADIR ve DEĞİŞTİRİLMEMİŞTİR —
 * onlar env değişkenini zaten okuduğu için işlevsel olarak bozuk değildir.
 *
 * RUNTIME: Yalnız browser (client component) çağrıları için. Auth `Authorization: Bearer`
 * header'ı ile taşınır; cookie/`credentials: include` KULLANILMAZ (mevcut davranış korundu).
 * `NEXT_PUBLIC_*` sınıfı build-time inline edilir ve public'tir — bu değişkene ASLA secret
 * konulmamalıdır (bkz. `resolvePortalApiBaseUrl` içindeki doğrulama).
 *
 * FALLBACK SÖZLEŞMESİ (canonical emsal: lib/config/feature-flags.ts assertNoMockInProduction):
 *   development / test : `NEXT_PUBLIC_API_URL` yoksa açık `http://localhost:8080` fallback'i
 *                        YALNIZ BU CONFIG KATMANINDA uygulanır.
 *   production         : localhost fallback'i YOKTUR. Değişken hiç verilmemişse tarayıcıda AYNI ORIGIN;
 *                        geçersiz değerde ve sunucu tarafında `console.error` + `throw` (fail-fast).
 */

import { DEFAULT_API_BASE_URL } from "../api-base-url";

/** Yalnız http/https kabul edilir — `javascript:`/`data:` gibi şemalar reddedilir. */
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

/**
 * Ham env değerini doğrular ve sondaki `/` karakterlerini temizler.
 * Geçersizse (boş, parse edilemez, izin verilmeyen protokol) `null` döner.
 */
function normalizeBaseUrl(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return null;

  // Trailing slash normalizasyonu: "https://api.x/" ve "https://api.x" aynı sonucu verir.
  return trimmed.replace(/\/+$/, "");
}

/**
 * Portal API base URL'ini çözer.
 *
 * @throws Error production'da `NEXT_PUBLIC_API_URL` eksik/geçersizse (fail-fast — sessiz
 *         localhost fallback'i production'da YASAKTIR).
 */
export function resolvePortalApiBaseUrl(): string {
  const normalized = normalizeBaseUrl(process.env.NEXT_PUBLIC_API_URL);
  if (normalized) return normalized;

  // `NODE_ENV` doğrudan karşılaştırılır: üretim derlemesinde bu dal ve içindeki adres paketten düşer (R8-3).
  if (process.env.NODE_ENV !== "production") return DEFAULT_API_BASE_URL;

  // AYNI ORIGIN MODU (2026-09-21): production'da env yoksa ve kod TARAYICIDA çalışıyorsa taban
  // BOŞ döner; istekler `/api/...` olarak sayfanın kendi origin'ine gider ve kenar katmanı `/api`
  // yolunu API'ye yönlendirir. Bu SESSİZ localhost fallback'i DEĞİLDİR — localhost'a hiç gidilmez;
  // yönlendirme yoksa istek görünür biçimde başarısız olur. Alan adı derlemeye gömülmez.
  // Ölçülen gerekçe: canlı production derlemesinde env tanımsızdı ve bu fonksiyon her portal
  // çağrısında hata fırlatıyordu (giriş dâhil).
  // YALNIZ env HİÇ verilmemişse (undefined ya da tam boş dize). Verilmiş ama GEÇERSİZ bir değer
  // (boşluk, `javascript:`, protokolsüz host) yapılandırma hatasıdır ve aşağıda eskisi gibi fail-fast eder.
  const raw = process.env.NEXT_PUBLIC_API_URL;
  const notConfigured = raw === undefined || raw === "";
  if (notConfigured && typeof window !== "undefined") return "";

  const error = new Error(
    "[CONFIG] NEXT_PUBLIC_API_URL production'da tanımlı ve geçerli bir http(s) URL olmalıdır. " +
      "localhost fallback'i production'da uygulanmaz.",
  );
  console.error(error);
  throw error;
}

/**
 * Portal API endpoint'i için tam URL üretir.
 *
 * Base URL'de sondaki `/` olsa da olmasa da, path başında `/` olsa da olmasa da tek bir
 * `/` ile birleştirir (çift slash veya eksik slash üretmez). Path'teki query string ve
 * encoding olduğu gibi korunur.
 *
 * @example portalApiUrl("/api/portal/documents") -> "https://api.example.com/api/portal/documents"
 */
export function portalApiUrl(path: string): string {
  const base = resolvePortalApiBaseUrl();
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
}
