"use client";

import { useEffect, useId, useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { CLAIM_RATE_KIND_LABELS, decimalInput, sourceMissing, trDay, type ClaimRateRow } from "@/lib/claim-rate-records";
import { INTEREST_CHOICE_LABELS } from "./claim-item-labels";
import { KayitPenceresi, type ModalProps } from "./ClaimRecordModals";

interface Hesap { code: string; rateKind: "AKDI" | "TEMERRUT" | null; ratePercent: number | null; interest: number | null }
interface Karsilastirma {
  kind: "TTK1530_AVANS" | "TBK_SINIR" | null;
  asOfDate: string;
  reason: string | null;
  rateKindRequired: boolean;
  /** Sözleşmedeki asıl oran bilinmiyor: kayıtta yok ya da kalemin oranı seçimden sonra değiştirilmiş. */
  contractRateUnknown?: boolean;
  /** Avukat asıl oranı bildirebilir mi; çizelgede listedeki sırası gönderilir (ilki kalemdeki). */
  contractRateInput?: "ORAN" | "CIZELGE" | null;
  earlierRatePercents?: number[];
  rateSchedules?: ClaimRateRow[][];
  alternatives: Hesap[];
  difference: number | null;
}

const tl = (n: number | null): string => (n === null ? "Hesaplanamadı" : `${n.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} TL`);
const ALAN = "w-full rounded border px-2 py-1.5 text-xs";
const yuzde = (n: number): string => `%${String(n).replace(".", ",")}`;
const cizelgeAdi = (rows: ClaimRateRow[]): string =>
  rows.map((r) => `${CLAIM_RATE_KIND_LABELS[r.kind]} ${trDay(r.validFrom)} – ${r.validTo ? trDay(r.validTo) : "bitiş yok"}: ${yuzde(r.annualRatePercent)}`).join("; ");
const anahtar = (h: Hesap): string => `${h.code}:${h.rateKind ?? ""}`;
/** Oran "en çok" diye mi yazılır: kanuni sınırda hep; yazılı oranda yalnız kalem çizelgeliyse ve dönemlerin sözleşme oranları farklıysa (sunucu en yükseğini gönderir). */
const enCok = (h: Hesap, { contractRateInput, rateSchedules = [] }: Karsilastirma): boolean => {
  if (h.code === "SINIR_ORANI") return true;
  if (contractRateInput === "ORAN") return false; // tek oranlı kalem; listedeki çizelgeler önceki kayıtlardandır
  const kalemdeki = h.code === "KAYITLI_ORAN" || h.code === "KALEMDEKI_ORAN";
  return (kalemdeki ? rateSchedules.slice(0, 1) : rateSchedules)
    .some((rows) => new Set(rows.filter((r) => r.kind === "AKDI" || r.kind === "TEMERRUT").map((r) => r.annualRatePercent)).size > 1);
};
const hesapAdi = (h: Hesap, veri: Karsilastirma): string =>
  `${INTEREST_CHOICE_LABELS[h.code] ?? h.code}${h.rateKind === "AKDI" ? " (akdi faiz, TBK m.88)" : h.rateKind === "TEMERRUT" ? " (temerrüt faizi, TBK m.120)" : ""}${h.ratePercent === null ? "" : `, ${enCok(h, veri) ? "en çok " : ""}${yuzde(h.ratePercent)}`}`;

/** S23: aynı alacağın iki faiz hesabı ve farkı; avukat gerekçesiyle birini seçer, kayıt ikinci kişinin onayıyla değişir. */
export function InterestChoiceModal(props: ModalProps) {
  const { item } = props;
  const id = useId();
  const [veri, setVeri] = useState<Karsilastirma | null>(null);
  const [okumaHatasi, setOkumaHatasi] = useState<string | null>(null);
  const [secim, setSecim] = useState("");
  const [ticari, setTicari] = useState<"" | "EVET" | "HAYIR">("");
  const [oranTuru, setOranTuru] = useState("");
  const [gerekce, setGerekce] = useState("");
  const [kaynak, setKaynak] = useState("");
  const [sozlesmeDenetlendi, setSozlesmeDenetlendi] = useState(false);
  // Avukatın sözleşmeden okuduğu oran: yazılan metin ve karşılaştırmaya gönderilmiş olanı
  const [sozlesmeOrani, setSozlesmeOrani] = useState("");
  const [bildirilen, setBildirilen] = useState<{ metin: string; alan: Record<string, number> }>({ metin: "", alan: {} });
  const [bildirimHatasi, setBildirimHatasi] = useState<string | null>(null);
  useEffect(() => {
    let gecerli = true;
    const [alan] = Object.entries(bildirilen.alan);
    api.get(`/claim-items/${item.id}/interest-alternatives${alan ? `?${alan[0]}=${alan[1]}` : ""}`)
      .then((yanit) => { if (gecerli) setVeri(yanit.data.data as Karsilastirma); })
      .catch((error) => { if (gecerli) setOkumaHatasi(toActionErrorMessage(error, "Hesaplar okunamadı. Pencereyi kapatıp yeniden açın.")); });
    return () => { gecerli = false; };
  }, [item.id, bildirilen]);
  const oranYaz = (metin: string) => { setSozlesmeOrani(metin); setBildirimHatasi(null); };
  const bildir = () => {
    const cizelge = veri?.contractRateInput === "CIZELGE";
    const sayi = cizelge ? Number(sozlesmeOrani) : decimalInput(sozlesmeOrani);
    if (sozlesmeOrani && sayi === null) return setBildirimHatasi("Sözleşmedeki oranı sayı olarak yazın (ör. 13,5).");
    setBildirimHatasi(null);
    setOkumaHatasi(null);
    setVeri(null);
    setSecim("");
    setBildirilen({ metin: sozlesmeOrani, alan: !sozlesmeOrani ? {} : cizelge ? { contractRateScheduleIndex: sayi as number } : { contractRatePercent: sayi as number } });
  };

  const sinir = veri?.kind === "TBK_SINIR";
  const secilen = veri?.alternatives.find((h) => anahtar(h) === secim);
  // Sınırdaki oran seçilince türü bellidir; yazılı oranda avukat söyler
  const tur = secilen?.rateKind ?? oranTuru;
  const govde = () => {
    if (!veri) return okumaHatasi ?? "Hesaplar henüz okunmadı.";
    if (sozlesmeOrani !== bildirilen.metin) return "Yazdığınız sözleşme oranıyla yeniden karşılaştırın.";
    if (!veri.kind) return veri.reason ?? "Bu kalemde seçilecek ikinci hesap yok.";
    if (!secilen) return "Uygulanacak hesabı seçin.";
    if (veri.contractRateUnknown && !sozlesmeDenetlendi) return "Sözleşmedeki oranı denetleyin ve denetlediğinizi işaretleyin.";
    if (sinir && !ticari) return "İşin iki tarafın da ticari işletmesiyle ilgili olup olmadığını seçin.";
    if (veri.rateKindRequired && !tur) return "Yazılı oranın akdi faiz mi temerrüt faizi mi olduğunu seçin.";
    if (gerekce.trim().length < 10) return "Seçimin gerekçesini yazın (en az 10 karakter).";
    if (sourceMissing(kaynak)) return "Dayanağı yazın (sözleşme maddesi, fatura ya da belge).";
    return {
      interestChoice: {
        chosen: secilen.code, reason: gerekce.trim(), sourceReference: kaynak.trim(),
        ...(sinir ? { bothMerchants: ticari === "EVET" } : {}), ...(veri.rateKindRequired ? { rateKind: tur } : {}), ...bildirilen.alan,
      },
    };
  };
  return (
    <KayitPenceresi
      {...props}
      baslik="Faiz karşılaştırması"
      aciklama="Aynı alacak için iki faiz hesabını ve farkını gösterir. Seçiminiz bütün dönem için geçerlidir ve ikinci kişinin onayıyla uygulanır."
      govde={govde}
      kapali={!veri?.kind}
    >
      {okumaHatasi && <p role="alert" className="text-xs text-red-700">{okumaHatasi}</p>}
      {!veri && !okumaHatasi && <p className="text-xs">Hesaplanıyor…</p>}
      {veri && !veri.kind && <p className="text-xs">{veri.reason}</p>}
      {veri && !veri.kind && veri.contractRateUnknown && (
        <p className="rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
          Sözleşmenin asıl oranı bilinmiyor: kayıtta yazılı değil ya da kalemin oranı seçimden sonra değiştirilmiş. Sözleşmeyi denetleyin{veri.contractRateInput ? "; orada yazılı oranı aşağıda bildirip karşılaştırın." : ". Sınır yeniden ölçülene kadar faiz seçimi yenilenemez."}
        </p>
      )}
      {(veri?.contractRateInput || (okumaHatasi && bildirilen.metin)) && (
        <div className="space-y-1 rounded border p-2 text-xs">
          {veri?.contractRateUnknown && Boolean(veri.earlierRatePercents?.length) && <p>Önceden yazılı oranlar: {veri.earlierRatePercents?.map(yuzde).join(", ")}</p>}
          <label htmlFor={`${id}-sozlesme`} className="block">
            {veri?.contractRateInput === "CIZELGE" ? "Sözleşmedeki oranlar" : "Sözleşmede yazılı oran (%)"}
            {veri?.contractRateInput === "CIZELGE" ? (
              <select id={`${id}-sozlesme`} value={sozlesmeOrani} onChange={(e) => oranYaz(e.target.value)} className={ALAN}>
                <option value="">{veri.contractRateUnknown ? "Bilinmiyor" : "Kayıttaki gibi"}</option>
                {veri.rateSchedules?.map((rows, i) => <option key={i} value={i}>{i === 0 ? "Kalemdeki çizelge" : "Önceki kayıt"}: {cizelgeAdi(rows)}</option>)}
              </select>
            ) : (
              <input id={`${id}-sozlesme`} inputMode="decimal" value={sozlesmeOrani} onChange={(e) => oranYaz(e.target.value)} className={ALAN} />
            )}
          </label>
          {bildirimHatasi && <p role="alert" className="text-red-700">{bildirimHatasi}</p>}
          <button type="button" onClick={bildir} className="rounded border px-2 py-1">Bu oranla karşılaştır</button>
        </div>
      )}
      {veri?.kind && (
        <>
          <fieldset className="rounded-lg border p-2">
            <legend className="px-1 text-xs font-medium">{trDay(veri.asOfDate)} gününe kadar işleyen faiz</legend>
            {veri.alternatives.map((h) => (
              <label key={anahtar(h)} className="flex items-center justify-between gap-3 py-1 text-xs">
                <span className="flex items-center gap-2">
                  <input type="radio" name={`${id}-hesap`} checked={secim === anahtar(h)} onChange={() => setSecim(anahtar(h))} />
                  {hesapAdi(h, veri)}
                </span>
                <span className="font-medium tabular-nums">{tl(h.interest)}</span>
              </label>
            ))}
            <p className="mt-1 flex justify-between border-t pt-1 text-xs"><span>En yüksek ile en düşük arasındaki fark</span><span className="font-medium tabular-nums">{tl(veri.difference)}</span></p>
          </fieldset>
          {veri.contractRateUnknown && (
            <div className="space-y-1 rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
              <p>Önceki seçimin kaydında sözleşmedeki asıl oran yazılı değil ya da kalemin oranı seçimden sonra değiştirilmiş; kalemdeki oran sözleşmedekinden farklı olabilir. Sözleşmeyi denetleyin ve orada yazılı oranı yukarıda bildirip yeniden karşılaştırın. İş iki tarafın ticari işi değilse yeni sınırı aşan sözleşme oranı kaleme yazılamaz; bildirilen oran yalnız kayda geçer, sınırdaki oran seçilebilir.</p>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={sozlesmeDenetlendi} onChange={(e) => setSozlesmeDenetlendi(e.target.checked)} />
                Sözleşmedeki oranı denetledim
              </label>
            </div>
          )}
          {sinir && (
            <>
              <label htmlFor={`${id}-ticari`} className="block text-xs">
                İş iki tarafın da ticari işletmesiyle ilgili mi?
                <select id={`${id}-ticari`} value={ticari} onChange={(e) => setTicari(e.target.value as typeof ticari)} className={ALAN}>
                  <option value="">Seçin</option>
                  <option value="EVET">Evet</option>
                  <option value="HAYIR">Hayır</option>
                </select>
              </label>
              {ticari === "HAYIR" && <p role="status" className="text-xs text-amber-800">Bu durumda TBK m.88 ve m.120 sınırı emredicidir; sınırı aşan yazılı oran seçilemez.</p>}
              {ticari === "EVET" && <p role="status" className="text-xs text-amber-800">Yargıtay Hukuk Genel Kurulu, ticari işte TBK m.88 ve m.120 sınırını uygulamıyor (02.05.2019, E. 2017/1650, K. 2019/507, oy çokluğu); yazılı oran kesilmez. Kira alacağında daire kararları ayrılıyor: 8. HD, E. 2017/4277, K. 2017/16524 kararında sınırı tacir kiracıya da uyguladı, E. 2018/9456, K. 2018/13056 kararında sözleşme oranını esas aldı. 6. HD, E. 2015/1512, K. 2015/1793 sınırı ticari işte de uyguladı.</p>}
              {veri.rateKindRequired && !secilen?.rateKind && (
                <label htmlFor={`${id}-tur`} className="block text-xs">
                  Yazılı oranın türü
                  <select id={`${id}-tur`} value={oranTuru} onChange={(e) => setOranTuru(e.target.value)} className={ALAN}>
                    <option value="">Seçin</option>
                    <option value="AKDI">Akdi faiz</option>
                    <option value="TEMERRUT">Temerrüt faizi</option>
                  </select>
                </label>
              )}
            </>
          )}
          <label htmlFor={`${id}-gerekce`} className="block text-xs">
            Gerekçe
            <textarea id={`${id}-gerekce`} rows={2} maxLength={1000} value={gerekce} onChange={(e) => setGerekce(e.target.value)} className={ALAN} />
          </label>
          <label htmlFor={`${id}-kaynak`} className="block text-xs">
            Dayanak (sözleşme maddesi, fatura ya da belge)
            <input id={`${id}-kaynak`} maxLength={300} value={kaynak} onChange={(e) => setKaynak(e.target.value)} className={ALAN} />
          </label>
        </>
      )}
    </KayitPenceresi>
  );
}
