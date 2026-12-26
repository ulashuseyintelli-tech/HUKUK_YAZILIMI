"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import {
  api,
  IntakeSubmissionDetail,
  IntakeSubmissionField,
  IntakeFieldCategory,
  IntakeSubmissionStatus,
  IntakeFieldReviewStatus,
} from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import {
  bulkReviewIntakeFieldsExpecting,
  commonIntakeReviewStatus,
  getIntakeReviewCapability,
  INTAKE_REVIEW_NOTE_MAX_LENGTH,
  readIntakeBulkResult,
  reviewIntakeFieldExpecting,
  type IntakeExpectedReviewStatus,
} from "@/lib/intake-api";

/**
 * Müvekkil Bilgi Formu — Gönderim İncelemesi (Faz 4.7 PR-C1) — personel/JWT.
 *
 * ⛔ REVIEW-ONLY. Bu ekran KANONİĞE YAZMAZ: yalnız claim + alan onay/ret + toplu +
 * gönderim reddi. Promote (kanoniğe aktarım) AYRI bir iştir (C2) ve bu ekranda
 * BİLİNÇLİ OLARAK YOKTUR — review ile promote sert ayrıdır.
 */

const CATEGORY_LABELS: Record<IntakeFieldCategory, string> = {
  INCOME_SOURCE: "Gelir Kaynağı",
  COMMERCIAL_RELATION: "Ticari İlişki",
  FAMILY_CIRCLE: "Aile / Yakın Çevre",
  DIGITAL_FOOTPRINT: "Dijital İz",
  PAYMENT_HISTORY: "Tahsilat Geçmişi",
  STRATEGY: "Dosya Stratejisi",
  ADDRESS: "Adres",
  ASSET: "Varlık",
  CONTACT: "İletişim",
};

const SUB_STATUS_LABELS: Record<IntakeSubmissionStatus, string> = {
  CLIENT_SUBMITTED: "Yeni gönderim",
  IN_REVIEW: "İncelemede",
  PARTIALLY_PROMOTED: "Kısmen işlendi",
  COMPLETED: "Tamamlandı",
  REJECTED: "Reddedildi",
};

const REVIEW_LABELS: Record<IntakeFieldReviewStatus, string> = {
  PENDING: "Bekliyor",
  APPROVED: "Onaylandı",
  REJECTED: "Reddedildi",
};

const REVIEW_CLASSES: Record<IntakeFieldReviewStatus, string> = {
  PENDING: "bg-slate-100 text-slate-600",
  APPROVED: "bg-green-100 text-green-800",
  REJECTED: "bg-red-100 text-red-700",
};

// Only categories supported by the existing promotion screen; ASSET/CONTACT stay outside this delivery.
const PROMOTION_SCREEN_CATEGORIES = new Set<IntakeFieldCategory>([
  "INCOME_SOURCE", "COMMERCIAL_RELATION", "FAMILY_CIRCLE", "DIGITAL_FOOTPRINT",
  "PAYMENT_HISTORY", "STRATEGY", "ADDRESS",
]);

