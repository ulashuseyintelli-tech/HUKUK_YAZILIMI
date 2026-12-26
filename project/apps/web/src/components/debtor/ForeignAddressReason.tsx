"use client";

import { useState } from "react";
import type { AddressJustification } from "@/lib/api";
import { unusableReasons } from "./address-source";

/** Borçluya ait sayılmayan adres kullanılırken istenen gerekçe ve dayanak (R06b S21 K6); kuralı sunucu uygular. */
export function ForeignAddressReasonFields({ value, onChange }: { value: AddressJustification; onChange: (value: AddressJustification) => void }) {
  const field = (key: keyof AddressJustification, label: string, placeholder: string) => (
    <label className="block text-xs">
      <span className="block font-medium mb-1">{label} *</span>
      <input
        aria-label={`${label} *`}
        value={value[key] ?? ""}
        onChange={(e) => onChange({ addressReason: value.addressReason, addressBasis: value.addressBasis, [key]: e.target.value })}
        maxLength={1000}
        placeholder={placeholder}
        className="w-full border rounded px-2 py-1.5"
      />
    </label>
  );
  return (
    <div className="mt-1 space-y-1.5 rounded border border-amber-200 bg-amber-50 p-2">
      <p className="text-[11px] text-amber-700">Bu adres borçluya ait sayılmıyor. Kullanmak için gerekçe ve dayanak yazın.</p>
      {field("addressReason", "Gerekçe", "Bu adres neden kullanılıyor?")}
      {field("addressBasis", "Dayanak", "Belge, yanıt ya da araştırma")}
    </div>
  );
}

/** Sunucu, adresin borçluya ait sayılmadığını bildirip gerekçe istedi. */
export const asksAddressReason = (error: unknown): boolean =>
  (error as { body?: { code?: string } } | undefined)?.body?.code === "FOREIGN_ADDRESS_JUSTIFICATION_REQUIRED";

interface ForeignAddressReasonModalProps {
  address: Parameters<typeof unusableReasons>[0] & { fullText?: string };
  onClose: () => void;
  onConfirm: (value: AddressJustification) => void;
}

export function ForeignAddressReasonModal({ address, onClose, onConfirm }: ForeignAddressReasonModalProps) {
  const [value, setValue] = useState<AddressJustification>({});
  const [addressReason, addressBasis] = [value.addressReason?.trim(), value.addressBasis?.trim()];
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div role="dialog" aria-label="Adres gerekçesi" className="relative bg-white rounded-xl shadow-xl w-full max-w-md p-4 space-y-2 text-sm">
        <h3 className="font-semibold">Adres gerekçesi</h3>
        <p>{address.fullText}</p>
        <p className="text-xs text-gray-600">Bu adres {unusableReasons(address).join("; ")}.</p>
        <ForeignAddressReasonFields value={value} onChange={setValue} />
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="px-3 py-1.5 border rounded hover:bg-gray-50">Vazgeç</button>
          <button
            type="button"
            disabled={!addressReason || !addressBasis}
            onClick={() => onConfirm({ addressReason, addressBasis })}
            className="px-3 py-1.5 bg-blue-600 text-white rounded disabled:opacity-50"
          >
            Bu adresi kullan
          </button>
        </div>
      </div>
    </div>
  );
}
