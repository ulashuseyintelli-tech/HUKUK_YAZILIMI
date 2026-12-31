'use client';

import { Files, X } from 'lucide-react';

interface BulkDocumentGeneratorProps {
  selectedCaseIds: string[];
  isOpen: boolean;
  onClose: () => void;
}

/**
 * Toplu belge üretimi sunucuda yoktur: pencere her dosya için var olmayan bir adresi çağırıp hata listeliyordu. Belge metni onayı, faiz ve
 * borçlu seçimi dosya dosya denetlendiği için pencere nedeni ve doğru yolu söyler; istek göndermez.
 */
/// <remarks>Çağrıldığı yerler: CasesPage (app/(dashboard)/cases/page.tsx).</remarks>
export function BulkDocumentGenerator({ selectedCaseIds, isOpen, onClose }: BulkDocumentGeneratorProps) {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div role="dialog" aria-modal="true" aria-labelledby="toplu-belge-baslik" className="bg-white rounded-xl w-full max-w-lg mx-4">
        <div className="p-4 border-b flex items-center justify-between">
          <h3 id="toplu-belge-baslik" className="font-semibold flex items-center gap-2">
            <Files className="h-5 w-5 text-blue-600" />
            Toplu Belge Oluştur
            <span className="text-sm font-normal text-gray-500">({selectedCaseIds.length} dosya seçili)</span>
          </h3>
          <button type="button" onClick={onClose} aria-label="Pencereyi kapat" className="text-gray-500 hover:text-gray-700">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="p-4 space-y-2 text-sm text-gray-700">
          <p className="font-medium">Toplu belge oluşturma şu anda kullanılamıyor.</p>
          <p>Her belge, dosyanın kendi borçlusu, alacağı ve faiziyle ayrı ayrı denetlenerek hazırlanır. Belgeyi ilgili dosyanın sayfasından alın.</p>
        </div>
        <div className="p-4 border-t bg-gray-50 flex justify-end rounded-b-xl">
          <button type="button" onClick={onClose} className="px-4 py-2 border rounded-lg hover:bg-gray-100">Kapat</button>
        </div>
      </div>
    </div>
  );
}
