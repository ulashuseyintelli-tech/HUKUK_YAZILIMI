"use client";

import { useEffect, useId, useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { sourceMissing, trDay } from "@/lib/claim-rate-records";
import { INTEREST_CHOICE_LABELS } from "./claim-item-labels";
import { KayitPenceresi, type ModalProps } from "./ClaimRecordModals";

interface Hesap { code: string; rateKind: "AKDI" | "TEMERRUT" | null; ratePercent: number | null; interest: number | null }
interface Karsilastirma {
  kind: "TTK1530_AVANS" | "TBK_SINIR" | null;
  asOfDate: string;
  reason: string | null;
  rateKindRequired: boolean;
  /** Önceki seçimin kaydında sözleşmedeki asıl oran yazılı değil. */
  contractRateUnknown?: boolean;
  alternatives: Hesap[];
  difference: number | null;
}

const tl = (n: number | null): string => (n === null ? "Hesaplanamadı" : `${n.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} TL`);
const ALAN = "w-full rounded border px-2 py-1.5 text-xs";
const anahtar = (h: Hesap): string => `${h.code}:${h.rateKind ?? ""}`;
const hesapAdi = (h: Hesap): string =>
  `${INTEREST_CHOICE_LABELS[h.code] ?? h.code}${h.rateKind === "AKDI" ? " (akdi faiz, TBK m.88)" : h.rateKind === "TEMERRUT" ? " (temerrüt faizi, TBK m.120)" : ""}${h.ratePercent === null ? "" : `, en çok %${String(h.ratePercent).replace(".", ",")}`}`;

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
  useEffect(() => {
    let gecerli = true;
    api.get(`/claim-items/${item.id}/interest-alternatives`)
      .then((yanit) => { if (gecerli) setVeri(yanit.data.data as Karsilastirma); })
      .catch((error) => { if (gecerli) setOkumaHatasi(toActionErrorMessage(error, "Hesaplar okunamadı. Pencereyi kapatıp yeniden açın.")); });
    return () => { gecerli = false; };
  }, [item.id]);

  const sinir = veri?.kind === "TBK_SINIR";
  const secilen = veri?.alternatives.find((h) => anahtar(h) === secim);
  // Sınırdaki oran seçilince türü bellidir; yazılı oranda avukat söyler
  const tur = secilen?.rateKind ?? oranTuru;
  const govde = () => {
    if (!veri) return okumaHatasi ?? "Hesaplar henüz okunmadı.";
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
        ...(sinir ? { bothMerchants: ticari === "EVET" } : {}), ...(veri.rateKindRequired ? { rateKind: tur } : {}),
      },
    };
  };
  return (
    <KayitPenceresi
      {...props}
      baslik="Faiz karşılaştırması"
      aciklama="Aynı alacak için iki faiz hesabını ve farkını gösterir. Seçiminiz bütün dönem için geçerlidir ve ikinci kişinin onayıyla uygulanır."
      govde={govde}
    >
      {okumaHatasi && <p role="alert" className="text-xs text-red-700">{okumaHatasi}</p>}
      {!veri && !okumaHatasi && <p className="text-xs">Hesaplanıyor…</p>}
      {veri && !veri.kind && <p className="text-xs">{veri.reason}</p>}
      {veri?.kind && (
        <>
          <fieldset className="rounded-lg border p-2">
            <legend className="px-1 text-xs font-medium">{trDay(veri.asOfDate)} gününe kadar işleyen faiz</legend>
            {veri.alternatives.map((h) => (
              <label key={anahtar(h)} className="flex items-center justify-between gap-3 py-1 text-xs">
                <span className="flex items-center gap-2">
                  <input type="radio" name={`${id}-hesap`} checked={secim === anahtar(h)} onChange={() => setSecim(anahtar(h))} />
                  {hesapAdi(h)}
                </span>
                <span className="font-medium tabular-nums">{tl(h.interest)}</span>
              </label>
            ))}
            <p className="mt-1 flex justify-between border-t pt-1 text-xs"><span>En yüksek ile en düşük arasındaki fark</span><span className="font-medium tabular-nums">{tl(veri.difference)}</span></p>
          </fieldset>
          {veri.contractRateUnknown && (
            <div className="space-y-1 rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
              <p>Önceki seçimin kaydında sözleşmedeki asıl oran yazılı değil; kalemdeki oran sözleşmedekinden düşük olabilir. Sözleşmeyi denetleyin. Sözleşmede daha yüksek oran yazılıysa bu pencereyi kapatıp önce kalemin oranını düzeltin.</p>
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
