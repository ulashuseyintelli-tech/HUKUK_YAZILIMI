"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { toActionErrorMessage } from "@/lib/action-error";
import { getInterestRates, type RateHistoryRow, type RateList, type RateListRow, type RateListType } from "@/lib/api/interest-rates";

const day = (iso: string | null) => (iso ? iso.slice(0, 10).split("-").reverse().join(".") : "—");
const period = (row: { validFrom: string; validTo: string | null }) => `${day(row.validFrom)} – ${row.validTo ? day(row.validTo) : "bitişi yok"}`;
const percent = (rate: number) => `%${(rate * 100).toFixed(2).replace(".", ",")}`;
const title = (name: string) => name.charAt(0).toLocaleUpperCase("tr-TR") + name.slice(1);

const STATUS: Record<RateListRow["status"], { label: string; className: string }> = {
  KULLANILIR: { label: "Hesapta kullanılır", className: "bg-green-100 text-green-800" },
  DOGRULANMAMIS: { label: "Doğrulanmamış, kullanılmaz", className: "bg-amber-100 text-amber-800" },
  YERINE_GECILDI: { label: "Yerine yeni satır yazıldı", className: "bg-gray-100 text-gray-600" },
};
const ACTION: Record<RateHistoryRow["action"], string> = { EKLENDI: "Eklendi", YERINE_GECILDI: "Yerine yeni satır yazıldı" };

/** Büronun faiz oranı tablosu: yalnız gösterir, hiçbir düğmesi oran yazmaz. */
export default function InterestRatesPage() {
  const [list, setList] = useState<RateList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ text: string; denied: boolean } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setList(await getInterestRates());
    } catch (e) {
      setList(null); // okunamayan tablo yerine eski oran gösterilmez
      setError({ text: toActionErrorMessage(e, "Faiz oranları yüklenemedi."), denied: (e as { status?: number })?.status === 403 });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="p-6">
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-2xl font-bold">Faiz Oranları</h1>
        <button type="button" onClick={load} disabled={loading} className="flex items-center gap-2 px-3 py-2 border rounded-lg text-sm disabled:opacity-50">
          <RefreshCw className="w-4 h-4" /> Yenile
        </button>
      </div>
      <p className="mb-6 text-sm text-gray-600">
        Faiz hesapları ve belgeler bu tablodaki doğrulanmış oranları kullanır. O gün için doğrulanmış oran yoksa faiz hesaplanmaz; başka dönemin oranı kullanılmaz.
        Bu ekran yalnız gösterir. Eksik ya da yanlış oran için sistem yöneticinize başvurun.
      </p>

      {loading && <div className="p-8 text-center text-gray-500">Yükleniyor...</div>}

      {!loading && error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 flex items-center justify-between gap-3">
          <span>{error.text}</span>
          {!error.denied && (
            <button type="button" onClick={load} className="shrink-0 text-xs font-medium underline hover:text-red-900">
              Tekrar dene
            </button>
          )}
        </div>
      )}

      {!loading && list?.types.map((type) => <RateTypeSection key={type.interestType} type={type} />)}
    </div>
  );
}

function RateTypeSection({ type }: { type: RateListType }) {
  const heading = `oran-${type.interestType}`;
  return (
    <section aria-labelledby={heading} className="mb-8 bg-white rounded-lg border">
      <h2 id={heading} className="px-4 pt-4 text-lg font-semibold">{title(type.name)}</h2>

      {type.warnings.length > 0 && (
        <ul aria-label="Uyarılar" className="mx-4 mt-3 space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {type.warnings.map((warning) => (
            <li key={warning} className="flex gap-2">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden /> <span>{warning}</span>
            </li>
          ))}
        </ul>
      )}

      {type.startsOn && (
        <p className="mx-4 mt-3 text-sm text-gray-600">{day(type.startsOn)} gününden öncesi için oran yok; o günleri içeren faiz hesaplanmaz.</p>
      )}

      {type.rows.length === 0 ? (
        <p className="p-4 text-sm text-gray-500">Kayıtlı oran yok.</p>
      ) : (
        <div className="overflow-x-auto p-4">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-gray-600">
                <th scope="col" className="py-2 pr-4 font-medium">Dönem</th>
                <th scope="col" className="py-2 pr-4 font-medium">Yıllık oran</th>
                <th scope="col" className="py-2 pr-4 font-medium">Durum</th>
                <th scope="col" className="py-2 pr-4 font-medium">Kaynak</th>
                <th scope="col" className="py-2 font-medium">Doğrulama</th>
              </tr>
            </thead>
            <tbody>
              {type.rows.map((row) => (
                <tr key={row.id} className={`border-b last:border-0 align-top ${row.current ? "bg-blue-50" : ""}`}>
                  <td className="py-2 pr-4 whitespace-nowrap">
                    {period(row)}
                    {row.current && <span className="ml-2 text-xs font-medium text-blue-700">Bugün geçerli</span>}
                  </td>
                  <td className="py-2 pr-4 font-medium tabular-nums">{percent(row.annualRate)}</td>
                  <td className="py-2 pr-4">
                    <span className={`inline-block rounded px-2 py-0.5 text-xs ${STATUS[row.status].className}`}>{STATUS[row.status].label}</span>
                  </td>
                  <td className="py-2 pr-4">
                    {row.sourceUrl?.startsWith("https://") ? (
                      <a href={row.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-blue-700 underline">
                        {row.source ?? "Resmî kaynak"}
                      </a>
                    ) : (
                      row.source ?? "Kaynak kaydı yok"
                    )}
                    {row.gazetteDate && (
                      <div className="text-xs text-gray-500">
                        Resmî Gazete {day(row.gazetteDate)}{row.gazetteNumber ? `, sayı ${row.gazetteNumber}` : ""}
                      </div>
                    )}
                  </td>
                  <td className="py-2">
                    {row.verifiedAt ? day(row.verifiedAt) : "Doğrulanmamış"}
                    {row.verificationMethod && <div className="text-xs text-gray-500">{row.verificationMethod}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <details className="border-t px-4 py-3 text-sm">
        <summary className="cursor-pointer text-gray-700">Değişiklik geçmişi ({type.history.length})</summary>
        {type.history.length === 0 ? (
          <p className="mt-2 text-gray-500">Kayıtlı değişiklik yok. Geçmiş tutulmadan önce yazılmış satırlar burada görünmez.</p>
        ) : (
          <ul className="mt-2 space-y-1">
            {type.history.map((entry, i) => (
              <li key={`${entry.at}-${i}`}>
                {new Date(entry.at).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" })} · {ACTION[entry.action]}: {period(entry)}, {percent(entry.annualRate)}
                {entry.reason ? ` · Gerekçe: ${entry.reason}` : ""}
              </li>
            ))}
          </ul>
        )}
      </details>
    </section>
  );
}
