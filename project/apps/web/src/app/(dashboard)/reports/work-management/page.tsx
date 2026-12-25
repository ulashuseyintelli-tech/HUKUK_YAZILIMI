'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import { OfficeApprovalDetailDrawer } from '@/components/office-approval/OfficeApprovalDetailDrawer';
import { actionLabel } from '@/components/office-approval/labels';
import { useAuth } from '@/lib/auth-context';
import type { ApiHttpError } from '@/lib/api-error';
import { getWorkManagement, isLinkedTaskId } from '@/lib/work-distribution-api';

type Report = Awaited<ReturnType<typeof getWorkManagement>>;
type DigestTask = Report['data']['tasks'][number];
type DistributionProps =
  | { label: 'Kişi'; rows: Report['data']['byPerson'] }
  | { label: 'Havuz'; rows: Report['data']['byPool'] };

function waitingTime(task: DigestTask) {
  if (!task.awaitingReview) return '—';
  if (!task.reviewSubmittedAt || task.waitingMs == null) return 'Gönderim zamanı bilinmiyor';
  const minutes = Math.floor(task.waitingMs / 60_000);
  if (task.waitingMs > 0 && minutes === 0) return '1 dk’dan az';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  return [days && days + ' gün', hours && hours + ' sa', minutes % 60 + ' dk'].filter(Boolean).join(' ');
}

