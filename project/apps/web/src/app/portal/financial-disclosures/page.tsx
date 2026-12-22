"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Loader2, Receipt, History, RefreshCw, AlertTriangle, Info } from "lucide-react";
import { portalApiUrl } from "@/lib/config/portal-api-url";
import {
  PORTAL_TOKEN_STORAGE_KEY,
  handlePortalSessionRejection,
  newerPortalSessionToken,
} from "@/lib/portal-session";
import { formatPortalDisclosureAmount, portalDisclosureLineLabel } from "@/lib/portal-disclosure-format";

/**
 * CLIENT-P2-U03-TRACK-B-I06 — Müvekkil Finansal Bildirimleri.
 *
 * Canonical sözleşme: charter §35.7 / §35.14.
 *
 * §35.14 OWNER KARARI — İKİ AYRI YÜZEY: varsayılan sekme yalnız **güncel** bildirimleri
 * gösterir; düzeltme/reversal geçmişi AYRI "Bildirim Geçmişi" sekmesindedir. Tek birleşik
 * liste ÜRETİLMEZ ve iki yüzey birbirine karışmaz.
 *
 * Bu sayfa hiçbir finansal DEĞER TÜRETMEZ: toplam, oran, bakiye veya fark HESAPLAMAZ.
 * Server-authorized projeksiyonda ne geldiyse yalnız onu gösterir.
 *   CLIENT-VISIBLE DATA = ONLY SERVER-AUTHORIZED PROJECTION
 *
 * F09 R03 PR-5:
 *  - Kartta büro dosya numarası, Türkçe tutar yazımı (yeniden hesap yok), geri alma tarihi ve
 *    sürüm durumuna göre doğru gerekçe etiketi.
 *  - OKUMA HATASI "bildirim yok" gibi GÖSTERİLMEZ: her yüzeyin kendi hata durumu vardır.
 *    401 oturum reddidir (ortak kural: `lib/portal-session.ts`); yönlendirmeyi çerçeve yapar.
 *  - Geri alınmış ve yerine yenisi yayımlanmamış bildirim "Güncel" sekmesinde AÇIKLANIR
 *    (kart değil, tutarsız bilgi notu). Geri alınmış sürüm Güncel yüzeye TAŞINMAZ.
 */
type DisclosureLine = { type: string; amount: string };

type Disclosure = {
  disclosureId: string;
  version: number;
  fileNumber?: string | null;
  currency: string;
  totalCollected: string;
  clientNetAmount: string;
  lines: DisclosureLine[];
  approvedAt: string | null;
  notifiedAt: string | null;
  publishedAt: string | null;
  isCurrentEffective: boolean;
  supersedesDisclosureId: string | null;
  supersededByDisclosureId: string | null;
  isReversed: boolean;
  correctionReason: string | null;
  remittanceStatus: "PUBLISHED" | "CORRECTED" | "REVERSED";
  /** Yalnız liste yüzeylerinde gelir: geri alma anı. */
  reversedAt?: string | null;
  /** Yalnız liste yüzeylerinde gelir: kökün güncel sürümü hâlâ bu sürüm mü. */
  isCurrentVersion?: boolean;
};

/** Bir yüzeyin okuma sonucu. Hata, boş listeden AYRI bir durumdur. */
type SurfaceState = { failed: false; items: Disclosure[] } | { failed: true };
type SurfaceRead = SurfaceState | "SESSION";

// §35.16: sunum yalnız canonical string'i biçimlendirir; yeniden HESAP YAPMAZ. Satır etiketleri
// ve tutar yazımı `lib/portal-disclosure-format.ts` içindedir.

const statusLabels: Record<Disclosure["remittanceStatus"], string> = {
  PUBLISHED: "Yayınlandı",
  CORRECTED: "Düzeltildi",
  REVERSED: "Geri Alındı",
};

const statusColors: Record<Disclosure["remittanceStatus"], string> = {
  PUBLISHED: "bg-green-100 text-green-700",
  CORRECTED: "bg-amber-100 text-amber-700",
  REVERSED: "bg-red-100 text-red-700",
};

function formatDate(value: string | null): string {
  if (!value) return "—";
  return new Date(value).toLocaleDateString("tr-TR");
}

