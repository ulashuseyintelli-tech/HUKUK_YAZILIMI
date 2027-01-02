"use client";

import { useState } from "react";
import { toActionErrorMessage } from "@/lib/action-error";
import { getRateDocument } from "@/lib/api/interest-rates";
import { downloadVerified } from "@/lib/verified-download";

const EXTENSION: Record<string, string> = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" };

/** Oranın saklanan kaynak belgesini indirir; hata yanında görünür. Çağrıldığı yerler: Faiz Oranları sayfası, RateProposalsPanel. */
export function RateDocumentButton({ id }: { id: string }) {
  const [error, setError] = useState<string | null>(null);
  const download = async () => {
    setError(null);
    try {
      const blob = await getRateDocument(id);
      const fileName = `resmi-kaynak-belgesi.${EXTENSION[blob.type] ?? "txt"}`;
      const result = downloadVerified(blob, { fileName, fallbackFileName: fileName });
      if (!result.ok) setError(result.message);
    } catch (e) {
      setError(toActionErrorMessage(e, "Kaynak belgesi indirilemedi."));
    }
  };
  return (
    <div className="text-xs">
      <button type="button" onClick={download} className="text-blue-700 underline">Kaynak belgesini indir</button>
      {error && <p role="alert" className="text-red-700">{error}</p>}
    </div>
  );
}
