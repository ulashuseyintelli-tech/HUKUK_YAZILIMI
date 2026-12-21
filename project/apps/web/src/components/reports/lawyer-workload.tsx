'use client';

import { useState } from 'react';
import { getLawyerWorkload } from '@/lib/work-distribution-api';
import { WorkloadReport } from './workload-report';

const measures = [
  ['openTasks', 'Açık görev'],
  ['overdueTasks', 'Geciken'],
  ['awaitingReview', 'Kontrolde bekleyen'],
  ['activeCases', 'Açık dosya'],
] as const;

export function LawyerWorkloadReport() {
  const [view, setView] = useState<'table' | 'cards'>('cards');

  return (
    <WorkloadReport load={getLawyerWorkload}>
      {(lawyers) => (
        <>
          <div className="flex items-center justify-between">
            <h3 className="font-semibold">Avukat İş Yükü ({lawyers.length})</h3>
            <div className="flex gap-1 rounded-lg bg-gray-100 p-1">
              {(['cards', 'table'] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={view === mode}
                  onClick={() => setView(mode)}
                  className="rounded-md px-3 py-1 text-sm aria-pressed:bg-white aria-pressed:shadow"
                >
                  {mode === 'cards' ? 'Kartlar' : 'Tablo'}
                </button>
              ))}
            </div>
          </div>

          {view === 'cards' ? (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {lawyers.map(lawyer => (
                <div key={lawyer.id} className="rounded-xl border bg-white p-4">
                  <h4 className="mb-4 font-semibold">Av. {lawyer.name} {lawyer.surname}</h4>
                  <dl className="grid grid-cols-2 gap-3 text-center">
                    {measures.map(([key, label]) => (
                      <div key={key} className="rounded-lg bg-gray-50 p-2">
                        <dt className="text-xs text-gray-600">{label}</dt>
                        <dd className="font-semibold">{lawyer[key] ?? 'Kapsam dışı'}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              ))}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border bg-white">
              <table className="w-full text-right text-sm">
                <thead className="border-b bg-gray-50">
                  <tr>
                    <th scope="col" className="px-4 py-3 text-left">Avukat</th>
                    {measures.map(([key, label]) => <th scope="col" key={key} className="px-4 py-3">{label}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {lawyers.map(lawyer => (
                    <tr key={lawyer.id} className="hover:bg-gray-50">
                      <th scope="row" className="px-4 py-3 text-left font-medium">Av. {lawyer.name} {lawyer.surname}</th>
                      {measures.map(([key]) => <td key={key} className="px-4 py-3">{lawyer[key] ?? 'Kapsam dışı'}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </WorkloadReport>
  );
}