function DisclosureCard({ item }: { item: Disclosure }) {
  const reversed = item.remittanceStatus === "REVERSED";
  return (
    <div
      data-testid="disclosure-card"
      className="rounded-lg border border-gray-200 bg-white p-4 shadow-sm"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-gray-900">
            Tahsilat Bildirimi — v{item.version}
          </p>
          {item.fileNumber ? (
            <p className="text-xs text-gray-600">Büro dosya no: {item.fileNumber}</p>
          ) : null}
          <p className="text-xs text-gray-500">
            Yayın: {formatDate(item.publishedAt)} · Onay: {formatDate(item.approvedAt)}
          </p>
          {reversed ? (
            <p className="text-xs text-red-700">Geri alma: {formatDate(item.reversedAt ?? null)}</p>
          ) : null}
        </div>
        <span className={`rounded px-2 py-1 text-xs ${statusColors[item.remittanceStatus]}`}>
          {statusLabels[item.remittanceStatus]}
        </span>
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
        <div>
          <dt className="text-gray-500">Tahsil Edilen</dt>
          <dd className="font-medium text-gray-900">
            {formatPortalDisclosureAmount(item.totalCollected)} {item.currency}
          </dd>
        </div>
        <div>
          <dt className="text-gray-500">Size Ödenecek Net</dt>
          <dd className="font-medium text-gray-900">
            {formatPortalDisclosureAmount(item.clientNetAmount)} {item.currency}
          </dd>
        </div>
      </dl>

      <ul className="mt-3 divide-y divide-gray-100 border-t border-gray-100 pt-2 text-sm">
        {item.lines.map((line, index) => (
          <li key={`${item.disclosureId}-${index}`} className="flex justify-between py-1">
            <span className="text-gray-600">{portalDisclosureLineLabel(line.type)}</span>
            <span className="text-gray-900">
              {formatPortalDisclosureAmount(line.amount)} {item.currency}
            </span>
          </li>
        ))}
      </ul>

      {item.correctionReason ? (
        <p className="mt-3 rounded bg-amber-50 p-2 text-xs text-amber-800">
          {/* Geri alma, gerekçe alanına geri alma gerekçesini yazar; etiket sürüm durumuna göre seçilir. */}
          {reversed ? "Geri alma gerekçesi" : "Düzeltme gerekçesi"}: {item.correctionReason}
        </p>
      ) : null}
    </div>
  );
}

/** Yüzey okunamadığında gösterilen bant — boş durum metni DEĞİLDİR. */
function LoadErrorBand({
  message,
  retrying,
  onRetry,
}: {
  message: string;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
    >
      <span className="flex items-center gap-2">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        {message}
      </span>
      <button
        type="button"
        onClick={onRetry}
        disabled={retrying}
        className="flex shrink-0 items-center gap-1 rounded bg-red-100 px-2 py-1 text-red-800 hover:bg-red-200 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <RefreshCw className={`h-3 w-3 ${retrying ? "animate-spin" : ""}`} />
        {retrying ? "Deneniyor…" : "Tekrar dene"}
      </button>
    </div>
  );
}

const CURRENT_LOAD_ERROR = "Finansal bildirimler yüklenemedi.";
const HISTORY_LOAD_ERROR = "Bildirim geçmişi yüklenemedi.";

