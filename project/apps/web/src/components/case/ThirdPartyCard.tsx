"use client";

import { useState } from "react";
import { ThirdPartyPanel } from "@/components/debtor/ThirdPartyPanel";

interface CaseDebtorLink {
  /** Dosyadaki borçlu kaydı (caseDebtorId); 89 kayıtları buna bağlıdır. */
  id: string;
  lifecycleStatus?: string;
  debtorLawyerName?: string | null;
  debtor: { name: string; displayName?: string };
}

const nameOf = (link: CaseDebtorLink) => link.debtor.displayName || link.debtor.name;

/**
 * Üçüncü şahıslar, 89 ihbarnamesi tebliğ günleri ve borçlunun başka dosyalarındaki alacağı.
 * Kapalı gelir; kayıtlar yalnız açılınca okunur. Kayıtlar borçluya bağlı olduğundan birden çok borçluda önce borçlu seçilir.
 *
 * <remarks>Çağrıldığı yerler: app/(dashboard)/cases/[id]/page.tsx (dosya sayfası)</remarks>
 */
export function ThirdPartyCard({ caseId, debtors }: { caseId: string; debtors: CaseDebtorLink[] }) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const selected = debtors.find((link) => link.id === selectedId) ?? debtors[0];
  return (
    <div className="bg-white border border-[#E5E7EB] rounded-lg shadow-[0_1px_2px_rgba(0,0,0,0.04)] p-3">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="w-full flex items-center justify-between gap-2">
        <div className="text-left">
          <h4 className="text-[11px] font-semibold text-gray-700">Üçüncü Şahıslar ve Alacak Haczi (89 İhbarnamesi)</h4>
          <p className="text-[9px] text-gray-400">Banka, işveren, kiracı kayıtları; ihbarname ve tebliğ günleri; borçlunun alacaklı olduğu dosyalar.</p>
        </div>
        <span className="text-[10px] text-blue-600 whitespace-nowrap">{open ? "▲ Gizle" : "▼ Göster"}</span>
      </button>
      {open && !selected && <p className="mt-2 text-xs text-gray-600">Üçüncü şahıs kaydı borçluya bağlanır; önce dosyaya borçlu ekleyin.</p>}
      {open && selected && (
        <div className="mt-2 space-y-2">
          {debtors.length > 1 && (
            <label className="flex flex-wrap items-center gap-2 text-xs text-gray-700">
              Borçlu
              <select value={selected.id} onChange={(e) => setSelectedId(e.target.value)} className="min-w-0 max-w-full rounded border px-2 py-1">
                {debtors.map((link) => (
                  <option key={link.id} value={link.id}>{nameOf(link)}{link.lifecycleStatus === "PASSIVE" ? " (Pasif)" : ""}</option>
                ))}
              </select>
            </label>
          )}
          <ThirdPartyPanel key={selected.id} caseId={caseId} caseDebtorId={selected.id} debtorName={nameOf(selected)} debtorLawyerName={selected.debtorLawyerName} />
        </div>
      )}
    </div>
  );
}
