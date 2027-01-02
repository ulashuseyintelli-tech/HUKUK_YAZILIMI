"use client";

// P4 Decision UI — PENDING talep için karar aksiyonları (drawer altı bölümü).
// İlke: "approver gördüğünü onaylar" → aksiyonlar detail'de, savedIntent'in ALTINDA; liste satırından tek-tık onay YOK.
// Yetki backend'de otoriter (self-approval yasağı, approver-eligibility, requester-only cancel); burada yalnız
// detay yanıtındaki açık izni gösteririz. Görüntüleme yetkisi ve onaycı sayısı karar izni vermez.
import { useState } from "react";
import { officeApprovalApi, type OfficeApprovalDetail } from "@/lib/api/office-approval";
import {
  isDomainOwnedApproval,
  domainOwnedApprovalGuidance,
} from "./domain-owned-approval";
import { decisionRefusalText } from "./decision-refusal";

type DecisionKind = "approve" | "reject" | "revision" | "approve-with-changes" | "cancel";

/** Yalnız kayıtlı niyetle uygulanan işlemler. */
const UNCHANGEABLE_ACTIONS = new Set(["CLIENT_PAYOUT_POST", "EXPENSE_REQUEST_SEND", "EXPENSE_PAYMENT_CORRECTION", "BALANCE_LEDGER_OWNER_ASSIGNMENT", "ADVANCE_BALANCE_DIFFERENCE", "ADVANCE_OFFSET_SPLIT", "UNOWNED_EXPENSE_RECORD", "OFFICE_LOSS_RECORD", "UNOWNED_EXPENSE_TRANSFER", "MANUAL_JOURNAL_ENTRY", "JOURNAL_ENTRY_REVERSAL"]);

interface Props {
  detail: OfficeApprovalDetail;
  currentUserId: string | null;
  /** Karar başarıyla kaydedildiğinde güncel detail ile çağrılır (drawer içeriği + liste yenileme). */
  onDecided: (updated: OfficeApprovalDetail) => void;
}

const ACTION_LABELS: Record<DecisionKind, string> = {
  approve: "Onayla",
  reject: "Reddet",
  revision: "Revizyon İste",
  "approve-with-changes": "Değiştirerek Onayla",
  cancel: "Talebi Geri Çek",
};

/** Not alanı zorunlu mu? (backend DTO kuralının yansıması: reject/revision @MinLength(1)) */
const NOTE_REQUIRED: Record<DecisionKind, boolean> = {
  approve: false,
  reject: true,
  revision: true,
  "approve-with-changes": false,
  cancel: false,
};

