'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

const PAGE_SIZE = 100;
const MAX_PAGES = 5;

async function assignedCases(clientId: string): Promise<{ options: Array<{ id: string; fileNumber: string }>; complete: boolean }> {
  const options: Array<{ id: string; fileNumber: string }> = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await api.getClientCases(clientId, { assigned: true, limit: PAGE_SIZE, page });
    options.push(...result.cases.map(({ id, fileNumber }) => ({ id, fileNumber: fileNumber || 'numarasız dosya' })));
    if (page * PAGE_SIZE >= result.total) return { options, complete: true };
  }
  return { options, complete: false };
}

/**
 * Soru 33 (A) — taslak takip talebinde müvekkilin tam kimlik numarası için dosya seçimi. Listede yalnız kullanıcının görevli olduğu
 * dosyalar bulunur; asıl denetim sunucudadır. Hiçbir dosya kendiliğinden seçilmez.
 *
 * <remarks>Çağrıldığı yer: ProfessionalClaimItemForm (sihirbazın taslak belge düğmeleri)</remarks>
 */
export function DraftIdentityCaseSelect({ clientIds, value, onChange, onLoaded }: {
  clientIds: readonly string[];
  value: string;
  onChange: (caseId: string) => void;
  onLoaded: (caseIds: readonly string[]) => void;
}) {
  const [cases, setCases] = useState<Array<{ id: string; fileNumber: string }> | null>(null);
  const [incomplete, setIncomplete] = useState(false);
  const key = clientIds.join('|');

  useEffect(() => {
    let current = true;
    setCases(null);
    onLoaded([]);
    // Bir müvekkilin dosyaları okunamazsa (görevli değil, bağlantı hatası) ötekilerinki yine gösterilir.
    void Promise.all(key.split('|').map((id) => assignedCases(id).catch(() => ({ options: [], complete: false })))).then((lists) => {
      if (!current) return;
      const unique = [...new Map(lists.flatMap((list) => list.options).map((option) => [option.id, option])).values()];
      setCases(unique);
      setIncomplete(lists.some((list) => !list.complete));
      onLoaded(unique.map((option) => option.id));
    });
    return () => { current = false; };
  }, [key, onLoaded]);

  if (cases === null) return <p className="text-[9px] text-gray-600">Dosyalarınız yükleniyor…</p>;
  if (cases.length === 0) {
    return (
      <p data-testid="taslak-belge-kimlik-dosyasi-yok" className="text-[9px] text-amber-800">
        Bu müvekkil için görevli olduğunuz dosya gösterilemiyor. Taslakta kimlik / vergi numarası boş kalır.
      </p>
    );
  }
  return (
    <div className="text-[9px] text-gray-700">
      <label className="block">
        Kimlik numarası için dosya
        <select value={value} onChange={(event) => onChange(event.target.value)} className="mt-0.5 block w-full rounded border px-1 py-1 text-xs">
          <option value="">Dosya seçilmedi (numara yazılmaz)</option>
          {cases.map((option) => <option key={option.id} value={option.id}>{option.fileNumber}</option>)}
        </select>
      </label>
      {incomplete && <p className="mt-0.5 text-amber-800">Bazı dosyalar listede gösterilemedi.</p>}
    </div>
  );
}
