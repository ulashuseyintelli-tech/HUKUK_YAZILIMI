import { AlertTriangle } from "lucide-react";

/** Sunucunun belge / UYAP çıktısı yanıtına eklediği uyarılar: borçlu adresi (FINAL R04 ADR-3) ve takip yolu. */
export function AddressWarningList({ warnings }: { warnings?: string[] }) {
  if (!warnings?.length) return null;
  return (
    <ul role="status" className="p-2 bg-amber-50 border border-amber-200 rounded text-xs text-amber-800 space-y-1">
      {warnings.map((warning) => (
        <li key={warning} className="flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 text-amber-600 flex-shrink-0" />
          <span>{warning}</span>
        </li>
      ))}
    </ul>
  );
}
