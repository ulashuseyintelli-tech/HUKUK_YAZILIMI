"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { Button } from "@hukuk/ui";
import { AddressChangeDTO, AddressDTO, AddressEligibilityContextDTO, AddressEligibilityDTO, api } from "@/lib/api";
import { COMPANY_NEXT_STEP, legalStatusLabels } from "../address-source";
import { AddressChangeItem } from "./AddressChangeItem";

interface AddressEligibilityModalProps {
  address: AddressDTO;
  readOnly?: boolean;
  onClose: () => void;
  onSaved: () => void;
}

const OWN_ADDRESS_LABELS = {
  CONFIRMED: "Borçlunun kendi adresi olduğu doğrulandı",
  NOT_CONFIRMED: "Borçlunun kendi adresi olduğu doğrulanmadı",
  OTHER_OR_UNCLEAR: "Başka kişinin adresi ya da kime ait olduğu belirsiz",
};

/** Adresin tebligata elverişliliği ve TK 21/2 uygulanabilirliği (FINAL R04 ADR-3): gerekçeli karar ve değişiklik geçmişi. */
export function AddressEligibilityModal({ address, readOnly = false, onClose, onSaved }: AddressEligibilityModalProps) {
  const foreign = address.ownAddress === "OTHER_OR_UNCLEAR";
  const [service, setService] = useState(address.serviceEligibility ?? "UNDETERMINED");
  const [tk21_2, setTk21_2] = useState(address.tk21_2Eligibility ?? "UNDETERMINED");
  const [basis, setBasis] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [changes, setChanges] = useState<AddressChangeDTO[] | null>(null);
  const [changesError, setChangesError] = useState(false);
  const [context, setContext] = useState<AddressEligibilityContextDTO | null>(null);
  const [contextError, setContextError] = useState(false);
  const previous = context?.previousDecision;
  const canDecide = !readOnly && !!context?.canDecide; // yalnız görevli avukat; kuralı sunucu uygular

  useEffect(() => {
    let current = true;
    api.getAddressChanges(address.id).then(
      (rows) => current && setChanges(rows),
      () => current && setChangesError(true),
    );
    api.getAddressEligibility(address.id).then(
      (answer) => current && setContext(answer),
      () => current && setContextError(true),
    );
    return () => {
      current = false;
    };
  }, [address.id]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving) return;
    if (!basis.trim()) return setError("Kararın gerekçesi zorunludur");
    if (!address.updatedAt) return setError("Adres kaydı güncel değil. Sayfayı yenileyip yeniden deneyin.");
    setError(null);
    setIsSaving(true);
    try {
      await api.decideAddressEligibility(address.id, {
        serviceEligibility: service,
        tk21_2Eligibility: tk21_2,
        basis: basis.trim(),
        expectedUpdatedAt: address.updatedAt,
      });
      onSaved();
    } catch (err: any) {
      setError(err.message || "Karar kaydedilemedi");
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div role="dialog" aria-label="Tebligata elverişlilik" className="relative bg-white rounded-xl shadow-xl w-full max-w-md max-h-[85vh] overflow-y-auto">
        <div className="flex items-center justify-between p-4 border-b">
          <h3 className="text-lg font-semibold">Tebligata elverişlilik</h3>
          <button onClick={onClose} aria-label="Kapat" className="p-1 hover:bg-gray-100 rounded">
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-3 text-sm">
          <p>{address.fullText}</p>
          <p className="text-gray-600">
            {OWN_ADDRESS_LABELS[address.ownAddress ?? "NOT_CONFIRMED"]}
            {address.responseOrigin && ` (${address.responseOrigin})`}. Bu bilgi tebligata elverişliliği ya da TK 21/2 uygulanabilirliğini belirlemez.
          </p>
          {previous && (
            <p role="status" className="p-2 bg-amber-50 border border-amber-200 rounded text-amber-800">
              Bu adres metni için önceki karar{previous.decidedAt && ` (${new Date(previous.decidedAt).toLocaleDateString("tr-TR")})`}: {legalStatusLabels(previous).join(", ")}.
              {previous.basis && ` Gerekçesi: ${previous.basis}.`} Bu karar artık geçerli değil; adresi yeniden değerlendirip karar girin.
            </p>
          )}
          {address.eligibilityBasis && <p className="text-gray-600">Kayıtlı kararın gerekçesi: {address.eligibilityBasis}</p>}

          <label className="block">
            <span className="block font-medium mb-1">Tebligata elverişlilik</span>
            <select
              value={service}
              onChange={(e) => setService(e.target.value as NonNullable<AddressEligibilityDTO["serviceEligibility"]>)}
              disabled={!canDecide}
              className="w-full px-3 py-2 border rounded-lg"
            >
              <option value="UNDETERMINED">Belirlenmedi</option>
              <option value="ELIGIBLE" disabled={foreign}>Elverişli</option>
              <option value="NOT_ELIGIBLE">Elverişsiz</option>
            </select>
          </label>
          <label className="block">
            <span className="block font-medium mb-1">TK 21/2</span>
            <select
              value={tk21_2}
              onChange={(e) => setTk21_2(e.target.value as NonNullable<AddressEligibilityDTO["tk21_2Eligibility"]>)}
              disabled={!canDecide}
              className="w-full px-3 py-2 border rounded-lg"
            >
              <option value="UNDETERMINED">Belirlenmedi</option>
              <option value="APPLICABLE" disabled={!address.tk21_2Candidate}>Uygulanabilir</option>
              <option value="NOT_APPLICABLE">Uygulanamaz</option>
            </select>
          </label>
          {(address.tk21_2Superseded || address.type === "LEGAL_CENTER") && (
            <p role="note" className="p-2 bg-amber-50 border border-amber-200 rounded text-amber-800">
              {address.tk21_2Superseded && "Bu adreste eski bir TK 21/2 uygulanabilir kararı kayıtlı; artık geçerli sayılmaz, kaydı değişmedi. "}
              Özel hukuk tüzel kişisine ve ticaret sicili merkezine TK 21/2 uygulanmaz.{address.type === "LEGAL_CENTER" && ` ${COMPANY_NEXT_STEP}`}
            </p>
          )}
          {!readOnly && !canDecide && (context || contextError) && (
            <p role="status" className="p-2 bg-gray-50 border rounded text-gray-700">
              {contextError ? "Karar yetkisi okunamadı; pencereyi kapatıp yeniden açın." : "Bu kararı yalnız borçlunun dosyasında görevli avukat kaydedebilir."}
            </p>
          )}
          {canDecide && (
            <>
              <label className="block">
                <span className="block font-medium mb-1">Gerekçe *</span>
                <textarea value={basis} onChange={(e) => setBasis(e.target.value)} rows={3} className="w-full px-3 py-2 border rounded-lg" />
              </label>
              {error && <p role="alert" className="p-2 bg-red-50 text-red-700 rounded">{error}</p>}
              <Button type="submit" disabled={isSaving}>{isSaving ? "Kaydediliyor..." : "Kararı kaydet"}</Button>
            </>
          )}
        </form>

        <div className="p-4 border-t text-sm">
          <h4 className="font-medium mb-2">Değişiklik geçmişi</h4>
          {changesError ? (
            <p className="text-red-700">Geçmiş yüklenemedi</p>
          ) : !changes ? (
            <p className="text-gray-600">Yükleniyor...</p>
          ) : changes.length === 0 ? (
            <p className="text-gray-600">Kayıtlı değişiklik yok</p>
          ) : (
            <ul className="space-y-2">
              {changes.map((change) => (
                <AddressChangeItem key={change.id} change={change} />
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
