'use client';

import type { RegistryEvidenceDTO, RegistryEvidenceNoticeDTO } from '@/lib/api';
import { turkeyToday } from '@/lib/turkey-calendar';

export const EMPTY_REGISTRY_EVIDENCE = { registrySource: '', registryQueriedAt: '' };
type Evidence = typeof EMPTY_REGISTRY_EVIDENCE;

/** İstekte yalnız doldurulan alanlar gider. */
export const enteredEvidence = ({ registrySource, registryQueriedAt }: Evidence): RegistryEvidenceDTO => ({
  ...(registrySource.trim() && { registrySource: registrySource.trim() }),
  ...(registryQueriedAt && { registryQueriedAt }),
});

/** Nüfus adres yanıtında kaynak sistem adı ve sorgu tarihi (owner kararı 27.12.2026, soru 24-B). Yolun kapalı olduğunu sunucu metni söyler. */
export function RegistryEvidenceFields({ notice, value, onChange }: { notice: RegistryEvidenceNoticeDTO; value: Evidence; onChange: (value: Evidence) => void }) {
  return (
    <fieldset className="p-3 space-y-2 border rounded-lg">
      <legend className="px-1 text-sm font-medium">Yanıtın kaynağı</legend>
      <p role="note" className="text-sm text-gray-600">{notice.text}</p>
      <div className="grid grid-cols-2 gap-2">
        <label className="text-sm">
          Yanıtta yazan kaynak sistem
          <input
            type="text"
            maxLength={200}
            value={value.registrySource}
            onChange={(e) => onChange({ ...value, registrySource: e.target.value })}
            className="w-full px-3 py-2 mt-1 border rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
          />
        </label>
        <label className="text-sm">
          Yanıtta yazan sorgu tarihi
          <input
            type="date"
            max={turkeyToday()}
            value={value.registryQueriedAt}
            onChange={(e) => onChange({ ...value, registryQueriedAt: e.target.value })}
            className="w-full px-3 py-2 mt-1 border rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
          />
        </label>
      </div>
    </fieldset>
  );
}