export default function IntakeSubmissionDetailPage() {
  const params = useParams<{ id: string }>();
  const [sub, setSub] = useState<IntakeSubmissionDetail | null>(null);
  const [caseLabel, setCaseLabel] = useState("");
  const [notFound, setNotFound] = useState(false);
  // WSMR-A4j: okuma HATASI ile dogrulanmis YOKLUK ayri durumlardir.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [promotionCapability, setPromotionCapability] = useState<{ submissionId: string; canPromote: boolean } | null>(null);
  const [capabilityError, setCapabilityError] = useState<string | null>(null);
  // F08 R03 PR-5 (§3.12): kullanıcının KENDİ inceleme yetkisi sunucudan okunur. `null` = henüz
  // bilinmiyor; yalnız açık `true` düğmeleri açar. Okuma hatası yetki SAYILMAZ.
  const [canReview, setCanReview] = useState<boolean | null>(null);
  const [reviewCapabilityError, setReviewCapabilityError] = useState(false);
  // Ret gerekçesi girişi (§3.10): gönderim reddi gerekçesiz gönderilmez.
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [bulkNotice, setBulkNotice] = useState("");

  const load = useCallback(async () => {
    setPromotionCapability(null);
    setCapabilityError(null);
    setCanReview(null);
    setReviewCapabilityError(false);
    setBulkNotice("");
    setError("");
    setLoadError(null);
    setNotFound(false);
    try {
      const d = await api.getIntakeSubmission(params.id);
      setSub(d);
      setSelected(new Set());
      try {
        setCanReview((await getIntakeReviewCapability()).canReview === true);
      } catch {
        setCanReview(false);
        setReviewCapabilityError(true);
      }
      try {
        const capability = await api.getIntakePromotionCapability(params.id);
        setPromotionCapability({ submissionId: params.id, canPromote: capability.canPromote === true });
      } catch {
        setCapabilityError("Aktarım yetkisi doğrulanamadı. İnceleme kaydı yüklenmiştir.");
      }
      // Okunabilir başlık için dosya bağlamı (best-effort; başarısızsa caseId gösterilir).
      try {
        const c = (await api.getCase(d.caseId)) as {
          fileNumber?: string;
          client?: { displayName?: string; name?: string };
        };
        const name = c?.client?.displayName || c?.client?.name;
        setCaseLabel(`${c?.fileNumber ?? d.caseId}${name ? " · " + name : ""}`);
      } catch {
        setCaseLabel(d.caseId);
      }
    } catch (e) {
      // WSMR-A4j · OKUMA HATASI "KAYIT YOK" DEGILDIR.
      //
      // Eski halde HER hata `setNotFound(true)` yapiyordu: ag kesintisi, 500,
      // yetki hatasi — hepsi ekranda "Gonderim bulunamadi." olarak goruniyordu.
      // VAR OLAN bir basvuru silinmis gibi okunuyor, kullanici kuyruga donup
      // kaydi aramaktan vazgecebiliyordu.
      //
      // Artik YALNIZ sunucunun dogruladigi 404 yokluk sayilir.
      if ((e as { status?: number })?.status === 404) {
        setNotFound(true);
        return;
      }
      setLoadError(toActionErrorMessage(e, "Gönderim yüklenemedi."));
    }
  }, [params.id]);

  useEffect(() => {
    load();
  }, [load]);

  // Alan kararı IN_REVIEW ve kısmen aktarılmış gönderimde verilebilir (§3.11: ilk aktarım
  // incelemeyi dondurmaz); aktarılmış alan düzenlenemez.
  const isInReview = sub?.status === "IN_REVIEW" || sub?.status === "PARTIALLY_PROMOTED";
  const canClaim = sub?.status === "CLIENT_SUBMITTED";
  const canReject = sub?.status === "CLIENT_SUBMITTED" || sub?.status === "IN_REVIEW";
  const fieldEditable = (f: IntakeSubmissionField) => isInReview && !f.promotedRefId;
  const reviewAllowed = canReview === true;
  const reviewLockText = reviewCapabilityError
    ? "İnceleme yetkiniz doğrulanamadı; işlem düğmeleri kapalıdır. Sayfayı yenileyip tekrar deneyin."
    : canReview === false
      ? "Bu gönderimi görüntüleyebilirsiniz; inceleme (üstlenme / onay / ret) için inceleme izniniz yok. İzin, büro yöneticisi tarafından verilir."
      : "";
  const hasReviewActions = canClaim || canReject || (isInReview && !!sub?.fields.some((f) => !f.promotedRefId));

  // Yazma ucu reddettiyse ekrandaki bilgi bayattır:
  //  - 403 → inceleme yetkisi yeniden okunur (izin oturum içinde geri alınmış olabilir); düğmeler
  //    yetkisizken etkin görünmeye devam etmez.
  //  - 409 → alan / gönderim o arada değişmiştir; güncel durum yeniden yüklenir.
  // Sunucunun açıklaması her iki durumda da kullanıcıya gösterilir.
  const handleWriteFailure = async (e: unknown, fallback: string) => {
    const message = e instanceof Error && e.message ? e.message : fallback;
    const status = (e as { status?: unknown } | null)?.status;
    if (status === 403) {
      try {
        setCanReview((await getIntakeReviewCapability()).canReview === true);
        setReviewCapabilityError(false);
      } catch {
        setCanReview(false);
        setReviewCapabilityError(true);
      }
    } else if (status === 409) {
      await load();
    }
    setError(message);
  };

  const claim = async () => {
    setBusy(true);
    setError("");
    try {
      await api.claimIntakeSubmission(params.id);
      await load();
    } catch (e) {
      await handleWriteFailure(e, "Üstlenilemedi.");
    } finally {
      setBusy(false);
    }
  };

  const reviewOne = async (fieldId: string, decision: "APPROVE" | "REJECT") => {
    setBusy(true);
    setError("");
    try {
      // §3.9: ekranın gördüğü durum karara eklenir; alan o arada değiştiyse sunucu 409 döner.
      const seen = sub?.fields.find((f) => f.id === fieldId)?.reviewStatus as IntakeExpectedReviewStatus | undefined;
      setSub(
        seen === "PENDING" || seen === "APPROVED" || seen === "REJECTED"
          ? await reviewIntakeFieldExpecting<IntakeSubmissionDetail>(fieldId, decision, seen)
          : await api.reviewIntakeField(fieldId, decision),
      );
    } catch (e) {
      await handleWriteFailure(e, "İşlem başarısız.");
    } finally {
      setBusy(false);
    }
  };

  const bulkReview = async (decision: "APPROVE" | "REJECT") => {
    if (selected.size === 0) return;
    setBusy(true);
    setError("");
    setBulkNotice("");
    try {
      const ids = Array.from(selected);
      const updated = await bulkReviewIntakeFieldsExpecting<IntakeSubmissionDetail>(
        params.id,
        ids,
        decision,
        commonIntakeReviewStatus(ids.map((id) => sub?.fields.find((f) => f.id === id)?.reviewStatus)),
      );
      setSub(updated);
      setSelected(new Set());
      // §3.9: uygulanamayan alan sessizce geçilmez; sunucunun sayımı kullanıcıya gösterilir.
      const bulk = readIntakeBulkResult(updated);
      if (bulk && bulk.rejected.length > 0) {
        setBulkNotice(
          `${bulk.applied} alana karar uygulandı; ${bulk.rejected.length} alana uygulanamadı (durumu değişmiş, aktarılmış ya da bu gönderimde değil). Güncel durumu kontrol edin.`,
        );
      }
    } catch (e) {
      await handleWriteFailure(e, "Toplu işlem başarısız.");
    } finally {
      setBusy(false);
    }
  };

  const rejectSubmission = async () => {
    const reason = rejectReason.trim();
    if (!reason) return;
    setBusy(true);
    setError("");
    try {
      setSub(await api.rejectIntakeSubmission(params.id, reason));
      setRejectOpen(false);
      setRejectReason("");
    } catch (e) {
      await handleWriteFailure(e, "Reddedilemedi.");
    } finally {
      setBusy(false);
    }
  };

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (loadError) {
    return (
      <div className="max-w-3xl mx-auto">
        <Link href="/client-intake" className="text-sm text-blue-600 hover:text-blue-800">← Kuyruğa dön</Link>
        <div className="mt-4" role="alert">
          <p className="text-sm font-medium text-red-600">{loadError}</p>
          <button
            type="button"
            onClick={load}
            className="mt-2 text-xs text-blue-600 underline hover:text-blue-800"
          >
            Tekrar dene
          </button>
        </div>
      </div>
    );
  }
  if (notFound) {
    return (
      <div className="max-w-3xl mx-auto">
        <Link href="/client-intake" className="text-sm text-blue-600 hover:text-blue-800">← Kuyruğa dön</Link>
        <p className="mt-4 text-slate-600">Gönderim bulunamadı.</p>
      </div>
    );
  }
  if (!sub) {
    return <p className="text-sm text-slate-400 p-6">Yükleniyor…</p>;
  }

  return (
    <div className="max-w-3xl mx-auto">
      <Link href="/client-intake" className="text-sm text-blue-600 hover:text-blue-800">← Kuyruğa dön</Link>

      <div className="mt-3 flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-slate-800">Bilgi Formu Gönderimi</h1>
          <p className="text-sm text-slate-500">
            <Link href={`/cases/${sub.caseId}`} className="underline hover:text-slate-700">
              {caseLabel || sub.caseId}
            </Link>
          </p>
        </div>
        <span className="inline-block rounded px-2.5 py-1 text-xs font-medium bg-slate-100 text-slate-700">
          {SUB_STATUS_LABELS[sub.status]}
        </span>
      </div>

      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
      {bulkNotice && <p role="status" data-testid="bulk-review-notice" className="mt-3 text-sm text-amber-700">{bulkNotice}</p>}
      {reviewLockText && hasReviewActions && (
        <p role="status" data-testid="review-capability-notice" className="mt-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {reviewLockText}
        </p>
      )}
      {capabilityError && <p role="status" className="mt-3 text-sm text-amber-700">{capabilityError}</p>}
      {promotionCapability?.submissionId === sub.id && promotionCapability.canPromote &&
        (sub.status === "IN_REVIEW" || sub.status === "PARTIALLY_PROMOTED") &&
        sub.fields.some(field => field.reviewStatus === "APPROVED" && !field.promotedRefId && PROMOTION_SCREEN_CATEGORIES.has(field.category)) && (
          <Link href={`/client-intake/${sub.id}/promote`} className="mt-3 inline-block text-sm text-blue-600 underline">
            Aktarım ekranını aç
          </Link>
        )}

      {/* Aksiyon çubuğu — REVIEW lifecycle (promote YOK) */}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {canClaim && (
          <button
            type="button"
            onClick={claim}
            disabled={busy || !reviewAllowed}
            className="rounded-md bg-slate-800 text-white px-4 py-2 text-sm font-medium hover:bg-slate-900 disabled:opacity-60"
          >
            İncelemeyi üstlen
          </button>
        )}
        {isInReview && (
          <>
            <button
              type="button"
              onClick={() => bulkReview("APPROVE")}
              disabled={busy || !reviewAllowed || selected.size === 0}
              className="rounded-md border border-green-300 text-green-700 px-3 py-2 text-sm font-medium hover:bg-green-50 disabled:opacity-50"
            >
              Seçili alanları onayla ({selected.size})
            </button>
            <button
              type="button"
              onClick={() => bulkReview("REJECT")}
              disabled={busy || !reviewAllowed || selected.size === 0}
              className="rounded-md border border-red-300 text-red-700 px-3 py-2 text-sm font-medium hover:bg-red-50 disabled:opacity-50"
            >
              Seçili alanları reddet ({selected.size})
            </button>
          </>
        )}
        {canReject && (
          <button
            type="button"
            onClick={() => setRejectOpen(true)}
            disabled={busy || !reviewAllowed || rejectOpen}
            className="ml-auto rounded-md border border-red-300 text-red-700 px-3 py-2 text-sm font-medium hover:bg-red-50 disabled:opacity-60"
          >
            Gönderimi reddet
          </button>
        )}
      </div>

      {/* Ret gerekçesi (§3.10): gönderim reddi gerekçeyle birlikte gönderilir. */}
      {canReject && rejectOpen && reviewAllowed && (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3" data-testid="reject-reason-panel">
          <label htmlFor="intake-reject-reason" className="block text-xs font-medium text-red-800 mb-1">
            Ret gerekçesi
          </label>
          <textarea
            id="intake-reject-reason"
            autoFocus
            aria-required="true"
            aria-describedby="intake-reject-reason-help"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            maxLength={INTAKE_REVIEW_NOTE_MAX_LENGTH}
            rows={3}
            className="w-full rounded-md border border-red-200 px-3 py-2 text-sm"
            placeholder="Gönderimin neden reddedildiğini yazın."
          />
          <p id="intake-reject-reason-help" className="mt-1 text-xs text-red-700">
            Gerekçe zorunludur ve kayda yazılır. Karar verilmemiş alanlar reddedilir; onaylanmış alanlara dokunulmaz.
          </p>
          <div className="mt-2 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => { setRejectOpen(false); setRejectReason(""); }}
              disabled={busy}
              className="rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-white disabled:opacity-60"
            >
              Vazgeç
            </button>
            <button
              type="button"
              onClick={rejectSubmission}
              disabled={busy || !rejectReason.trim()}
              className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-60"
            >
              Reddi onayla
            </button>
          </div>
        </div>
      )}

      {canClaim && (
        <p className="mt-2 text-xs text-slate-500">
          Alanları incelemek için önce gönderimi üstlenin.
        </p>
      )}

      {/* Alanlar */}
      <div className="mt-4 space-y-2">
        {sub.fields.length === 0 ? (
          <p className="text-sm text-slate-400">Bu gönderimde alan yok.</p>
        ) : (
          sub.fields.map((f) => (
            <div key={f.id} className="bg-white rounded-lg border border-slate-200 p-3">
              <div className="flex items-start gap-3">
                {isInReview && (
                  <input
                    type="checkbox"
                    aria-label={`Seç: ${CATEGORY_LABELS[f.category] ?? f.category}`}
                    className="mt-1 rounded border-slate-300 disabled:opacity-40"
                    checked={selected.has(f.id)}
                    disabled={!fieldEditable(f) || !reviewAllowed}
                    onChange={() => toggleSelect(f.id)}
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-xs font-semibold text-slate-700">
                      {CATEGORY_LABELS[f.category] ?? f.category}
                    </span>
                    <span className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-medium ${REVIEW_CLASSES[f.reviewStatus]}`}>
                      {REVIEW_LABELS[f.reviewStatus]}
                    </span>
                  </div>
                  <p className="text-sm text-slate-800 whitespace-pre-wrap break-words">{f.value}</p>
                  {f.reviewNote && <p className="mt-1 text-xs text-slate-500">Not: {f.reviewNote}</p>}
                </div>
                {fieldEditable(f) && (
                  <div className="flex shrink-0 gap-1.5">
                    <button
                      type="button"
                      onClick={() => reviewOne(f.id, "APPROVE")}
                      disabled={busy || !reviewAllowed}
                      className="rounded-md border border-green-300 text-green-700 px-2.5 py-1 text-xs font-medium hover:bg-green-50 disabled:opacity-50"
                    >
                      Onayla
                    </button>
                    <button
                      type="button"
                      onClick={() => reviewOne(f.id, "REJECT")}
                      disabled={busy || !reviewAllowed}
                      className="rounded-md border border-red-300 text-red-700 px-2.5 py-1 text-xs font-medium hover:bg-red-50 disabled:opacity-50"
                    >
                      Reddet
                    </button>
                  </div>
                )}
                {f.promotedRefId && (
                  <span className="shrink-0 text-[11px] text-slate-400 mt-1">Düzenlenemez</span>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
