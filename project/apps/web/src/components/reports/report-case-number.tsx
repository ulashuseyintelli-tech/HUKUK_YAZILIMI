import { api } from "@/lib/api";
import { buildApiHttpError, type ApiHttpError } from "@/lib/api-error";

/** Rapor ekranında yazılan numarayı taşıyan, kullanıcının görebildiği dosya. */
export interface ReportCaseMatch {
  id: string;
  fileNumber: string;
  executionFileNumber?: string | null;
  clientName?: string | null;
}

export type ReportCaseResult<T> = { data: T } | { choices: ReportCaseMatch[] };

export const CASE_NOT_FOUND_TEXT = "Dosya bulunamadı";

/**
 * Büro ya da icra dosya numarası → kullanıcının görebildiği dosyalar (tam eşleşme; kapsam sunucudadır).
 * /// <remarks>Çağrıldığı yerler: loadByCaseNumber(), CollectionHistoryReport.loadReport()</remarks>
 */
export async function findReportCases(text: string): Promise<ReportCaseMatch[]> {
  const res = await api.get(`/reports/cases-with-summary?fileNo=${encodeURIComponent(text.trim())}`);
  return res?.data?.data ?? [];
}

/**
 * Raporu dosya numarasıyla açar. Tek eşleşmede rapor döner, birden çoksa seçim döner; kendiliğinden seçilmez.
 * Eğik çizgisiz metin önce olduğu gibi denenir (eski kimlikle açma sürer). Bulunmayan ve görülemeyen dosyanın yanıtı aynıdır.
 * /// <remarks>Çağrıldığı yerler: CaseDebtReport.loadReport(), InterestReport.loadReport()</remarks>
 */
export async function loadByCaseNumber<T>(text: string, load: (caseId: string) => Promise<T>): Promise<ReportCaseResult<T>> {
  let notFound: unknown = buildApiHttpError({ message: CASE_NOT_FOUND_TEXT }, 404);
  // Yalnız noktadan oluşan metin adreste üst klasör sayılır; kimlik olarak denenmez
  if (!text.includes("/") && !/^\.+$/.test(text.trim())) {
    try {
      return { data: await load(encodeURIComponent(text.trim())) };
    } catch (error) {
      if ((error as ApiHttpError)?.status !== 404) throw error;
      notFound = error;
    }
  }
  const matches = await findReportCases(text);
  if (matches.length === 0) throw notFound;
  return matches.length === 1 ? { data: await load(matches[0].id) } : { choices: matches };
}

/**
 * Aynı numarayı taşıyan dosyalar arasından seçim.
 * /// <remarks>Çağrıldığı yerler: CaseDebtReport, InterestReport, CollectionHistoryReport</remarks>
 */
export function CaseNumberChoices({ choices, onPick }: { choices: ReportCaseMatch[]; onPick: (caseId: string) => void }) {
  if (choices.length === 0) return null;
  return (
    <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
      <p className="text-amber-900">Bu numarayı taşıyan birden çok dosya var; birini seçin.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {choices.map((match) => (
          <button key={match.id} type="button" onClick={() => onPick(match.id)} className="rounded border bg-white px-3 py-1 text-left hover:bg-gray-50">
            {[match.fileNumber, match.executionFileNumber && `İcra No ${match.executionFileNumber}`, match.clientName].filter(Boolean).join(" · ")}
          </button>
        ))}
      </div>
    </div>
  );
}
