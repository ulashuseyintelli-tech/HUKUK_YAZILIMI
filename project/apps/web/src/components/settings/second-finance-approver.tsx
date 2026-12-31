"use client";

// Owner kararı 27.12.2026, soru 51 (B): kişi kartında "İkinci mali yetkili". Ödeme, dağıtım, masraf ve mali bildirim gibi ikinci kişi onayı
// isteyen işlemleri yalnız mali yetki sahibi ile bu kişi onaylar. İzni yalnız mali yetki sahibi verir ve geri alır; kendisine veremez.
// Owner kararı 31.12.2026, S2: atama, değiştirme ve görevden alma gerekçe ister; geçmiş görünür; görevden alınanın yürütülmemiş onayları
// yeniden onaya döner. İkinci yetkili personel olabilir (müvekkile giden mali ileti hariç) ve sistem yöneticisi olmaz.
// Kuralı sunucu uygular (office.finance.second_approver); burada yalnız durum ve neden gösterilir.
// Kullanıldığı yer: work-scope-permission-card.tsx.

import { useEffect, useState } from "react";
import { api, type FinanceAuthorityHistory, type WorkScopePermissionState } from "@/lib/api";
import { toActionError } from "@/lib/action-error";
import { formatDateTime } from "@/lib/utils";

const KEY = "office.finance.second_approver" as const;

const reopenedText = (count: number) => `Önceki yetkilinin verdiği ${count} onay geçersizleşti ve yeniden onaya döndü.`;

/** Mali yetki geçmişi; açılınca okunur, `version` değişince yenilenir. Kullanıldığı yer: SecondFinanceApprover. */
function AuthorityHistory({ version }: { version: number }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<FinanceAuthorityHistory | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open) return;
    let current = true;
    setFailed(false);
    api.getFinanceAuthorityHistory().then(
      (result) => { if (current) setData(result); },
      () => { if (current) { setData(null); setFailed(true); } },
    );
    return () => { current = false; };
  }, [open, version]);

  return (
    <details className="mt-2 text-[11px]" open={open}>
      <summary className="cursor-pointer underline" onClick={(e) => { e.preventDefault(); setOpen(!open); }}>Mali yetki geçmişi</summary>
      {open && failed && <p className="mt-1 text-red-600">Mali yetki geçmişi okunamadı.</p>}
      {open && !failed && !data && <p className="mt-1">Yükleniyor…</p>}
      {open && data && (data.items.length + data.managers.length === 0 ? <p className="mt-1">Kayıt yok.</p> : (
        <ul className="mt-1 max-h-48 space-y-1 overflow-y-auto" aria-label="Mali yetki geçmişi">
          {data.items.map((row) => (
            <li key={row.id}>
              {formatDateTime(row.at)} — {row.personName} {row.action === "ASSIGNED" ? "ikinci mali yetkili yapıldı" : "ikinci mali yetkilikten alındı"}.
              {" "}Gerekçe: {row.reason}. İşlemi yapan: {row.actorName}.
              {row.reopenedApprovals > 0 && ` ${row.reopenedApprovals} onay geçersizleşti ve yeniden onaya döndü.`}
            </li>
          ))}
          {data.managers.map((row) => (
            <li key={row.id}>
              {formatDateTime(row.from)}{row.until ? ` – ${formatDateTime(row.until)}` : ""} — {row.personName} mali yetki sahibi (kurulum adımıyla yazılır, bu ekrandan değişmez).
              {row.reason && ` Gerekçe: ${row.reason}`}
            </li>
          ))}
        </ul>
      ))}
    </details>
  );
}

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
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  // Sunucu, yetkisi geçersizleşmiş başka bir kaydı bildirdi: durum "belirlenmedi" görünse de atama değiştirme ister.
  const [existing, setExisting] = useState(false);
  const { assigned, isPerson, recorded } = authority.secondApprover;
  const replacing = assigned || existing;
  const off = disabled || busy;
  const written = reason.trim();

  const run = async (work: () => Promise<{ reopenedApprovals?: number }>, fallback: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { reopenedApprovals = 0 } = await work();
      setReason("");
      setExisting(false);
      setVersion((value) => value + 1);
      if (reopenedApprovals > 0) setNotice(reopenedText(reopenedApprovals));
      await onChanged();
    } catch (e: unknown) {
      const { message, code } = toActionError(e, fallback);
      setError(message);
      if (code === "SECOND_FINANCE_APPROVER_EXISTS") setExisting(true);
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
        çok bir kişi olabilir. Müvekkillerin mali bilgisini görme izni ayrıca verilir. Bu yetki sistem yöneticiliği vermez. Görevden alınan
        ya da değiştirilen kişinin onayladığı, henüz yürütülmemiş işlemler yeniden onaya döner.
      </p>
      {personType === "staff" && (
        <p className="text-[10px] text-muted-foreground">
          Personel ikinci mali yetkili ödeme, dağıtım ve masrafı onaylar; müvekkile giden mali iletileri onaylayamaz, onları avukat onaylar.
          Onaylanan işlemi avukat kesinleştirir.
        </p>
      )}
      <p className={`mt-1 text-[11px] ${isPerson ? "text-green-700" : recorded || !assigned ? "text-amber-700" : ""}`}>{status}</p>
      {error && <p className="mt-1 text-xs text-red-600" role="alert">{error}</p>}
      {notice && <p className="mt-1 text-xs text-amber-700" role="status">{notice}</p>}
      {authority.canManage && (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <input
            className="min-w-48 flex-1 rounded border bg-white px-2 py-1 text-xs" aria-label="Gerekçe (zorunlu)" placeholder="Gerekçe (zorunlu)" maxLength={1000}
            value={reason} disabled={off} onChange={(e) => setReason(e.target.value)}
          />
          {recorded ? (
            <button
              type="button" className="text-[11px] underline disabled:opacity-50" disabled={off || !written}
              onClick={() => void run(() => api.revokeWorkScopePermission({ personType, personId, key: KEY, reason: written }), "İzin geri alınamadı.")}
            >
              İkinci mali yetkiyi geri al
            </button>
          ) : (
            <button
              type="button" className="rounded border bg-white px-2 py-1 text-xs disabled:opacity-50" disabled={off || !written}
              onClick={() => void run(
                () => api.setWorkScopePermission({ personType, personId, key: KEY, effect: "ALLOW", reason: written, ...(replacing ? { replaceExisting: true as const } : {}) }),
                "İzin kaydedilemedi.",
              )}
            >
              {replacing ? "İkinci mali yetkiliyi bu kişiyle değiştir" : "Bu kişiyi ikinci mali yetkili yap"}
            </button>
          )}
        </div>
      )}
      <AuthorityHistory version={version} />
    </section>
  );
}
