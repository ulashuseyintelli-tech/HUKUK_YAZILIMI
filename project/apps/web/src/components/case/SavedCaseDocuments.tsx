"use client";

import { useEffect, useState } from "react";
import { resolveApiBaseUrl } from "@/lib/api-base-url";
import { reportClientError } from "@/lib/error-reporter";
import { OLD_DOCUMENT_INTEREST_TEXT, UNVERIFIED_INTEREST_CODE } from "@/components/interest/UnverifiedInterestNotice";

interface SavedDocument {
  id: string;
  documentType: string;
  format: string;
  status: string;
  filePath?: string | null;
  fileName?: string | null;
  createdAt: string;
  interestUnverified?: boolean;
}

const TYPES: Record<string, string> = { TAKIP_TALEBI: "Takip talebi", ODEME_EMRI: "Ödeme emri", ICRA_EMRI: "İcra emri" };
const headers = () => {
  const token = localStorage.getItem("token") ?? sessionStorage.getItem("token");
  return { Authorization: `Bearer ${token}` };
};

/**
 * Dosyanın diskte kayıtlı eski belgeleri. Doğrulanmamış faiz taşıyabilecek belge uyarıyla iner (owner kararı 27.12.2026, soru 56-A).
 * Kayıtlı belge yoksa bölüm görünmez.
 * /// <remarks>Çağrıldığı yerler: DocumentGenerator</remarks>
 */
export function SavedCaseDocuments({ caseId }: { caseId: string }) {
  const [documents, setDocuments] = useState<SavedDocument[]>([]);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setDocuments([]);
    setMessage(null);
    void (async () => {
      try {
        const response = await fetch(`${resolveApiBaseUrl()}/api/template-engine/cases/${caseId}/documents`, { headers: headers() });
        if (!response.ok) throw new Error(String(response.status));
        const rows: unknown = await response.json();
        if (active && Array.isArray(rows)) setDocuments((rows as SavedDocument[]).filter((row) => row.status === "READY" && row.filePath));
      } catch {
        reportClientError({ level: "WARN", message: "okuma hatasi: SavedCaseDocuments", metadata: { safeErrorCode: "READ_FAILED" } });
        if (active) setMessage("Kayıtlı eski belgeler okunamadı.");
      }
    })();
    return () => { active = false; };
  }, [caseId]);

  const download = async (document_: SavedDocument) => {
    setMessage(null);
    try {
      const response = await fetch(`${resolveApiBaseUrl()}/api/template-engine/documents/${document_.id}/download`, { headers: headers() });
      if (!response.ok) {
        const reason = await response.json().catch(() => null);
        setMessage(reason?.code === "ESKI_BELGE_METNI_ONAYSIZ" ? reason.message : "Kayıtlı belge indirilemedi.");
        return;
      }
      const warned = response.headers.get("X-Faiz-Uyari") === UNVERIFIED_INTEREST_CODE;
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = document_.fileName || `belge.${document_.format.toLowerCase()}`;
      link.click();
      URL.revokeObjectURL(url);
      setMessage(warned ? `Belge indirildi. ${OLD_DOCUMENT_INTEREST_TEXT}` : "Belge indirildi.");
    } catch {
      setMessage("Kayıtlı belge indirilemedi.");
    }
  };

  if (documents.length === 0 && !message) return null;
  return (
    <section aria-label="Kayıtlı eski belgeler" className="mt-4 border-t pt-3 text-sm">
      <h4 className="font-medium">Kayıtlı eski belgeler</h4>
      {documents.some((row) => row.interestUnverified) && <p role="note" className="mt-1 text-amber-800">{OLD_DOCUMENT_INTEREST_TEXT}</p>}
      <ul className="mt-1 space-y-1">
        {documents.map((row) => (
          <li key={row.id}>
            {TYPES[row.documentType] ?? row.documentType} · {row.format} · {new Date(row.createdAt).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" })}{" "}
            <button type="button" className="underline" onClick={() => void download(row)}>{row.interestUnverified ? "Uyarıyla indir" : "İndir"}</button>
          </li>
        ))}
      </ul>
      {message && <p role="status" className="mt-1">{message}</p>}
    </section>
  );
}
