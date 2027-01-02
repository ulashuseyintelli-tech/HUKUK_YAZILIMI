"use client";

import { InterestPeriodTable, type InterestPeriodRow } from "@/components/interest/InterestPeriodTable";
import { formatTL, formatDate } from "@/hooks/useCaseCalculation";
import { reasonGuide } from "@/lib/engine-reason-guide";

/** Hesabın yapılamama nedeni: yön koddan, cümle sunucudan gelir. */
export interface MotorNedeni {
  kod?: string;
  metin: string;
}

/** Sunucudaki `EngineAccount` sözleşmesi (`interest-engine/engine-account/engine-account.ts`). `null` = hesaplanamadı. */
export interface MotorHesabiParaBirimi {
  paraBirimi: string;
  durum: "HESAPLANDI" | "HESAPLANMADI";
  gerekceler: string[];
  /** `gerekceler` ile aynı nedenler, koduyla. */
  nedenler?: MotorNedeni[];
  asilAlacak: number;
  takipOncesiFaiz: number | null;
  takipSonrasiFaiz: number | null;
  toplamFaiz: number | null;
  masrafVeFeri: number | null;
  toplamBorc: number | null;
  borcaSayilanTahsilat: number | null;
  borcuAsanTahsilat: number | null;
  sonrakiTahsilat: number;
  kayitliFaizDahil: number;
  kayitliFaizHaric: number;
  kalanAnapara: number | null;
  kalanFaiz: number | null;
  kalanBorc: number | null;
  donemler: Array<InterestPeriodRow & { alacakId: string; asama: "TAKIP_ONCESI" | "TAKIP_SONRASI" | null }>;
  /** Alacağın para birimine ödeme günü kuruyla çevrilen ödemeler. */
  cevrilenOdemeler?: Array<{ odemeId: string; gun: string; tutar: number; paraBirimi: string; kur: number; kurGunu: string; kaynak: string; karsilik: number }>;
  uyarilar: string[];
}

export interface MotorHesabi {
  durum: "HESAPLANDI" | "KISMEN" | "HESAPLANMADI";
  hesapGunu: string;
  gerekceler: string[];
  /** `gerekceler` ile aynı nedenler, koduyla. */
  nedenler?: MotorNedeni[];
  faizIstenmiyor: boolean;
  paraBirimleri: MotorHesabiParaBirimi[];
  motorSurumu: string | null;
  kuralSurumu: string | null;
  oranTablosuSurumu: string | null;
}

const tutarYaz = (paraBirimi: string) => (tutar: number) =>
  paraBirimi === "TRY"
    ? formatTL(tutar)
    : `${tutar.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${paraBirimi}`;

const metinler = (satirlar: string[]): MotorNedeni[] => satirlar.map((metin) => ({ metin }));