function parseReplacementIntent(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function OfficeApprovalDecisionActions({ detail, currentUserId, onDecided }: Props) {
  const [selectedAction, setActiveAction] = useState<DecisionKind | null>(null);
  const [note, setNote] = useState("");
  const [replacementJson, setReplacementJson] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (detail.status !== "PENDING_APPROVAL") return null;

  const isRequester = currentUserId !== null && currentUserId === detail.requesterUserId;
  // Müvekkile ödeme talebi "değiştirerek onaylanamaz": kesinleştirme yalnız ORİJİNAL niyetle çalışır, değiştirilmiş onay
  // talebi çıkışsız bırakırdı. Bu YALNIZ görünürlüktür — kapı sunucudadır (400); doğrudan istek de reddedilir.
  const viaDelegation = !isRequester && detail.viaDelegation === true;
  const supportsApproveWithChanges =
    !viaDelegation && !UNCHANGEABLE_ACTIONS.has(detail.actionCode);
  // Yetki panel açıkken değişirse eski düzenleyici ve gönderme yolu da kapanır.
  const activeAction = !supportsApproveWithChanges && selectedAction === "approve-with-changes" ? null : selectedAction;

  const openAction = (kind: DecisionKind) => {
    setActiveAction(kind);
    setNote("");
    setError(null);
    if (kind === "approve-with-changes") {
      setReplacementJson(JSON.stringify(detail.savedIntent, null, 2));
    }
  };

  const closeAction = () => {
    if (submitting) return;
    setActiveAction(null);
    setError(null);
  };

  const submit = async () => {
    if (!activeAction || submitting || isRequester !== (activeAction === "cancel")) return; // double-submit koruması
    setError(null);

    let replacement: Record<string, unknown> = {};
    if (activeAction === "approve-with-changes") {
      const parsed = parseReplacementIntent(replacementJson);
      if (!parsed) {
        setError("Değiştirilmiş niyet geçerli bir JSON nesnesi olmalıdır.");
        return;
      }
      replacement = parsed;
    }

    setSubmitting(true);
    try {
      let updated: OfficeApprovalDetail;
      switch (activeAction) {
        case "approve":
          updated = await officeApprovalApi.approve(detail.id, note);
          break;
        case "reject":
          updated = await officeApprovalApi.reject(detail.id, note.trim());
          break;
        case "revision":
          updated = await officeApprovalApi.requestRevision(detail.id, note.trim());
          break;
        case "approve-with-changes":
          updated = await officeApprovalApi.approveWithChanges(detail.id, replacement, note);
          break;
        case "cancel":
          updated = await officeApprovalApi.cancel(detail.id);
          break;
      }
      setActiveAction(null);
      onDecided(updated);
    } catch (e: any) {
      setError(decisionRefusalText(e) ?? (e?.message || "İşlem başarısız oldu"));
    } finally {
      setSubmitting(false);
    }
  };

  const noteMissing = activeAction !== null && NOTE_REQUIRED[activeAction] && note.trim().length === 0;

  // PR-1.3 — DOMAIN-OWNED TÜR: karar bu yüzeyden VERİLEMEZ.
  // Generic onay, talebi tüketip domain geçişini atlıyordu → bildirim kilitleniyordu.
  // Talep görünür kalır ve bekleyen sayısına dahildir; yalnız karar butonları YOKTUR.
  if (isDomainOwnedApproval(detail.actionCode)) {
    return (
      <div className="border-t pt-4 mt-4" data-testid="decision-actions-domain-owned">
        <div className="text-xs text-gray-500 mb-2">Karar</div>
        <div
          role="note"
          className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
        >
          <p className="font-medium">Bu karar onay kutusundan verilemez.</p>
          <p className="mt-1">{domainOwnedApprovalGuidance(detail.actionCode)}</p>
        </div>
      </div>
    );
  }

  if (!currentUserId || (isRequester ? detail.canCancel !== true : detail.canDecide !== true)) return null;

  return (
    <div className="border-t pt-4 mt-4" data-testid="decision-actions">
      <div className="text-xs text-gray-500 mb-2">Karar</div>

      {viaDelegation && (
        <p role="note" className="mb-2 text-sm text-gray-600">Süreli onay devriyle karar veriyorsunuz.</p>
      )}
      {activeAction === null ? (
        <div className="flex flex-wrap gap-2">
          {!isRequester && (
            <>
              <button
                type="button"
                onClick={() => openAction("approve")}
                className="px-3 py-2 bg-green-600 text-white rounded-lg text-sm"
              >
                Onayla
              </button>
              {supportsApproveWithChanges && (
                <button
                  type="button"
                  onClick={() => openAction("approve-with-changes")}
                  className="px-3 py-2 bg-blue-600 text-white rounded-lg text-sm"
                >
                  Değiştirerek Onayla
                </button>
              )}
              <button
                type="button"
                onClick={() => openAction("revision")}
                className="px-3 py-2 bg-amber-500 text-white rounded-lg text-sm"
              >
                Revizyon İste
              </button>
              <button
                type="button"
                onClick={() => openAction("reject")}
                className="px-3 py-2 bg-red-600 text-white rounded-lg text-sm"
              >
                Reddet
              </button>
            </>
          )}
          {isRequester && (
            <button
              type="button"
              onClick={() => openAction("cancel")}
              className="px-3 py-2 bg-gray-600 text-white rounded-lg text-sm"
            >
              Talebi Geri Çek
            </button>
          )}
        </div>
      ) : (
        <div className="rounded-lg border p-3 bg-gray-50">
          <div className="text-sm font-medium mb-2">{ACTION_LABELS[activeAction]}</div>

          {activeAction === "cancel" && (
            <div className="text-sm text-gray-600 mb-2">Bu talebi geri çekmek istediğinize emin misiniz?</div>
          )}

          {activeAction === "approve-with-changes" && (
            <div className="mb-2">
              <label className="text-xs text-gray-500 block mb-1" htmlFor="oa-replacement-json">
                Değiştirilmiş Niyet (JSON) — orijinal niyet silinmez, değişiklik ayrı iz bırakır
              </label>
              <textarea
                id="oa-replacement-json"
                value={replacementJson}
                onChange={(e) => setReplacementJson(e.target.value)}
                rows={8}
                disabled={submitting}
                className="w-full border rounded-lg p-2 text-xs font-mono"
              />
            </div>
          )}

          {activeAction !== "cancel" && (
            <div className="mb-2">
              <label className="text-xs text-gray-500 block mb-1" htmlFor="oa-decision-note">
                {activeAction === "reject"
                  ? "Reddetme Gerekçesi (zorunlu)"
                  : activeAction === "revision"
                    ? "Revizyon Notu (zorunlu)"
                    : "Karar Notu (opsiyonel)"}
              </label>
              <textarea
                id="oa-decision-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                rows={3}
                disabled={submitting}
                className="w-full border rounded-lg p-2 text-sm"
              />
            </div>
          )}

          {error && (
            <div className="mb-2 text-sm text-red-600" role="alert">
              {error}
            </div>
          )}

          <div className="flex gap-2">
            <button
              type="button"
              onClick={submit}
              disabled={submitting || noteMissing}
              className="px-3 py-2 bg-blue-600 text-white rounded-lg text-sm disabled:opacity-50"
            >
              {submitting ? "Kaydediliyor..." : ACTION_LABELS[activeAction]}
            </button>
            <button
              type="button"
              onClick={closeAction}
              disabled={submitting}
              className="px-3 py-2 border rounded-lg text-sm"
            >
              Vazgeç
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
