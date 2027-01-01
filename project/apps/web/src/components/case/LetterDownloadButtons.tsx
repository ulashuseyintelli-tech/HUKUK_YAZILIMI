"use client";

import { useState } from "react";
import { FileText } from "lucide-react";
import { api, type CaseLetter, type LetterFormat } from "@/lib/api";
import { toActionError } from "@/lib/action-error";

const PENDING_CODE = "RESMI_METIN_ONAY_BEKLIYOR";

interface LetterDownloadButtonsProps {
  caseId?: string;
  letter: CaseLetter;
  /** Belgeye yazılacak bilgiler; PDF, Word ve taslak aynı bilgiyi gönderir. */
  body: Record<string, unknown>;
  /** İnen dosyanın uzantısız adı. */
  filename: string;
  label: string;
  /** Belgenin bilgisi eksik: hiçbir düğme çalışmaz. */
  disabled?: boolean;
  /** Metnin onay beklediği baştan biliniyor: kesin belge kapalı, taslak açık. */
  textPending?: boolean;
  onError: (message: string) => void;
}

/**
 * Haciz, satış, 89 ve alacak haczi belgesinin PDF / Word düğmeleri. Metin onay bekliyorsa yalnız her sayfası taslak ibareli belge alınır;
 * sunucu da kesin belgeyi durdurur.
 */
/// <remarks>Çağrıldığı yerler: ThirdPartyPanel (89 ihbarnamesi, alacak haczi talebi), SeizureLetterCard (haciz müzekkeresi, satış talebi).</remarks>
export function LetterDownloadButtons({ caseId, letter, body, filename, label, disabled = false, textPending = false, onError }: LetterDownloadButtonsProps) {
  const [busy, setBusy] = useState(false);
  const [stoppedFor, setStoppedFor] = useState<string | null>(null);
  const key = JSON.stringify([letter, body]);
  const showDraft = textPending || stoppedFor === key; // başka bilgi girilince eski ret geçersizdir

  const download = async (format: LetterFormat, draft: boolean) => {
    if (!caseId) {
      onError("Belge oluşturmak için dosya detay sayfasından erişin.");
      return;
    }
    setBusy(true);
    try {
      const url = URL.createObjectURL(await api.downloadCaseLetter(caseId, letter, body, format, draft));
      const link = document.createElement("a");
      link.href = url;
      link.download = `${draft ? "ONAY-BEKLEYEN-TASLAK-" : ""}${filename}.${format}`;
      link.click();
      URL.revokeObjectURL(url);
      if (!draft) setStoppedFor(null);
    } catch (cause) {
      const { code, message } = toActionError(cause, "Belge oluşturulamadı");
      if (code === PENDING_CODE) setStoppedFor(key);
      onError(message);
    } finally {
      setBusy(false);
    }
  };

  const closed = disabled || busy;
  const secondary = "px-2 py-1.5 text-xs border rounded-lg text-purple-700 hover:bg-purple-50 disabled:opacity-50";
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" disabled={closed || textPending} onClick={() => void download("pdf", false)} className="px-3 py-1.5 bg-purple-500 text-white text-xs rounded-lg hover:bg-purple-600 disabled:opacity-50 flex items-center gap-1">
        <FileText className="h-3 w-3" />
        {label}
      </button>
      <button type="button" disabled={closed || textPending} onClick={() => void download("docx", false)} className={secondary}>Word</button>
      {showDraft && (
        <>
          <button type="button" disabled={closed} onClick={() => void download("pdf", true)} className={secondary}>PDF taslağı gör</button>
          <button type="button" disabled={closed} onClick={() => void download("docx", true)} className={secondary}>Word taslağı gör</button>
        </>
      )}
    </div>
  );
}
