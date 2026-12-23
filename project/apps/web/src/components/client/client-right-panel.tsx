'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, ArrowRight, CheckCircle2, CircleDashed, Loader2, ShieldAlert } from 'lucide-react';
import { api, type ClientActionCatalogItem, type ClientOperatingSnapshot } from '@/lib/api';
import { clientActionDescription, clientActionDisabledText, clientActionLabel, clientSignalActionName, clientSignalText } from './client-operating-texts';

interface ClientRightPanelProps {
  clientId: string;
  onNavigateActions: () => void;
  onNavigateActivity?: () => void;
}

type LoadState = 'loading' | 'ready' | 'error';

const COMMAND_ACTIONS = new Set<ClientActionCatalogItem['key']>([
  'intake.link.create',
  'poa.reminder.send',
  'notification.template.send',
  'document.request.send',
]);

const HEALTH_LABELS: Record<ClientOperatingSnapshot['health'], string> = {
  healthy: 'Sağlıklı',
  attention: 'Dikkat',
  blocked: 'Bloklu',
};

const RISK_LABELS: Record<ClientOperatingSnapshot['riskLevel'], string> = {
  low: 'Düşük risk',
  medium: 'Orta risk',
  high: 'Yüksek risk',
};

function healthClass(health: ClientOperatingSnapshot['health']) {
  if (health === 'blocked') return 'border-red-200 bg-red-50 text-red-800';
  if (health === 'attention') return 'border-amber-200 bg-amber-50 text-amber-800';
  return 'border-emerald-200 bg-emerald-50 text-emerald-800';
}

function severityClass(severity: ClientOperatingSnapshot['signals'][number]['severity']) {
  if (severity === 'critical') return 'border-red-200 bg-red-50 text-red-800';
  if (severity === 'warning') return 'border-amber-200 bg-amber-50 text-amber-800';
  return 'border-blue-200 bg-blue-50 text-blue-800';
}

function sortVisibleActions(items: ClientActionCatalogItem[]) {
  return items
    .filter((item) => item.visibility === 'visible')
    .sort((a, b) => a.order - b.order);
}

function isCommandAction(item: ClientActionCatalogItem) {
  return COMMAND_ACTIONS.has(item.key);
}

