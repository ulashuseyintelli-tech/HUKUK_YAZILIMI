"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { turkeyToday } from "@/lib/turkey-calendar";
import { formatReportAmount } from "@/components/reports/report-interest-display";

interface DebtChangeCurrency {
  paraBirimi: string;
  durum: "ACIKLANDI" | "HESAPLANMADI" | "ACIKLANAMADI";
  neden?: string;
  ilkBorc: number | null;
  sonBorc: number | null;
  fark: number | null;
  faizler: { alacak: string; bolum: string; baslangic: string; bitis: string; gun: number; oranYuzde: number; matrah: number; tutar: number }[];
  tahsilatlar: { odemeId: string; gun: string; dusulen: number; artan: number; masraf: number; faiz: number; anapara: number }[];
  kalemler: { alacak: string; tutar: number }[];
  bekleyenTahsilatlar: { gun: string; tutar: number }[];
}
interface DebtChange {
  ilkGun: string;
  sonGun: string;
  paraBirimleri: DebtChangeCurrency[];
}

const gunYaz = (iso: string) => iso.split("-").reverse().join(".");
const oranYaz = (oran: number) => `%${oran.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;

function Satir({ ad, tutar, aciklama, kalin = false }: { ad: string; tutar: string; aciklama?: string; kalin?: boolean }) {
  return (
    <li className={`border-b py-1 last:border-0 ${kalin ? "font-semibold" : ""}`}>
      <p className="flex justify-between gap-2">
        <span className="break-words">{ad}</span>
        <span className="whitespace-nowrap">{tutar}</span>
      </p>
      {aciklama && <p className="break-words text-gray-600">{aciklama}</p>}
    </li>
  );
}

/**
 * İki gün arasındaki borç farkının kalem kalem açıklaması. Hesap sunucudadır; sayfa açılınca istek atılmaz, kullanıcı ister.
 *
 * Çağrıldığı yerler: HesapOzetiPanel (dosya Hesap Özeti), CaseDebtReport (dosya borç raporu).
 */
export function DebtChangePanel({ caseId, until }: { caseId: string; until?: string }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState(() => until || turkeyToday());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [change, setChange] = useState<DebtChange | null>(null);
  // Dosya ya da gün değişince eski sonuç kalmaz; geç gelen yanıt yeni seçimin altına yazılmaz
  const request = useRef(0);
  const reset = () => { request.current += 1; setChange(null); setError(""); setLoading(false); };
  useEffect(() => { reset(); setFrom(""); setTo(until || turkeyToday()); }, [caseId, until]);

  const load = async () => {
    reset();
    const mine = request.current;
    setLoading(true);
    try {
      const params = new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}) });
      const res = await api.get(`/reports/debt-change/${caseId}?${params}`);
      if (mine === request.current) setChange(res.data?.data ?? null);
    } catch (err) {
      if (mine === request.current) setError(toActionErrorMessage(err, "Borç farkı yüklenemedi"));
    } finally {
      if (mine === request.current) setLoading(false);
    }
  };

  return (
    <details className="mt-2 border-t pt-2 text-xs text-gray-700">
      <summary className="cursor-pointer font-medium text-blue-700">Borç neden değişti?</summary>
      <p className="py-1 text-gray-600">Takip talebi takip günündeki, haciz yazısı ve 89 ihbarnamesi yazıldığı gündeki borcu gösterir. Aradaki fark burada kalem kalem yazılır.</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col">İlk gün (boşsa takip günü)
          <input type="date" value={from} onChange={(e) => { reset(); setFrom(e.target.value); }} className="rounded border px-2 py-1" />
        </label>
        <label className="flex flex-col">Son gün
          <input type="date" value={to} onChange={(e) => { reset(); setTo(e.target.value); }} className="rounded border px-2 py-1" />
        </label>
        <button type="button" onClick={load} disabled={loading} className="rounded bg-blue-700 px-3 py-1.5 text-white disabled:opacity-50">
          {loading ? "Hesaplanıyor" : "Farkı göster"}
        </button>
      </div>
      {error && <p role="alert" className="py-1 text-red-700">{error}</p>}
      {change?.paraBirimleri.length === 0 && <p className="py-1">Dosyada borç kaydı yok.</p>}
      {change?.paraBirimleri.map((row) => {
        const yaz = (tutar: number | null) => formatReportAmount(tutar, row.paraBirimi);
        const farkYaz = (tutar: number) => `${tutar > 0 ? "+" : ""}${yaz(tutar)}`;
        return (
          <section key={row.paraBirimi} aria-label={`Borç farkı ${row.paraBirimi}`} className="mt-2">
            {row.neden && <p role="status" className="my-1 break-words rounded border border-amber-300 bg-amber-50 px-2 py-1.5 text-amber-900">{row.neden}</p>}
            <ul>
              <Satir ad={`${gunYaz(change.ilkGun)} günü borç`} tutar={yaz(row.ilkBorc)} kalin />
              {row.kalemler.map((x, i) => <Satir key={`k${i}`} ad={x.alacak} tutar={farkYaz(x.tutar)} />)}
              {row.faizler.map((x, i) => (
                <Satir
                  key={`f${i}`}
                  ad={x.bolum === "KAYITLI_FAIZ" ? `${x.alacak}: kayıtlı faiz` : `${x.alacak}: faiz, ${gunYaz(x.baslangic)} - ${gunYaz(x.bitis)}`}
                  tutar={farkYaz(x.tutar)}
                  aciklama={x.bolum === "KAYITLI_FAIZ" ? undefined : `${x.gun} gün, yıllık ${oranYaz(x.oranYuzde)}, matrah ${yaz(x.matrah)}`}
                />
              ))}
              {row.tahsilatlar.map((x) => (
                <Satir
                  key={x.odemeId}
                  ad={`${gunYaz(x.gun)} tahsilatı`}
                  tutar={farkYaz(-x.dusulen)}
                  aciklama={`Masrafa ${yaz(x.masraf)}, faize ${yaz(x.faiz)}, anaparaya ${yaz(x.anapara)} sayıldı.${x.artan > 0 ? ` Borcu aşan ${yaz(x.artan)} borca sayılmadı.` : ""}`}
                />
              ))}
              <Satir ad={`${gunYaz(change.sonGun)} günü borç`} tutar={yaz(row.sonBorc)} kalin />
            </ul>
            {row.fark !== null && <p className="py-1 font-medium">Fark: {farkYaz(row.fark)}</p>}
            {row.bekleyenTahsilatlar.map((x, i) => (
              <p key={i} className="text-amber-900">{gunYaz(x.gun)} günlü {yaz(x.tutar)} tahsilatın mahsubu bekliyor; borçtan düşülmedi.</p>
            ))}
          </section>
        );
      })}
    </details>
  );
}
