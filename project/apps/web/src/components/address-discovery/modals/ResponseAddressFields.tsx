'use client';

import { Button } from '@hukuk/ui';
import { Plus, Trash2 } from 'lucide-react';
import type { AddressFromQueryDTO } from '@/lib/api';

/** Kurum yanıtındaki adreslerin girişi; UYAP sorgusu ve kurum yazısı pencereleri kullanır. */
export function ResponseAddressFields({ addresses, onChange }: { addresses: AddressFromQueryDTO[]; onChange: (addresses: AddressFromQueryDTO[]) => void }) {
  const addAddress = () => onChange([...addresses, { fullAddress: '', city: '', district: '' }]);
  const removeAddress = (index: number) => onChange(addresses.filter((_, i) => i !== index));
  const updateAddress = (index: number, field: keyof AddressFromQueryDTO, value: string) =>
    onChange(addresses.map((address, i) => (i === index ? { ...address, [field]: value } : address)));

  return (
    <>
      <div className="flex items-center justify-between">
        <label className="text-sm font-medium">Bulunan Adresler</label>
        <Button type="button" variant="outline" size="sm" onClick={addAddress}>
          <Plus className="w-4 h-4 mr-1" />
          Adres Ekle
        </Button>
      </div>

      {addresses.length === 0 ? (
        <p className="text-sm text-gray-500 text-center py-4 bg-gray-50 rounded-lg">
          Henüz adres eklenmedi. "Adres Ekle" butonuna tıklayın.
        </p>
      ) : (
        <div className="space-y-3">
          {addresses.map((addr, index) => (
            <div key={index} className="p-3 border rounded-lg space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium px-2 py-1 bg-gray-100 rounded">
                  Adres {index + 1}
                </span>
                <button
                  type="button"
                  onClick={() => removeAddress(index)}
                  aria-label={`Adres ${index + 1} kaldır`}
                  className="p-1 hover:bg-red-50 rounded text-red-500"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
              
              <div className="space-y-2">
                <textarea
                  value={addr.fullAddress}
                  onChange={(e) => updateAddress(index, 'fullAddress', e.target.value)}
                  placeholder="Tam adres..."
                  rows={2}
                  className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 resize-none"
                />
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={addr.city || ''}
                    onChange={(e) => updateAddress(index, 'city', e.target.value)}
                    placeholder="İl"
                    className="px-3 py-2 border rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                  />
                  <input
                    type="text"
                    value={addr.district || ''}
                    onChange={(e) => updateAddress(index, 'district', e.target.value)}
                    placeholder="İlçe"
                    className="px-3 py-2 border rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                  />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
