"use client";

import { useEffect, useState } from "react";
import { api, type DebtorListItemDTO } from "@/lib/api";

/** Muhatabı dosya borçlusu olan evrak; sunucudaki TO_DEBTOR_TYPES ile aynıdır. */
const TO_DEBTOR_TYPES = ["ODEME_EMRI", "ICRA_EMRI", "TAHLIYE_EMRI"];
/** 89 ihbarnamesinin muhatabı üçüncü kişidir; borçlu sorulmaz ve gönderilmez. */
const isThirdPartyNotice = (tebligatType: string) => tebligatType.startsWith("HACIZ_IHBARNAMESI_89");

/** Gövdeye yazılacak borçlu: ekranın bildiği borçlu, yoksa formda seçilen; evrak türü sonradan 89'a çevrilmişse seçim gönderilmez. */
export const debtorToSend = (tebligatType: string, known: string | undefined, chosen: string): string | undefined =>
  known ?? (isThirdPartyNotice(tebligatType) ? undefined : chosen || undefined);

interface CaseDebtorSelectProps {
  caseId: string;
  tebligatType: string;
  value: string;
  onChange: (caseDebtorId: string) => void;
  /** Kayıtlı tebligat: evrak, dosyadan sonra ayrılmış borçluya çıkmış olabilir. */
  recorded?: boolean;
}

/**
 * Tebligatın dosya borçlusu (R06b S21 K6–K8). Ödeme / icra / tahliye emrinde tek borçlu varsa bağı sunucu kurar ve alan çizilmez; birden
 * çoksa seçim zorunludur. Muhatabı belirsiz evrakta seçim isteğe bağlıdır. Kuralı sunucu uygular.
 */
export function CaseDebtorSelect({ caseId, tebligatType, value, onChange, recorded = false }: CaseDebtorSelectProps) {
  const [debtors, setDebtors] = useState<DebtorListItemDTO[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    const load = async () => {
      try {
        const { items } = await api.getCaseDebtors(caseId, { includePassive: recorded });
        if (current) setDebtors(items);
      } catch {
        if (current) setFailed(true);
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [caseId, recorded]);

  if (isThirdPartyNotice(tebligatType)) return null;
  if (failed) return <p className="text-xs text-amber-700">Borçlu listesi yüklenemedi. Dosyada birden çok borçlu varsa formu kapatıp yeniden açın.</p>;
  const required = TO_DEBTOR_TYPES.includes(tebligatType);
  if (!debtors?.length || (required && debtors.length === 1)) return null;
  return (
    <label className="block text-sm font-medium">
      Borçlu{required && " *"}
      <select value={value} onChange={(e) => onChange(e.target.value)} required={required} className="mt-1 w-full px-3 py-2 border rounded-lg font-normal">
        <option value="">{required ? "Tebligatın borçlusunu seçin" : "Borçlu dışında muhatap"}</option>
        {debtors.map((debtor) => (
          <option key={debtor.caseDebtorId} value={debtor.caseDebtorId}>
            {debtor.displayName}
            {debtor.lifecycleStatus === "PASSIVE" ? " (pasif)" : ""}
          </option>
        ))}
      </select>
    </label>
  );
}
