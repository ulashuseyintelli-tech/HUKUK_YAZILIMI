'use client';

import { type ReactNode, useEffect, useState } from 'react';
import { toActionErrorMessage } from '@/lib/action-error';
import type { ApiHttpError } from '@/lib/api-error';
import type { WorkloadMeta } from '@/lib/work-distribution-api';

type Report<Row> = { meta: WorkloadMeta; data: Row[] };

export function WorkloadReport<Row>({ load, children }: {
  load: () => Promise<Report<Row>>;
  children: (rows: Row[]) => ReactNode;
}) {
  const [report, setReport] = useState<Report<Row> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setError(null);
    setReport(null);
    load().then(
      (result) => { if (current) setReport(result); },
      (err: ApiHttpError) => {
        if (!current) return;
        setError(err?.status === 403 ? 'Yetkiniz yok' : toActionErrorMessage(err, 'Rapor yüklenemedi.'));
      },
    );
    return () => { current = false; };
  }, [load, attempt]);

  if (error) {
    return (
      <div role="alert" className="rounded-xl border bg-white p-6 text-center">
        <p className="font-medium text-red-600">{error}</p>
        <button type="button" onClick={() => setAttempt(n => n + 1)} className="mt-2 text-sm text-primary underline">
          Tekrar dene
        </button>
      </div>
    );
  }
  if (!report) return <p role="status" className="p-4 text-muted-foreground">Rapor yükleniyor…</p>;

  const { meta, data } = report;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border bg-white p-4">
        <div className="space-y-1 text-sm text-muted-foreground">
          <p className="font-medium text-foreground">Yalnız planlama içindir.</p>
          <p>{meta.taskScope === 'OFFICE' ? 'Bürodaki tüm görevler' : 'Yalnızca görebildiğiniz görevler'}
            {' · '}{meta.caseScope === 'OFFICE' ? 'Bürodaki tüm dosyalar' : 'Yalnızca görebildiğiniz dosyalar'}
          </p>
          <p>Hesaplama zamanı <time dateTime={meta.asOf}>{new Date(meta.asOf).toLocaleString('tr-TR')}</time></p>
          <p>Geciken ve kontrolde bekleyen görevler açık görev sayısına dahildir.</p>
        </div>
        <div className="rounded-lg bg-gray-50 px-4 py-3">
          <p className="text-sm text-muted-foreground">Atanmamış açık görev</p>
          <p className="text-2xl font-semibold">{meta.unassignedTasks}</p>
        </div>
      </div>
      {data.length === 0
        ? <p className="rounded-xl border bg-white p-8 text-center text-muted-foreground">Henüz veri yok</p>
        : children(data)}
    </div>
  );
}
