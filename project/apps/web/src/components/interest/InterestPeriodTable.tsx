"use client";

/**
 * Faizin dönem dönem dökümü: gün, oran, matrah, tutar ve oranın kaynağı. Değerler sunucudan gelir; burada hesap yapılmaz.
 *
 * Çağrıldığı yerler: ProfessionalClaimItemForm (sihirbaz ön izlemesi), MotorHesabiPanel (dosya Hesap Özeti).
 */
export interface InterestPeriodRow {
  /** YYYY-MM-DD */
  baslangic: string;
  /** YYYY-MM-DD; bu gün faize dahil değildir. */
  bitis: string;
  gun: number;
  /** Yıllık yüzde */
  oranYuzde: number;
  matrah: number;
  tutar: number;
  kaynak: string | null;
  /** Birden çok alacak varsa dönemin alacağı */
  alacak?: string | null;
}

const gunYaz = (iso: string) => iso.slice(0, 10).split("-").reverse().join(".");
const oranYaz = (oran: number) => `%${oran.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;

interface Props {
  baslik: string;
  donemler: InterestPeriodRow[];
  tutarYaz: (tutar: number) => string;
  /** Dar sütun: tablo yerine her dönem alt alta yazılır (yana kaydırma gerekmez). */
  dar?: boolean;
}

export function InterestPeriodTable({ baslik, donemler, tutarYaz, dar = false }: Props) {
  if (donemler.length === 0) return null;
  if (dar) {
    return (
      <div className="text-[11px] text-gray-700">
        <p className="pb-1 font-medium">{baslik} ({donemler.length} dönem)</p>
        <ul aria-label={`${baslik} faiz dönemleri`}>
          {donemler.map((d, i) => (
            <li key={`${d.baslangic}-${i}`} className="border-b py-1 last:border-0">
              {d.alacak && <p className="font-medium">{d.alacak}</p>}
              <p className="flex justify-between gap-2">
                <span>{gunYaz(d.baslangic)} - {gunYaz(d.bitis)}</span>
                <span className="whitespace-nowrap font-medium">{tutarYaz(d.tutar)}</span>
              </p>
              <p>{d.gun} gün, yıllık {oranYaz(d.oranYuzde)}, matrah {tutarYaz(d.matrah)}</p>
              <p className="break-words text-gray-600">Oranın kaynağı: {d.kaynak ?? "kayıtlı değil"}</p>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  const alacakli = donemler.some((d) => d.alacak);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[11px] text-gray-700">
        <caption className="pb-1 text-left font-medium">{baslik} ({donemler.length} dönem)</caption>
        <thead>
          <tr className="border-b text-left text-gray-600">
            {alacakli && <th scope="col" className="py-1 pr-2 font-medium">Alacak</th>}
            <th scope="col" className="py-1 pr-2 font-medium">Dönem</th>
            <th scope="col" className="py-1 pr-2 text-right font-medium">Gün</th>
            <th scope="col" className="py-1 pr-2 text-right font-medium">Oran</th>
            <th scope="col" className="py-1 pr-2 text-right font-medium">Matrah</th>
            <th scope="col" className="py-1 pr-2 text-right font-medium">Faiz</th>
            <th scope="col" className="py-1 font-medium">Oranın kaynağı</th>
          </tr>
        </thead>
        <tbody>
          {donemler.map((d, i) => (
            <tr key={`${d.baslangic}-${i}`} className="border-b align-top last:border-0">
              {alacakli && <td className="py-1 pr-2">{d.alacak}</td>}
              <td className="whitespace-nowrap py-1 pr-2">{gunYaz(d.baslangic)} - {gunYaz(d.bitis)}</td>
              <td className="py-1 pr-2 text-right">{d.gun}</td>
              <td className="py-1 pr-2 text-right">{oranYaz(d.oranYuzde)}</td>
              <td className="whitespace-nowrap py-1 pr-2 text-right">{tutarYaz(d.matrah)}</td>
              <td className="whitespace-nowrap py-1 pr-2 text-right">{tutarYaz(d.tutar)}</td>
              <td className="py-1">{d.kaynak ?? "Kaynak kayıtlı değil"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