function Gerekceler({ baslik, satirlar }: { baslik: string; satirlar: MotorNedeni[] }) {
  if (satirlar.length === 0) return null;
  return (
    <div className="my-1 rounded border border-amber-300 bg-amber-50 px-2 py-1.5 text-amber-900">
      <p className="font-medium">{baslik}</p>
      <ul className="list-disc space-y-0.5 pl-4">
        {satirlar.map(({ kod, metin }) => {
          const yol = reasonGuide(metin, kod);
          return (
            <li key={metin} className="break-words">
              {metin}
              {yol && (yol.hedef
                ? <a href={yol.hedef} className="block underline">{yol.metin}</a>
                : <span className="block">{yol.metin}</span>)}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Faiz motorunun dosya hesabı: faiz, masraf, tahsilat, toplam ve kalan borç, dönem dökümü. Hesap sunucudadır.
 * Motor sonuç vermediyse tutar yerine "hesaplanamadı" ve gerekçesi yazılır. `tahsilatYok`: dosyada (bekleyen dahil) hiç tahsilat yok.
 */
export function MotorHesabiPanel({ hesap, tahsilatYok = false }: { hesap: MotorHesabi; tahsilatYok?: boolean }) {
  return (
    <div data-testid="motor-hesabi" className="space-y-3">
      <Gerekceler baslik="Hesap yapılamadı" satirlar={hesap.nedenler ?? metinler(hesap.gerekceler)} />
      {hesap.paraBirimleri.map((pb) => {
        const yaz = tutarYaz(pb.paraBirimi);
        const faizYok = hesap.faizIstenmiyor ? "istenmiyor" : "hesaplanamadı";
        const satir = (ad: string, etiket: string, deger: number | null, yoksa = "hesaplanamadı", sinif = "") => (
          <div className={`flex justify-between gap-2 py-0.5 ${sinif}`}>
            <span>{etiket}</span>
            <span data-testid={`motor-${ad}-${pb.paraBirimi}`} className={deger == null ? "font-medium text-gray-600" : "whitespace-nowrap font-medium"}>
              {deger == null ? yoksa : yaz(deger)}
            </span>
          </div>
        );
        const oncesi = pb.donemler.filter((d) => d.asama === "TAKIP_ONCESI");
        const sonrasi = pb.donemler.filter((d) => d.asama === "TAKIP_SONRASI");
        const diger = pb.donemler.filter((d) => d.asama == null);
        // Tek alacaklı dosyada alacak adı her satırda yinelenmez
        const tekAlacak = new Set(pb.donemler.map((d) => d.alacakId)).size < 2;
        const satirlar = (donemler: MotorHesabiParaBirimi["donemler"]) => (tekAlacak ? donemler.map((d) => ({ ...d, alacak: null })) : donemler);
        return (
          <section key={pb.paraBirimi} aria-label={`Hesap ${pb.paraBirimi}`} className="text-gray-700">
            {hesap.paraBirimleri.length > 1 && <h4 className="font-semibold">{pb.paraBirimi}</h4>}
            <Gerekceler baslik={pb.durum === "HESAPLANMADI" ? "Faiz ve borç toplamı hesaplanamadı" : "Dikkat"} satirlar={pb.durum === "HESAPLANMADI" ? pb.nedenler ?? metinler(pb.gerekceler) : metinler(pb.uyarilar)} />
            {satir("asilAlacak", "Asıl alacak", pb.asilAlacak)}
            {satir("takipOncesiFaiz", "Takip öncesi faiz", pb.takipOncesiFaiz, faizYok)}
            {pb.kayitliFaizDahil > 0 && satir("kayitliFaizDahil", "Bunun kayıtlı takip öncesi faizi (hesaba dahil)", pb.kayitliFaizDahil, undefined, "pl-3 text-[11px]")}
            {satir("takipSonrasiFaiz", "Takip sonrası faiz", pb.takipSonrasiFaiz, faizYok)}
            {satir("masrafVeFeri", "Kayıtlı masraf ve yan alacaklar", pb.masrafVeFeri)}
            {satir("toplamBorc", "Toplam borç", pb.toplamBorc, undefined, "mt-1 rounded border-t-2 border-blue-400 bg-blue-100 px-2 py-1.5 font-bold text-blue-900")}
            {satir("borcaSayilanTahsilat", "Borca sayılan tahsilat", pb.borcaSayilanTahsilat, tahsilatYok ? "tahsilat yok" : undefined)}
            {pb.cevrilenOdemeler?.map((o) => (
              <p key={o.odemeId} className="break-words py-0.5 pl-3 text-[11px] text-gray-600">
                {formatDate(o.gun)} günlü {tutarYaz(o.paraBirimi)(o.tutar)} ödeme {yaz(o.karsilik)} sayıldı. Kur {o.kur.toLocaleString("tr-TR", { maximumFractionDigits: 6 })} ({formatDate(o.kurGunu)}, {o.kaynak}).
              </p>
            ))}
            {(pb.borcuAsanTahsilat ?? 0) > 0 && satir("borcuAsanTahsilat", "Borcu aşan tahsilat (borca sayılmadı)", pb.borcuAsanTahsilat)}
            {pb.sonrakiTahsilat > 0 && satir("sonrakiTahsilat", "Hesap gününden sonraki tahsilat (hesapta yok)", pb.sonrakiTahsilat)}
            {satir("kalanBorc", "Kalan borç", pb.kalanBorc, undefined, "mt-1 rounded border-t-2 border-green-400 bg-green-100 px-2 py-2 text-sm font-bold text-green-900")}
            {pb.kalanBorc != null && (pb.borcaSayilanTahsilat ?? 0) > 0 && pb.kalanAnapara != null && pb.kalanFaiz != null && (
              <p className="py-0.5 text-[11px] text-gray-600">Kalan asıl alacak {yaz(pb.kalanAnapara)}, kalan faiz {yaz(pb.kalanFaiz)}.</p>
            )}
            {pb.donemler.length > 0 && (
              <details className="mt-2 border-t pt-2" open>
                <summary className="cursor-pointer font-medium text-blue-700">Faiz dökümü</summary>
                <div className="mt-1 space-y-2">
                  <InterestPeriodTable baslik="Takip öncesi" donemler={satirlar(oncesi)} tutarYaz={yaz} dar />
                  <InterestPeriodTable baslik="Takip sonrası" donemler={satirlar(sonrasi)} tutarYaz={yaz} dar />
                  <InterestPeriodTable baslik="Dönemler" donemler={satirlar(diger)} tutarYaz={yaz} dar />
                  <p className="text-[11px] text-gray-600">Dönemin son günü faize dahil değildir; yıl 365 gün sayılır.</p>
                </div>
              </details>
            )}
          </section>
        );
      })}
      <p className="text-[11px] text-gray-600">
        Hesap günü {formatDate(hesap.hesapGunu)}
        {hesap.kuralSurumu ? ` · kural sürümü ${hesap.kuralSurumu}` : ""}
      </p>
    </div>
  );
}
