"use client";

// K-EK-10: avukat kartında "Giriş hesabı kapalı" bölümü. Yalnız ADMIN görür; hesabı olmayan kart için istek gönderilmez.
// Geri dönen avukatın parolası olan kapalı hesabını gerekçeyle yeniden açar. Sunucu eski oturum, izin ve bağlantıları kapatır,
// hesabın adresine yeni parola bağlantısı gönderir; hesap, avukat yeni parolasını belirleyince açılır. Yetki sunucudadır.

import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@/lib/auth-context";
import { api } from "@/lib/api";
import { formatGrantDate as formatDate, roleLabel } from "@/lib/staff-account-reopen";

interface Review {
  reopenable: boolean;
  reason: string | null;
  account: { role: string; email: string; differsFromCardEmail: boolean } | null;
  endingGrantCount: number;
  pendingLink: { inviteId: string; expiresAt: string } | null;
  reviewFingerprint: string | null;
}
type Reopenable = Review & { account: NonNullable<Review["account"]>; reviewFingerprint: string };
type Outcome = { sent: boolean; message: string };

const TITLE = "Giriş hesabını yeniden aç";
const UNREADABLE = "Giriş hesabının durumu okunamadı.";
/** Hesap kapalı ama açılamıyor. Öteki nedenlerde (hesap açık, davet bekliyor) durumu penceredeki öbür kartlar gösterir. */
const BLOCKED: Record<string, string> = {
  LINK_SENDING_DISABLED: "Bu kurulumda giriş bağlantısı gönderimi kapalı olduğu için hesap yeniden açılamaz.",
  OFFBOARDING_IN_PROGRESS: "Avukatın ayrılış işlemi sürüyor; hesap yeniden açılamaz.",
};

function readReview(input: unknown): Review {
  const review = (input as { data?: Review } | null)?.data;
  if (typeof review?.reopenable !== "boolean" || (review.reopenable && !(review.account && review.reviewFingerprint))) {
    throw new Error(UNREADABLE);
  }
  return review;
}

function serverMessage(error: unknown): string | null {
  const { status, body } = (error ?? {}) as { status?: number; body?: { message?: string | string[] } };
  return status && status < 500 && body?.message ? [body.message].flat().join(" ") : null;
}

function outcomeOf(input: unknown): Outcome {
  const result = (input as { data?: { delivery?: string; email?: string; expiresAt?: string } } | null)?.data;
  switch (result?.delivery) {
    case "ACCEPTED":
      return { sent: true, message: `Bağlantı ${result.email} adresine gönderildi; ${formatDate(result.expiresAt ?? null)} tarihine kadar geçerli. Hesap, avukat yeni parolasını belirleyince açılır.` };
    case "REJECTED":
      return { sent: false, message: "E-posta gönderilemedi. Bağlantı kapatıldı, hesap kapalı kaldı. E-posta ayarını kontrol edip yeniden deneyin." };
    case "INDETERMINATE":
      return { sent: false, message: "E-postanın ulaşıp ulaşmadığı doğrulanamadı. Avukata sorun; ulaşmadıysa bağlantıyı yenileyin." };
    default:
      return { sent: false, message: "Sonuç okunamadı. Yeniden denemeden önce bu pencereyi kapatıp hesabın durumuna bakın." };
  }
}

export function LawyerAccountReopenCard({ lawyerId, lawyerName, personUserId }: {
  lawyerId: string;
  lawyerName: string;
  personUserId: string | null;
}) {
  const { user } = useAuth();
  const visible = user?.role === "ADMIN" && !!personUserId;
  const [review, setReview] = useState<Review | null>(null);
  const [unreadable, setUnreadable] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setReview(readReview(await api.get(`/lawyers/${lawyerId}/account-reopen-review`)));
      setUnreadable(false);
    } catch {
      setReview(null);
      setUnreadable(true);
    }
  }, [lawyerId]);

  useEffect(() => {
    if (visible) void load();
  }, [visible, load, personUserId]);

  const cancelLink = async (inviteId: string) => {
    if (!window.confirm("Gönderilen bağlantı iptal edilsin mi? Hesap kapalı kalır.")) return;
    setBusy(true);
    setCancelError(null);
    try {
      await api.revokeInvite(inviteId);
      await load();
    } catch (e: unknown) {
      setCancelError(serverMessage(e) ?? "Bağlantının iptal edildiği doğrulanamadı.");
    } finally {
      setBusy(false);
    }
  };

  if (!visible) return null;
  const blocked = review && !review.reopenable ? BLOCKED[review.reason ?? ""] : null;
  const pendingLink = review?.reopenable ? review.pendingLink : null;

  return (
    <>
      {unreadable && (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3">
          <p role="alert" className="text-xs text-red-700">{UNREADABLE}</p>
          <button type="button" onClick={() => void load()} className="mt-1 text-xs underline text-red-700">Yeniden dene</button>
        </div>
      )}
      {(review?.reopenable || blocked) && (
        <section aria-label="Giriş hesabı kapalı" className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3">
          <h4 className="text-sm font-semibold text-amber-900">Giriş hesabı kapalı</h4>
          <p className="mt-0.5 text-[11px] text-amber-800">
            {blocked ?? "Avukat kartı etkin ama bağlı giriş hesabı kapalı; avukat giriş yapamaz."}
          </p>
          {pendingLink && (
            <p className="mt-1 text-[11px] text-amber-800">
              Yeni parola bağlantısı {formatDate(pendingLink.expiresAt)} tarihine kadar geçerli ({review?.account?.email}). Hesap, avukat yeni
              parolasını belirleyince açılır. Bağlantı ulaşmadıysa yenileyin.
            </p>
          )}
          {cancelError && <p role="alert" className="mt-1 text-[11px] text-red-700">{cancelError}</p>}
          {review?.reopenable && (
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setOpen(true)}
                disabled={busy}
                className="px-3 py-1.5 rounded bg-amber-600 text-white text-xs hover:bg-amber-700 disabled:opacity-50"
              >
                {pendingLink ? "Bağlantıyı yenile" : TITLE}
              </button>
              {pendingLink && (
                <button
                  type="button"
                  onClick={() => void cancelLink(pendingLink.inviteId)}
                  disabled={busy}
                  className="px-3 py-1.5 rounded border border-red-300 text-red-700 text-xs hover:bg-red-50 disabled:opacity-50"
                >
                  Bağlantıyı iptal et
                </button>
              )}
            </div>
          )}
        </section>
      )}
      {open && (
        <ReopenDialog
          lawyerId={lawyerId}
          lawyerName={lawyerName}
          review={review}
          onRefresh={load}
          onClose={() => {
            setOpen(false);
            setCancelError(null);
            void load();
          }}
        />
      )}
    </>
  );
}