export function ClientRightPanel({ clientId, onNavigateActions, onNavigateActivity }: ClientRightPanelProps) {
  const [state, setState] = useState<LoadState>('loading');
  const [snapshot, setSnapshot] = useState<ClientOperatingSnapshot | null>(null);
  const [actions, setActions] = useState<ClientActionCatalogItem[]>([]);
  // WSMR-A4m: baslangic yuklemesi hatasinda salt-okuma tekrar deneme icin.
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setState('loading');

    Promise.all([api.getClientOperatingSnapshot(clientId), api.getClientActionCatalog(clientId)])
      .then(([snap, catalog]) => {
        if (!active) return;
        setSnapshot(snap.data);
        setActions(sortVisibleActions(catalog.data));
        setState('ready');
      })
      .catch(() => {
        if (!active) return;
        // WSMR-A4m: `state('error')` ile bos veriden AYRI tutulur (zaten
        // vardi). Eklenen: gorunur salt-okuma retry.
        setSnapshot(null);
        setActions([]);
        setState('error');
      });

    return () => {
      active = false;
    };
  }, [clientId, loadAttempt]);

  const importantSignals = useMemo(
    () =>
      (snapshot?.signals ?? [])
        .filter((signal) => signal.severity === 'critical' || signal.severity === 'warning')
        .slice(0, 4),
    [snapshot],
  );
  const enabledActions = useMemo(() => actions.filter((item) => item.enabled).slice(0, 4), [actions]);
  const disabledActions = useMemo(() => actions.filter((item) => !item.enabled).slice(0, 4), [actions]);

  if (state === 'loading') {
    return (
      <aside className="w-full min-w-0 rounded-xl border bg-white p-4 text-sm text-gray-500 xl:sticky xl:top-4 xl:self-start" role="status" aria-label="Operasyon paneli yükleniyor">
        <div className="flex items-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          Operasyon paneli yükleniyor...
        </div>
      </aside>
    );
  }

  if (state === 'error' || !snapshot) {
    return (
      <aside className="w-full min-w-0 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 xl:sticky xl:top-4 xl:self-start" role="alert" aria-label="Operasyon paneli hatası">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            Operasyon paneli yüklenemedi.
          </span>
          <button
            type="button"
            onClick={() => setLoadAttempt((n) => n + 1)}
            className="shrink-0 text-xs font-medium underline hover:text-red-900"
          >
            Tekrar dene
          </button>
        </div>
      </aside>
    );
  }

  return (
    <aside className="order-2 w-full min-w-0 space-y-4 overflow-hidden rounded-xl border bg-white p-4 xl:sticky xl:top-4 xl:self-start" aria-label="Operasyon paneli">
      <div>
        <p className="text-sm font-semibold text-gray-900">Operasyon paneli</p>
        <p className="mt-1 text-xs text-gray-500">Salt okunur durum ve işlem özeti</p>
      </div>

      <div className={`min-w-0 rounded-lg border px-3 py-2 text-sm ${healthClass(snapshot.health)}`}>
        <div className="flex min-w-0 items-center justify-between gap-3">
          <span className="truncate font-medium">{HEALTH_LABELS[snapshot.health]}</span>
          <span className="shrink-0 text-xs">{RISK_LABELS[snapshot.riskLevel]}</span>
        </div>
      </div>

      <section className="min-w-0">
        <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-gray-500">
          <ShieldAlert className="h-3.5 w-3.5" />
          Sinyaller
        </div>
        {importantSignals.length > 0 ? (
          <div className="space-y-2">
            {importantSignals.map((signal) => {
              const text = clientSignalText(signal, snapshot.contact.missingFields);
              const actionName = signal.actionKey ? clientSignalActionName(signal.actionKey) : null;
              return (
              <div key={`${signal.key}-${signal.target.caseId ?? 'client'}`} className={`min-w-0 rounded-lg border px-3 py-2 ${severityClass(signal.severity)}`}>
                <p className="break-words text-sm font-medium">{text.label}</p>
                <p className="mt-1 break-words text-xs opacity-80">{text.description}</p>
                {actionName && <p className="mt-1 break-words text-xs opacity-80">İlgili işlem: {actionName}</p>}
              </div>
              );
            })}
          </div>
        ) : (
          <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            Kritik veya uyarı sinyali yok.
          </div>
        )}
      </section>

      <section className="min-w-0">
        <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-gray-500">
          <CircleDashed className="h-3.5 w-3.5" />
          Hızlı aksiyonlar
        </div>
        <div className="space-y-2">
          {enabledActions.length > 0 ? (
            enabledActions.map((item) => (
              <ActionSummary
                key={item.key}
                item={item}
                onNavigateActions={onNavigateActions}
                onNavigateActivity={onNavigateActivity}
              />
            ))
          ) : (
            <p className="rounded-lg border bg-gray-50 px-3 py-2 text-sm text-gray-500">Aktif aksiyon yok.</p>
          )}
        </div>
      </section>

      {disabledActions.length > 0 && (
        <section className="min-w-0">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">Kapalı aksiyonlar</div>
          <div className="space-y-2">
            {disabledActions.map((item) => (
              <div key={item.key} className="rounded-lg border bg-gray-50 px-3 py-2">
                <p className="text-sm font-medium text-gray-700">{clientActionLabel(item)}</p>
                <p className="mt-1 text-xs text-gray-500">{clientActionDisabledText(item)}</p>
              </div>
            ))}
          </div>
        </section>
      )}
    </aside>
  );
}

function ActionSummary({
  item,
  onNavigateActions,
  onNavigateActivity,
}: {
  item: ClientActionCatalogItem;
  onNavigateActions: () => void;
  onNavigateActivity?: () => void;
}) {
  const isActivity = item.key === 'activity.view_timeline';
  const isCommand = isCommandAction(item);
  const label = clientActionLabel(item);

  return (
    <div className="min-w-0 rounded-lg border px-3 py-2">
      <p className="break-words text-sm font-medium text-gray-900">{label}</p>
      <p className="mt-1 break-words text-xs text-gray-500">{clientActionDescription(item)}</p>
      <div className="mt-2">
        {isActivity ? (
          <button
            type="button"
            onClick={onNavigateActivity ?? onNavigateActions}
            aria-label={`${label} aktivite tabında aç`}
            className="inline-flex items-center gap-1 rounded-md border border-blue-200 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50"
          >
            Aktiviteyi aç
            <ArrowRight className="h-3 w-3" />
          </button>
        ) : item.href && !isCommand ? (
          <Link
            href={item.href}
            aria-label={`${label} bağlantısını aç`}
            className="inline-flex items-center gap-1 rounded-md border border-blue-200 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50"
          >
            Aç
            <ArrowRight className="h-3 w-3" />
          </Link>
        ) : (
          <button
            type="button"
            onClick={onNavigateActions}
            aria-label={`${label} işlemler tabında aç`}
            className="inline-flex items-center gap-1 rounded-md border border-blue-200 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50"
          >
            İşlemler'de aç
            <ArrowRight className="h-3 w-3" />
          </button>
        )}
      </div>
    </div>
  );
}
