"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { AddressChangeDTO, api } from "@/lib/api";
import { AddressChangeItem } from "./AddressChangeItem";

/** Borçlunun silinmiş adresleri: son hâli, kararı, kökeni ve sileni (FINAL R04 ADR-3). Yetkisi olmayanın yanıtı hata olarak yazılır. */
export function DeletedAddressesModal({ debtorId, onClose }: { debtorId: string; onClose: () => void }) {
  const [changes, setChanges] = useState<AddressChangeDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    api.getDeletedAddresses(debtorId).then(
      (rows) => current && setChanges(rows),
      (err) => current && setError(err.message || "Bilinmeyen hata"),
    );
    return () => {
      current = false;
    };
  }, [debtorId]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div role="dialog" aria-label="Silinen adreslerin geçmişi" className="relative bg-white rounded-xl shadow-xl w-full max-w-md max-h-[85vh] overflow-y-auto">
        <div className="flex items-center justify-between p-4 border-b">
          <h3 className="text-lg font-semibold">Silinen adreslerin geçmişi</h3>
          <button onClick={onClose} aria-label="Kapat" className="p-1 hover:bg-gray-100 rounded">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="p-4 text-sm">
          {error ? (
            <p role="alert" className="text-red-700">Silinen adresler yüklenemedi: {error}</p>
          ) : !changes ? (
            <p className="text-gray-600">Yükleniyor...</p>
          ) : changes.length === 0 ? (
            <p className="text-gray-600">Kayıtlı silinen adres yok. Bu kayıt tutulmadan önce silinen adresler burada görünmez.</p>
          ) : (
            <ul className="space-y-2">
              {changes.map((change) => <AddressChangeItem key={change.id} change={change} />)}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
