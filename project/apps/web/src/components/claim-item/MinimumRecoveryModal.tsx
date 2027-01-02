"use client";

import { useEffect, useId, useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { getMinimumRecovery, type MinimumRecoveryRow } from "@/lib/api/interest-rates";
import { KayitPenceresi, type ModalProps } from "./ClaimRecordModals";

const tl = (n: number): string => `${n.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} TL`;
const yil = (row: MinimumRecoveryRow): string => row.validFrom.slice(0, 4);

/** S26: TTK m.1530/7 asgari giderim tutarı, büronun onayladığı ilandan ayrı kalem olarak istenir; tutar elle yazılmaz. */
export function MinimumRecoveryModal(props: ModalProps & { caseId: string }) {
  const id = useId();
  const [satirlar, setSatirlar] = useState<MinimumRecoveryRow[] | null>(null);
  const [okumaHatasi, setOkumaHatasi] = useState<string | null>(null);
  const [secilen, setSecilen] = useState("");
  useEffect(() => {
    let gecerli = true;
    getMinimumRecovery()
      .then((liste) => { if (gecerli) setSatirlar(liste.rows.filter((row) => row.active)); })
      .catch((error) => { if (gecerli) setOkumaHatasi(toActionErrorMessage(error, "Onaylı tutarlar okunamadı. Pencereyi kapatıp yeniden açın.")); });
    return () => { gecerli = false; };
  }, []);
  const satir = satirlar?.find((row) => yil(row) === secilen);
  return (
    <KayitPenceresi
      {...props}
      baslik="Asgari giderim tutarı"
      kapali={!satirlar?.length}
      aciklama="TTK m.1530/7: geç ödemede alacağın tahsili masrafları için istenen sabit tutardır, faiz değildir. Onaylanınca ayrı alacak kalemi olur."
      govde={() => {
        if (!satirlar) return okumaHatasi ?? "Onaylı tutarlar henüz okunmadı.";
        return satir ? { claimItemId: props.item.id, year: Number(secilen) } : "Tutarın yılını seçin.";
      }}
      gonderim={(yuk) => api.post(`/cases/${props.caseId}/dues/minimum-recovery`, yuk)}
    >
      {okumaHatasi && <p role="alert" className="text-xs text-red-700">{okumaHatasi}</p>}
      {satirlar?.length === 0 && <p role="status" className="text-xs text-amber-800">Onaylı asgari giderim tutarı yok. Önce Faiz Oranları ekranında onaylatın.</p>}
      {satirlar && satirlar.length > 0 && (
        <label htmlFor={id} className="block text-xs">
          Tutarın yılı
          <select id={id} value={secilen} onChange={(e) => setSecilen(e.target.value)} className="w-full rounded border px-2 py-1.5 text-xs">
            <option value="">Seçin</option>
            {satirlar.map((row) => <option key={row.id} value={yil(row)}>{yil(row)}: {tl(row.amount)}</option>)}
          </select>
        </label>
      )}
      {satir && <p className="text-xs text-gray-600">Kaynak: {satir.source}</p>}
      <p role="note" className="text-xs text-amber-800">
        Birden çok faturada tutarın her fatura için ayrı ayrı mı, bir kez mi isteneceğini ve hangi yılın ilanının uygulanacağını
        açıkça çözen bir karar bulunamadı. Program aynı kalem için ikinci kez istemez; yılı ve kapsamı siz değerlendirin.
      </p>
    </KayitPenceresi>
  );
}
