"use client";

import { useEffect, useState } from "react";
import { JudgmentForm } from "./JudgmentForm";

/**
 * Dosya sayfasında ilamlı takibin dayandığı belge (owner kararı 27.12.2026, soru 21). Kapalı gelir; bilgi bölüm açılınca okunur.
 * Zorunlu alanları eksik belge türünde takip talebi ve icra emri üretilmez.
 */
export function CaseBasisDocumentCard({ caseId }: { caseId: string }) {
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [caseId]);
  return (
    <div className="mb-2 rounded border bg-white p-2 text-[11px]">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center justify-between gap-2">
        <span className="font-semibold text-gray-700">İlam ya da ilam niteliğindeki belge</span>
        <span className="text-[10px] text-blue-600">{open ? "Gizle" : "Göster"}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          <p className="text-gray-600">Yalnız ilamlı takipte ve icra emrinde kullanılır. Belge türünün zorunlu bilgileri tamamlanmadan belge üretilmez.</p>
          <JudgmentForm key={caseId} caseId={caseId} />
        </div>
      )}
    </div>
  );
}
