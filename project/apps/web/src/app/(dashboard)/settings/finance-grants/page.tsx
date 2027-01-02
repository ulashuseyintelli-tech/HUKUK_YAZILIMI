"use client";

// Owner kararı 31.12.2026, S17 (A): etkin mali izinlerin ve eski mali işaretlerin salt okunur listesi. Yalnız büronun mali yetki sahibi
// okur (GET /office/view-all-permissions/finance-grants); kararı sunucu verir. Bu ekran hiçbir izni değiştirmez.
// Kullanıldığı yer: menü > Ayarlar > Mali İzinler.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, type FinanceGrantReport } from "@/lib/api";
import { formatDateTime } from "@/lib/utils";

const KIND: Record<FinanceGrantReport["grants"][number]["kind"], string> = {
  MANAGER: "Mali yetki sahibi", SECOND_APPROVER: "İkinci mali yetkili", CLIENT_VIEW: "Müvekkil mali bilgisini görme",
};
const FLAG: Record<string, string> = {
  canSeeFinance: "Mali bilgi işareti: dosyada düzenleme izni de varsa alacak kalemi ekler ve değiştirir",
  canApproveFinance: "Mali onay işareti: bugün hiçbir işlemi açmaz",
  canPrepareCollectionDisposition: "Dağıtım hazırlama işareti: muhasebe personeline mali bildirim hazırlatır",
  canViewFinance: "Dosyada mali görme işareti: müvekkilin mali bilgisini açmaz",
  canEditFinance: "Dosyada mali düzenleme izni: alacak kalemi ekler ve değiştirir",
};
type State = { kind: "loading" } | { kind: "denied" } | { kind: "error" } | { kind: "ready"; report: FinanceGrantReport };
const CELL = "px-3 py-2 align-top";
const oldGrant = (row: FinanceGrantReport["grants"][number]) => row.kind !== "MANAGER" && !row.byManager;

export default function FinanceGrantsPage() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [onlyOld, setOnlyOld] = useState(false);

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    try {
      const report = await api.getFinanceGrantReport();
      if (!Array.isArray(report?.grants) || !Array.isArray(report?.legacy)) throw new Error("Rapor okunamadı");
      setState({ kind: "ready", report });
    } catch (e: unknown) {
      setState({ kind: (e as { status?: number } | null)?.status === 403 ? "denied" : "error" });
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const report = state.kind === "ready" ? state.report : null;
  const old = report?.grants.filter(oldGrant) ?? [];
  const rows = onlyOld ? old : report?.grants ?? [];

  return (
    <main className="mx-auto max-w-6xl space-y-5 p-6">
      <header>
        <h1 className="text-xl font-semibold">Mali İzinler</h1>
        <p className="mt-1 text-sm text-gray-600">
          Etkin bütün mali izinler ve kişi kartlarında kalan eski mali işaretler. Bu ekran yalnız listeler; izin,{" "}
          <Link href="/settings/office" className="underline">Büro Ayarları</Link> içindeki kişi kartından geri alınır.
        </p>
      </header>
      {state.kind === "loading" && <p role="status">Yükleniyor…</p>}
      {state.kind === "denied" && <p role="note" className="text-sm text-amber-800">Bu listeyi yalnız büronun mali yetki sahibi görebilir; yönetici olmak yetmez.</p>}
      {state.kind === "error" && (
        <p role="alert" className="text-sm text-red-700">Mali izinler okunamadı. <button type="button" className="underline" onClick={() => void load()}>Tekrar dene</button></p>
      )}
      {report && (
        <>
          {old.length > 0 ? (
            <p role="note" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              {old.length} izni bugünkü mali yetki sahibi vermemiş. Bunlar hâlâ geçerlidir; gerekmeyenleri kişi kartından geri alın.
            </p>
          ) : <p className="text-sm text-green-800">Bütün izinleri bugünkü mali yetki sahibi vermiş.</p>}
          <section aria-label="Etkin mali izinler" className="overflow-x-auto rounded-lg border bg-white">
            <label className="flex items-center gap-2 border-b px-3 py-2 text-sm">
              <input type="checkbox" checked={onlyOld} onChange={(e) => setOnlyOld(e.target.checked)} />
              Yalnız mali yetki sahibinin vermediği izinler ({old.length})
            </label>
            <table className="w-full text-left text-sm">
              <thead className="bg-gray-50 text-xs text-gray-600">
                <tr>{["Kişi", "İzin", "Müvekkil", "Veren", "Başlangıç", "Bitiş", "Gerekçe"].map((title) => <th key={title} scope="col" className={CELL}>{title}</th>)}</tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((row) => (
                  <tr key={row.id} className={oldGrant(row) ? "bg-amber-50" : undefined}>
                    <td className={CELL}>{row.personName}{!row.accountActive && <span className="block text-xs text-gray-500">Hesabı kapalı</span>}</td>
                    <td className={CELL}>{KIND[row.kind]}{row.effect === "DENY" && <span className="block text-xs text-red-700">Açık ret (görmez)</span>}</td>
                    <td className={CELL}>{row.clientName ?? "—"}</td>
                    <td className={CELL}>{row.grantedByName}{oldGrant(row) && <span className="block text-xs text-amber-900">Mali yetki sahibi vermedi</span>}</td>
                    <td className={CELL}>{formatDateTime(row.from)}</td>
                    <td className={CELL}>{row.until ? formatDateTime(row.until) : "Süresiz"}</td>
                    <td className={CELL}>{row.reason || "Yazılmamış"}</td>
                  </tr>
                ))}
                {rows.length === 0 && <tr><td colSpan={7} className={CELL}>Kayıt yok.</td></tr>}
              </tbody>
            </table>
          </section>
          <section aria-label="Eski mali işaretler" className="rounded-lg border bg-white p-4 text-sm">
            <h2 className="font-semibold">Eski mali işaretler</h2>
            <p className="mt-1 text-gray-600">Kişi kartlarında ve dosya ekiplerinde duran işaretler. Hiçbiri müvekkilin tahsilat, ödeme, kalan ya da ekstre bilgisini açmaz.</p>
            {report.legacy.length === 0 ? <p className="mt-2">Kayıt yok.</p> : (
              <ul className="mt-2 divide-y">
                {report.legacy.map((row) => (
                  <li key={`${row.cardType}:${row.cardId}`} className="py-2">
                    <span className="font-medium">{row.personName}</span> ({row.cardType === "STAFF" ? "personel" : `avukat, ${row.caseCount} dosyada`})
                    <ul className="ml-4 list-disc text-gray-700">{row.flags.map((flag) => <li key={flag}>{FLAG[flag] ?? flag}</li>)}</ul>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </main>
  );
}
