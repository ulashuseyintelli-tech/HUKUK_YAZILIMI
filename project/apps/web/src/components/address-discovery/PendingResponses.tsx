'use client';

import type { InstitutionLetterDTO, UyapQueryDTO } from '@/lib/api';
import { INSTITUTION_NAMES } from './InstitutionLetterList';
import { QUERY_TYPE_NAMES } from './UyapQueryList';

interface PendingResponsesProps {
  queries: UyapQueryDTO[];
  letters: InstitutionLetterDTO[];
  onOpenQuery: (query: UyapQueryDTO) => void;
  onOpenLetter: (letter: InstitutionLetterDTO) => void;
}

/** Sonucu girilmemiş UYAP sorguları ile gönderilmemiş ya da yanıtlanmamış kurum yazıları; yanıt penceresini açar. */
export function PendingResponses({ queries, letters, onOpenQuery, onOpenLetter }: PendingResponsesProps) {
  if (!queries.length && !letters.length) return null;
  const items = [
    ...queries.map((query) => ({ id: query.id, name: `UYAP ${QUERY_TYPE_NAMES[query.queryType] ?? query.queryType}`, action: 'Sonucu gir', open: () => onOpenQuery(query) })),
    ...letters.map((letter) => ({
      id: letter.id,
      name: `${INSTITUTION_NAMES[letter.institution] ?? letter.institution}: ${letter.subject}`,
      action: letter.status === 'DRAFT' ? 'Gönderildi yap' : 'Yanıtı gir',
      open: () => onOpenLetter(letter),
    })),
  ];
  return (
    <section aria-label="Bekleyen yanıtlar" className="space-y-1.5">
      <h4 className="text-xs font-semibold text-gray-700">Bekleyen yanıtlar</h4>
      {items.map(({ id, name, action, open }) => (
        <div key={id} className="flex items-center justify-between gap-2 px-2.5 py-1.5 border border-amber-200 bg-amber-50 rounded text-xs">
          <span className="min-w-0 truncate">{name}</span>
          <button type="button" onClick={open} aria-label={`${name}: ${action}`} className="flex-shrink-0 px-2 py-1 font-medium text-blue-700 bg-white border border-blue-200 rounded hover:bg-blue-50">
            {action}
          </button>
        </div>
      ))}
    </section>
  );
}