function Distribution({ label, rows }: DistributionProps) {
  const title = label + ' bazında dağılım';
  return (
    <section className="min-w-0 overflow-hidden rounded-xl border bg-white">
      <h2 className="border-b px-4 py-3 font-semibold">{title}</h2>
      {rows === null || rows.length === 0 ? (
        <p className="p-4 text-sm text-muted-foreground">
          {rows === null ? 'Kapsam dışı' : 'Bu kapsamda gösterilecek dağılım yok.'}
        </p>
      ) : (
        <div className="max-h-80 overflow-auto">
          <table aria-label={title} className="w-full text-right text-sm tabular-nums">
            <thead className="sticky top-0 bg-gray-50 text-xs text-gray-600">
              <tr>
                <th scope="col" className="px-4 py-3 text-left">{label}</th>
                <th scope="col" className="px-3 py-3">Açık</th>
                <th scope="col" className="px-3 py-3">Geciken</th>
                <th scope="col" className="px-3 py-3">Kontrolde</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.map(row => (
                <tr key={'poolId' in row ? row.poolId : row.assigneeId} className="hover:bg-gray-50">
                  <th scope="row" className="px-4 py-3 text-left font-medium">{row.displayName}</th>
                  <td className="px-3 py-3">{row.openTasks}</td>
                  <td className="px-3 py-3">{row.overdueTasks}</td>
                  <td className="px-3 py-3">{row.awaitingReview}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Digest({ data, meta, refresh }: Report & { refresh: () => void }) {
  const [requestId, setRequestId] = useState<string | null>(null);
  const requestScope = data.withoutApprover?.scope;
  const metrics = [
    ['Açık görev', data.openTasks],
    ['Atanmamış', data.unassignedTasks],
    ['Geciken', data.overdueTasks],
    ['Kontrolde bekleyen', data.awaitingReview],
    ['Şu an karara bağlanamayan talep', data.withoutApprover?.count ?? 'Kapsam dışı',
      requestScope === 'OWN_AND_INBOX' ? 'Kendi talepleriniz ve yetkili olduğunuz gelen kutusundaki talepler'
        : requestScope === 'OWN' ? 'Yalnızca kendi talepleriniz' : null],
  ] as const;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <span className="rounded-md bg-slate-100 px-2 py-1 font-medium text-slate-700">
          {meta.taskScope === 'OFFICE' ? 'Bürodaki tüm görevler' : 'Yalnızca görebildiğiniz görevler'}
        </span>
        <p>Hesaplama zamanı{' '}
          <time dateTime={meta.asOf}>{new Date(meta.asOf).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' })} TSİ</time>
        </p>
      </div>
      <dl className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        {metrics.map(([label, value, description]) => (
          <div key={label} className="flex flex-col justify-between gap-3 rounded-xl border bg-white p-4 last:col-span-2 lg:last:col-span-1">
            <dt className="text-sm text-muted-foreground">{label}</dt>
            <dd className={typeof value === 'number' ? 'text-2xl font-semibold tabular-nums' : 'font-medium text-muted-foreground'}>{value}</dd>
            {description && <dd className="text-xs text-muted-foreground">{description}</dd>}
          </div>
        ))}
      </dl>
      <p className="text-sm text-muted-foreground">Bir görev birden fazla grupta yer alabilir. Açık görev sayısında her görev bir kez sayılır.</p>
      <section className="overflow-hidden rounded-xl border bg-white">
        <div className="space-y-1 border-b px-4 py-3">
          <h2 className="font-semibold">Günlük özet</h2>
          <p className="text-sm text-muted-foreground">
            Atanmamış, geciken veya kontrolde bekleyen görevler. Kontrolde en uzun süredir bekleyen görevler önce gösterilir.
          </p>
        </div>
        {data.tasks.length === 0 ? (
          <p className="p-6 text-center text-sm text-muted-foreground">
            {data.openTasks === 0 ? 'Bu kapsamda açık görev yok.' : 'Bu kapsamda özete giren görev yok.'}
          </p>
        ) : (
          <div className="max-h-96 overflow-auto">
            <table aria-label="Günlük özet" className="w-full text-left text-sm">
              <thead className="sticky top-0 bg-gray-50 text-xs text-gray-600">
                <tr>
                  <th scope="col" className="px-4 py-3">Görev</th>
                  <th scope="col" className="px-4 py-3">Durum</th>
                  <th scope="col" className="px-4 py-3 text-right">Kontrolde geçen süre</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {data.tasks.map((task, index) => (
                  <tr key={task.taskId} className="hover:bg-gray-50">
                    <th scope="row" className="px-4 py-3 font-medium">
                      {isLinkedTaskId(task.taskId) && task.taskUrl === '/tasks?taskId=' + encodeURIComponent(task.taskId) ? (
                        <Link href={task.taskUrl} prefetch={false} className="inline-flex items-center gap-1 whitespace-nowrap text-primary hover:underline">
                          Görev {index + 1}<ArrowUpRight aria-hidden="true" className="h-4 w-4" />
                        </Link>
                      ) : 'Bağlantı kullanılamıyor'}
                    </th>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1 text-xs font-medium">
                        {task.awaitingReview && <span className="rounded-md bg-blue-50 px-2 py-1 text-blue-800">Kontrolde</span>}
                        {task.unassigned && <span className="rounded-md bg-slate-100 px-2 py-1 text-slate-700">Atanmamış</span>}
                        {task.overdue && <span className="rounded-md bg-amber-50 px-2 py-1 text-amber-900">Geciken</span>}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{waitingTime(task)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {data.withoutApprover && data.withoutApprover.count > 0 && (
        <section className="overflow-hidden rounded-xl border bg-white">
          <h2 className="border-b px-4 py-3 font-semibold">Şu an karara bağlanamayan talepler</h2>
          <ul className="max-h-72 divide-y overflow-auto">
            {data.withoutApprover.requests.map(row => (
              <li key={row.id}>
                <button
                  type="button"
                  className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left text-sm hover:bg-slate-50"
                  onClick={() => setRequestId(row.id)}
                >
                  <span className="font-medium text-blue-700">{actionLabel(row.actionCode)}</span>
                  <time dateTime={row.createdAt} className="text-muted-foreground">
                    {new Date(row.createdAt).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' })} TSİ
                  </time>
                </button>
              </li>
            ))}
          </ul>
          {requestId && (
            <OfficeApprovalDetailDrawer
              key={requestId} requestId={requestId} onClose={() => setRequestId(null)} onDecided={refresh}
            />
          )}
        </section>
      )}
      <div className="grid gap-4 xl:grid-cols-2">
        <Distribution label="Kişi" rows={data.byPerson} />
        <Distribution label="Havuz" rows={data.byPool} />
      </div>
      {data.escalationEngine ? <EscalationEngine {...data.escalationEngine} /> : (
        <p className="text-xs text-muted-foreground">
          Sunucudan zamanlanmış işlerin ve eskalasyonun çalıştığına dair doğrulama alınamıyor.
        </p>
      )}
    </>
  );
}

/** Owner kararı 2-A: salt okunur. Ayar buradan değişmez; son çalışma bilinmiyorsa "çalışıyor" denmez. */
function EscalationEngine({ enabled, lastRunAt, lastRunFailed }: NonNullable<Report['data']['escalationEngine']>) {
  return (
    <section data-testid="escalation-engine" className="rounded-xl border bg-white p-4 text-sm">
      <h2 className="font-semibold">Otomatik uyarı motoru (dosya görevleri ve bekleyen kontroller)</h2>
      <p className="mt-1">Ayar: {enabled ? 'Açık' : 'Kapalı'}.</p>
      <p>
        Son çalışma: {lastRunAt
          ? new Date(lastRunAt).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' }) + ' TSİ' + (lastRunFailed ? ' (tur hatayla bitti)' : '')
          : enabled ? 'bilinmiyor (sunucu başladığından beri biten tur yok)' : 'bilinmiyor'}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">Ayar bu ekrandan değiştirilemez. Öteki zamanlanmış işler için doğrulama alınamıyor.</p>
    </section>
  );
}

function WorkManagement() {
  const [result, setResult] = useState<Report | 'loading' | 'forbidden' | 'failed'>('loading');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let current = true;
    getWorkManagement().then(
      report => { if (current) setResult(report); },
      (error: ApiHttpError) => { if (current) setResult(error?.status === 403 ? 'forbidden' : 'failed'); },
    );
    return () => { current = false; };
  }, [revision]);

  function refresh() {
    setResult('loading');
    setRevision(n => n + 1);
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">İş yönetimi</h1>
        <button
          type="button"
          onClick={refresh}
          disabled={result === 'loading'}
          className="inline-flex items-center gap-2 rounded-lg border bg-white px-3 py-2 text-sm font-medium hover:bg-gray-50 disabled:opacity-50"
        >
          <RefreshCw aria-hidden="true" className="h-4 w-4" />
          {result === 'failed' ? 'Tekrar dene' : 'Yenile'}
        </button>
      </div>
      {result === 'loading' ? <p role="status" className="text-muted-foreground">İş özeti yükleniyor…</p>
        : result === 'forbidden' || result === 'failed' ? (
          <p role="alert" className="rounded-xl border border-red-200 bg-white p-6 text-center font-medium text-red-700">
            {result === 'forbidden' ? 'Bu özeti görme yetkiniz yok.' : 'İş özeti yüklenemedi.'}
          </p>
        ) : <Digest {...result} refresh={refresh} />}
    </div>
  );
}

export default function WorkManagementPage() {
  const { user, loading } = useAuth();
  if (loading || !user) return null;
  return <WorkManagement key={JSON.stringify([user.tenantId, user.id, user.role])} />;
}