function ReopenDialog({ lawyerId, lawyerName, review, onRefresh, onClose }: {
  lawyerId: string;
  lawyerName: string;
  review: Review | null;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ message: string; refresh: boolean } | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const reopenable = review?.reopenable ? (review as Reopenable) : null;

  const submit = async () => {
    if (!reopenable) return;
    setBusy(true);
    setFailure(null);
    try {
      setOutcome(outcomeOf(await api.post(`/lawyers/${lawyerId}/account-reopen`, {
        reason: reason.trim(), reviewFingerprint: reopenable.reviewFingerprint,
      })));
    } catch (e: unknown) {
      // Sonuç bilinmiyorsa da önce inceleme yenilenir: bağlantı üretilmişse orada görünür, istek kendiliğinden yinelenmez.
      const message = serverMessage(e);
      setFailure({ message: message ?? "Sonuç doğrulanamadı. Yeniden denemeden önce incelemeyi yenileyin.", refresh: !message || (e as { status?: number }).status === 409 });
    } finally {
      setBusy(false);
    }
  };

  const refresh = async () => {
    setBusy(true);
    await onRefresh();
    setFailure(null);
    setBusy(false);
  };

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[70] p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="lawyer-account-reopen-title"
        className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-full overflow-y-auto p-5 text-sm"
      >
        <h3 id="lawyer-account-reopen-title" className="text-base font-semibold text-gray-900 mb-2">{TITLE}</h3>
        {outcome ? (
          <p role={outcome.sent ? "status" : "alert"} className={outcome.sent ? "text-emerald-700" : "text-red-700"}>{outcome.message}</p>
        ) : !reopenable ? (
          <p className="text-gray-700">{review ? "Hesabın durumu değişti; yeniden açılamaz." : UNREADABLE}</p>
        ) : (
          <>
            <p className="text-gray-700"><b>{lawyerName}</b> adlı avukatın giriş hesabı kapalı. Onaylarsanız:</p>
            <ul aria-label="İşlemin etkisi" className="mt-2 list-disc pl-5 space-y-1 text-gray-800">
              <li>{reopenable.account.email} adresine yeni parola belirleme bağlantısı gönderilir.</li>
              <li>Hesap hemen açılmaz; avukat yeni parolasını belirleyince açılır. Eski parola kullanılamaz.</li>
              <li>Eski oturumlar ve daha önce gönderilmiş bağlantılar geçersizdir.</li>
              <li>Rol değişmez: {roleLabel(reopenable.account.role)}.{reopenable.account.role === "ADMIN" && " Hesap yönetici yetkisiyle açılır."}</li>
              <li>{reopenable.endingGrantCount > 0 ? `Hesaptaki ${reopenable.endingGrantCount} ek izin sona erer.` : "Sona erecek izin yok."}</li>
            </ul>
            {reopenable.account.differsFromCardEmail && (
              <p className="mt-2 text-amber-700">Hesabın adresi karttaki e-postadan farklı. Avukatın bu adrese erişebildiğini doğrulayın.</p>
            )}
            <label htmlFor="lawyer-account-reopen-reason" className="mt-3 block font-medium">Gerekçe</label>
            <textarea
              id="lawyer-account-reopen-reason"
              aria-describedby="lawyer-account-reopen-reason-hint"
              autoFocus
              rows={3}
              maxLength={1000}
              value={reason}
              disabled={busy}
              onChange={(e) => setReason(e.target.value)}
              className="mt-1 w-full border rounded px-2 py-1"
            />
            <p id="lawyer-account-reopen-reason-hint" className="text-[11px] text-gray-500">Zorunlu; denetim kaydına yazılır.</p>
          </>
        )}
        {failure && <p role="alert" className="mt-3 text-red-700">{failure.message}</p>}
        <div className="mt-4 flex flex-col gap-2">
          {reopenable && !outcome && (failure?.refresh ? (
            <button type="button" onClick={() => void refresh()} disabled={busy} className="w-full px-3 py-2 rounded-lg bg-amber-100 text-amber-900 hover:bg-amber-200 disabled:opacity-50">
              İncelemeyi yenile
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void submit()}
              disabled={busy || !reason.trim()}
              className="w-full px-3 py-2 rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {busy ? "Gönderiliyor…" : "Bağlantıyı gönder"}
            </button>
          ))}
          <button type="button" onClick={onClose} disabled={busy} className="w-full px-3 py-2 rounded-lg bg-gray-100 text-gray-700 hover:bg-gray-200 disabled:opacity-50">
            {outcome || !reopenable ? "Kapat" : "Vazgeç"}
          </button>
        </div>
      </div>
    </div>
  );
}
