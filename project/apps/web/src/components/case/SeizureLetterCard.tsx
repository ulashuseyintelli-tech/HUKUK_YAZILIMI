"use client";

import { useState } from "react";
import { LetterDownloadButtons } from "./LetterDownloadButtons";

interface CaseDebtorLink {
  id: string;
  lifecycleStatus?: string;
  debtor: { name: string; displayName?: string };
}

const KINDS = {
  BANK: { title: "Banka haczi", label: "Haciz müzekkeresi", field: "bankName", question: "Banka adı", required: true },
  VEHICLE: { title: "Araç haczi", label: "Haciz müzekkeresi", field: "plate", question: "Araç plakası", required: true },
  PROPERTY: { title: "Taşınmaz haczi", label: "Haciz müzekkeresi", field: "description", question: "Taşınmaz (isteğe bağlı)", required: false },
  SALARY: { title: "Maaş haczi", label: "Haciz müzekkeresi", field: "employer", question: "İşverenin adı", required: true },
  SALE: { title: "Satış talebi", label: "Satış talebi", field: "items", question: "Satışı istenen mallar (her satıra bir mal)", required: true },
} as const;
type Kind = keyof typeof KINDS;

/**
 * Haciz müzekkeresi ve satış talebi belgeleri. Yalnız belge üretir: haciz kaydı açmaz, kimseye göndermez.
 */
/// <remarks>Çağrıldığı yerler: app/(dashboard)/cases/[id]/page.tsx (dosya sayfası).</remarks>
export function SeizureLetterCard({ caseId, debtors }: { caseId: string; debtors: CaseDebtorLink[] }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<Kind>("BANK");
  const [detail, setDetail] = useState("");
  const [debtorId, setDebtorId] = useState("");
  const [assetKind, setAssetKind] = useState("");
  const [expensesPaid, setExpensesPaid] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { label, field, question, required } = KINDS[kind];
  const active = debtors.filter((link) => link.lifecycleStatus !== "PASSIVE");
  const caseDebtorId = active.length === 1 ? active[0].id : debtorId;
  const value = detail.trim();
  const target = kind === "SALE"
    ? { assetDetails: { items: value.split("\n").map((item) => item.trim()).filter(Boolean), assetKind, expensesPaid } }
    : { targetType: kind, targetDetails: value ? { [field]: value } : {} };
  const change = (apply: () => void) => { setError(null); apply(); };

  return (
    <div className="bg-white border border-[#E5E7EB] rounded-lg shadow-[0_1px_2px_rgba(0,0,0,0.04)] p-3">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="w-full flex items-center justify-between gap-2">
        <div className="text-left">
          <h4 className="text-[11px] font-semibold text-gray-700">Haciz Müzekkeresi ve Satış Talebi</h4>
          <p className="text-[9px] text-gray-400">Banka, araç, taşınmaz, maaş haczi ve satış talebi belgeleri (PDF, Word). Yalnız belge hazırlar; gönderim yapmaz.</p>
        </div>
        <span className="text-[10px] text-blue-600 whitespace-nowrap">{open ? "▲ Gizle" : "▼ Göster"}</span>
      </button>
      {open && active.length === 0 && <p className="mt-2 text-xs text-gray-600">Belge bir borçlu için hazırlanır; dosyada aktif borçlu yok.</p>}
      {open && active.length > 0 && (
        <div className="mt-2 space-y-2 text-xs text-gray-700">
          <label className="flex flex-wrap items-center gap-2">
            Belge
            <select value={kind} onChange={(e) => change(() => { setKind(e.target.value as Kind); setDetail(""); setAssetKind(""); setExpensesPaid(false); })} className="rounded border px-2 py-1">
              {(Object.keys(KINDS) as Kind[]).map((key) => <option key={key} value={key}>{KINDS[key].title}</option>)}
            </select>
          </label>
          {active.length > 1 && (
            <label className="flex flex-wrap items-center gap-2">
              Borçlu
              <select value={debtorId} onChange={(e) => change(() => setDebtorId(e.target.value))} className="min-w-0 max-w-full rounded border px-2 py-1">
                <option value="">Seçin</option>
                {active.map((link) => <option key={link.id} value={link.id}>{link.debtor.displayName || link.debtor.name}</option>)}
              </select>
            </label>
          )}
          <label className="flex flex-wrap items-center gap-2">
            {question}
            {kind === "SALE"
              ? <textarea value={detail} onChange={(e) => change(() => setDetail(e.target.value))} rows={3} className="w-full rounded border px-2 py-1" />
              : <input value={detail} onChange={(e) => change(() => setDetail(e.target.value))} className="min-w-0 flex-1 rounded border px-2 py-1" />}
          </label>
          {kind === "SALE" && (
            <>
              <label className="flex flex-wrap items-center gap-2">
                Malın türü
                <select value={assetKind} onChange={(e) => change(() => { setAssetKind(e.target.value); setExpensesPaid(false); })} className="rounded border px-2 py-1">
                  <option value="">Seçin</option>
                  <option value="DIGER">Araç dışındaki mallar</option>
                  <option value="ARAC">Araç (ayrı talep hazırlayın)</option>
                </select>
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={expensesPaid} onChange={(e) => change(() => setExpensesPaid(e.target.checked))} />
                {assetKind === "ARAC" ? "Muhafaza, kıymet takdiri ve satış giderlerinin tamamı peşin yatırıldı" : "Kıymet takdiri ve satış giderlerinin tamamı peşin yatırıldı"}
              </label>
              {!expensesPaid && <p className="text-[10px] text-gray-500">İşaretlenmezse belgeye giderlerin yatırıldığı yazılmaz.</p>}
            </>
          )}
          <LetterDownloadButtons
            caseId={caseId}
            letter={kind === "SALE" ? "sale-request" : "seizure-notice"}
            body={{ ...target, caseDebtorId }}
            filename={kind === "SALE" ? "satis-talebi" : "haciz-muzekkeresi"}
            label={label}
            disabled={!caseDebtorId || (required && !value) || (kind === "SALE" && !assetKind)}
            onError={setError}
          />
          {error && <p role="alert" className="text-red-700">{error}</p>}
        </div>
      )}
    </div>
  );
}
