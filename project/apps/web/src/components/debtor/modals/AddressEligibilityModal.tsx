"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { Button } from "@hukuk/ui";
import { AddressChangeDTO, AddressDTO, AddressEligibilityDTO, api } from "@/lib/api";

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

const EVENT_LABELS: Record<AddressChangeDTO["event"], string> = {
  TEXT_CHANGED: "Adres metni değişti",
  VERIFIED: "Doğrulandı",
  VERIFICATION_REMOVED: "Doğrulama kaldırıldı",
  ELIGIBILITY_DECIDED: "Elverişlilik kararı yazıldı",
  ELIGIBILITY_CLEARED: "Elverişlilik kararı kalktı",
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

  useEffect(() => {
    let current = true;
    api.getAddressChanges(address.id).then(
      (rows) => current && setChanges(rows),
      () => current && setChangesError(true),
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
          {address.eligibilityBasis && <p className="text-gray-600">Kayıtlı kararın gerekçesi: {address.eligibilityBasis}</p>}

          <label className="block">
            <span className="block font-medium mb-1">Tebligata elverişlilik</span>
            <select
              value={service}
              onChange={(e) => setService(e.target.value as NonNullable<AddressEligibilityDTO["serviceEligibility"]>)}
              disabled={readOnly}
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
              disabled={readOnly}
              className="w-full px-3 py-2 border rounded-lg"
            >
              <option value="UNDETERMINED">Belirlenmedi</option>
              <option value="APPLICABLE" disabled={!address.tk21_2Candidate}>Uygulanabilir</option>
              <option value="NOT_APPLICABLE">Uygulanamaz</option>
            </select>
          </label>
          {!readOnly && (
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
                <li key={change.id}>
                  <div>{EVENT_LABELS[change.event]} · {new Date(change.createdAt).toLocaleString("tr-TR")} · {change.actorUserId ? change.actorName ?? "Bilinmeyen kullanıcı" : "Kurum yanıtı"}</div>
                  <div className="text-gray-600">
                    Önceki: {[change.street, change.district, change.city].filter(Boolean).join(", ")}
                    {change.verified && " (doğrulanmıştı)"}
                    {change.eligibilityBasis && `; önceki kararın gerekçesi: ${change.eligibilityBasis}`}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
