"use client";

// Owner kararı 27.12.2026, soru 51 (B): kişi kartında "İkinci mali yetkili". Ödeme, dağıtım, masraf ve mali bildirim gibi ikinci kişi onayı
// isteyen işlemleri yalnız mali yetki sahibi ile bu kişi onaylar. İzni yalnız mali yetki sahibi verir ve geri alır; kendisine veremez.
// Kuralı sunucu uygular (office.finance.second_approver); burada yalnız durum ve neden gösterilir.
// Kullanıldığı yer: work-scope-permission-card.tsx.

import { useState } from "react";
import { api, type WorkScopePermissionState } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";

const KEY = "office.finance.second_approver" as const;

export function SecondFinanceApprover({
  personType,
  personId,
  authority,
  disabled,
  onChanged,
}: {
  personType: "lawyer" | "staff";
  personId: string;
  authority: NonNullable<WorkScopePermissionState["financeAuthority"]>;
  disabled: boolean;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { assigned, isPerson, recorded } = authority.secondApprover;

  const run = async (work: () => Promise<unknown>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await onChanged();
    } catch (e: unknown) {
      setError(toActionErrorMessage(e, fallback));
    } finally {
      setBusy(false);
    }
  };

  const status = isPerson
    ? "Bu kişi büronun ikinci mali yetkilisidir."
    : recorded
      ? "Bu kişiye izin yazılmış, ama şu anda geçerli değil. İzni geri alın; kişinin hesabını ve kartını düzelttikten sonra yeniden verin."
      : assigned
        ? "Büronun ikinci mali yetkilisi başka bir kişidir."
        : "İkinci mali yetkili henüz belirlenmedi. Belirlenene kadar ikinci kişi onayı gereken mali işlemler onaylanamaz ve yürütülemez.";

  return (
    <section className="mt-3 border-t pt-2" aria-label="İkinci mali yetkili" data-testid="second-finance-approver">
      <div className="text-xs font-medium">İkinci mali yetkili</div>
      <p className="text-[10px] text-muted-foreground">
        Ödeme, dağıtım, masraf ve mali bildirim gibi ikinci kişi onayı isteyen işlemleri yalnız mali yetki sahibi ile bu kişi onaylar. Büroda en
        çok bir kişi olabilir. Müvekkillerin mali bilgisini görme izni ayrıca verilir.
      </p>
      <p className={`mt-1 text-[11px] ${isPerson ? "text-green-700" : recorded || !assigned ? "text-amber-700" : ""}`}>{status}</p>
      {error && <p className="mt-1 text-xs text-red-600" role="alert">{error}</p>}
      {authority.canManage && (recorded ? (
        <button
          type="button" className="mt-1 text-[11px] underline disabled:opacity-50" disabled={disabled || busy}
          onClick={() => void run(() => api.revokeWorkScopePermission({ personType, personId, key: KEY }), "İzin geri alınamadı.")}
        >
          İkinci mali yetkiyi geri al
        </button>
      ) : !assigned && (
        <button
          type="button" className="mt-1 rounded border bg-white px-2 py-1 text-xs disabled:opacity-50" disabled={disabled || busy}
          onClick={() => void run(() => api.setWorkScopePermission({ personType, personId, key: KEY, effect: "ALLOW" }), "İzin kaydedilemedi.")}
        >
          Bu kişiyi ikinci mali yetkili yap
        </button>
      ))}
    </section>
  );
}