export default function PortalFinancialDisclosuresPage() {
  const [tab, setTab] = useState<"CURRENT" | "HISTORY">("CURRENT");
  const [current, setCurrent] = useState<SurfaceState>({ failed: false, items: [] });
  const [history, setHistory] = useState<SurfaceState>({ failed: false, items: [] });
  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);
  // 401: oturum reddedildi (ya da başka sekmede kapandı). Yönlendirmeyi portal çerçevesi yapar;
  // o ana kadar ne boş durum ne hata metni basılır.
  const [sessionEnded, setSessionEnded] = useState(false);

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const loadTokenRef = useRef(0);

  const load = useCallback(async (retried = false): Promise<void> => {
    const requestToken = ++loadTokenRef.current;
    const sentToken = localStorage.getItem(PORTAL_TOKEN_STORAGE_KEY);
    const headers = { Authorization: `Bearer ${sentToken}` };

    const readSurface = async (path: string): Promise<SurfaceRead> => {
      try {
        const res = await fetch(portalApiUrl(path), { headers });
        if (handlePortalSessionRejection({ status: res.status, sentToken }) !== "NOT_REJECTED") {
          return "SESSION";
        }
        // 403 / 404 / 5xx ve bozuk gövde "bildirim yok" DEĞİLDİR; hata gövdesi ekrana yazılmaz.
        if (!res.ok) return { failed: true };
        const body: unknown = await res.json();
        const items = (body as { items?: unknown } | null)?.items;
        return Array.isArray(items) ? { failed: false, items: items as Disclosure[] } : { failed: true };
      } catch {
        return { failed: true };
      }
    };

    // İki yüzey AYRI uçlardan gelir — istemcide birleştirilmez (§35.14).
    const [cur, his] = await Promise.all([
      readSurface("/api/portal/financial-disclosures"),
      readSurface("/api/portal/financial-disclosures/history"),
    ]);
    if (!isMountedRef.current || requestToken !== loadTokenRef.current) return; // bayat / unmount

    if (cur === "SESSION" || his === "SESSION") {
      // İstek gönderildikten sonra YENİ bir oturum açıldıysa okuma o oturumla bir kez yinelenir;
      // yoksa oturum bitmiştir.
      if (!retried && newerPortalSessionToken(sentToken)) {
        await load(true);
        return;
      }
      setSessionEnded(true);
      setLoading(false);
      return;
    }
    setCurrent(cur);
    setHistory(his);
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const retryLoad = useCallback(async () => {
    setRetrying(true);
    try {
      await load();
    } finally {
      if (isMountedRef.current) setRetrying(false);
    }
  }, [load]);

  if (loading || sessionEnded) {
    return (
      <div className="flex items-center justify-center py-16">
        <Loader2 className="h-6 w-6 animate-spin text-gray-400" />
      </div>
    );
  }

  const surface = tab === "CURRENT" ? current : history;
  const items = surface.failed ? [] : surface.items;
  // Geri alınmış ve yerine yenisi yayımlanmamış bildirimler: kökün güncel sürümü hâlâ geri
  // alınmış sürümdür. Karar yalnız sunucunun verdiği iki alandan okunur; tahmin yapılmaz.
  // İki yüzey ayrı isteklerle okunur; geri alma iki yanıt arasında işlenirse aynı sürüm Güncel
  // listesinde de ("Yayınlandı") bulunabilir. Bu tutarsız okumadır: aynı sürüm için hem kart hem
  // "geri alındı" notu basılmaz; sonraki okuma iki yüzeyi hizalar.
  const currentIds = new Set(current.failed ? [] : current.items.map((item) => item.disclosureId));
  const reversedWithoutReplacement = history.failed
    ? []
    : history.items.filter(
        (item) =>
          item.remittanceStatus === "REVERSED" &&
          item.isCurrentVersion === true &&
          !currentIds.has(item.disclosureId),
      );
  const showReversedNotices = tab === "CURRENT" && reversedWithoutReplacement.length > 0;
  // Güncel sekmesi geçmiş okunamadığında "bildirim yok" diyemez: geri alınmış bildirim olabilir.
  const historyUnknownOnCurrent = tab === "CURRENT" && history.failed;

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold text-gray-900">Finansal Bildirimler</h1>

      <div className="flex gap-2 border-b border-gray-200">
        <button
          type="button"
          data-testid="tab-current"
          onClick={() => setTab("CURRENT")}
          className={`flex items-center gap-2 px-3 py-2 text-sm ${
            tab === "CURRENT" ? "border-b-2 border-blue-600 text-blue-700" : "text-gray-500"
          }`}
        >
          <Receipt className="h-4 w-4" /> Güncel
        </button>
        <button
          type="button"
          data-testid="tab-history"
          onClick={() => setTab("HISTORY")}
          className={`flex items-center gap-2 px-3 py-2 text-sm ${
            tab === "HISTORY" ? "border-b-2 border-blue-600 text-blue-700" : "text-gray-500"
          }`}
        >
          <History className="h-4 w-4" /> Bildirim Geçmişi
        </button>
      </div>

      {surface.failed ? (
        <LoadErrorBand
          message={tab === "CURRENT" ? CURRENT_LOAD_ERROR : HISTORY_LOAD_ERROR}
          retrying={retrying}
          onRetry={retryLoad}
        />
      ) : null}

      {historyUnknownOnCurrent && !surface.failed ? (
        <LoadErrorBand
          message={`${HISTORY_LOAD_ERROR} Geri alınmış bir bildirim olup olmadığı şu an gösterilemiyor.`}
          retrying={retrying}
          onRetry={retryLoad}
        />
      ) : null}

      {showReversedNotices
        ? reversedWithoutReplacement.map((item) => (
            <div
              key={item.disclosureId}
              data-testid="reversed-notice"
              className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
            >
              <Info className="mt-0.5 h-4 w-4 shrink-0" />
              <p>
                {item.fileNumber ? `${item.fileNumber} sayılı dosyaya ait ` : ""}
                {formatDate(item.publishedAt)} tarihli bildirim {formatDate(item.reversedAt ?? null)}{" "}
                tarihinde geri alındı. Yerine henüz yeni bildirim yayımlanmadı. Ayrıntı için Bildirim
                Geçmişi sekmesine bakabilirsiniz.
              </p>
            </div>
          ))
        : null}

      {surface.failed ? null : items.length === 0 ? (
        showReversedNotices || historyUnknownOnCurrent ? null : (
          <p data-testid="empty-state" className="py-8 text-center text-sm text-gray-500">
            {tab === "CURRENT"
              ? "Henüz yayınlanmış bir finansal bildirim yok."
              : "Düzeltme veya geri alma kaydı yok."}
          </p>
        )
      ) : (
        <div data-testid={tab === "CURRENT" ? "surface-current" : "surface-history"} className="space-y-3">
          {items.map((item) => (
            <DisclosureCard key={item.disclosureId} item={item} />
          ))}
        </div>
      )}
    </div>
  );
}
