'use client';

import { useState } from 'react';
import { useAuth } from '@/lib/auth-context';
import { createIdempotencyKey } from '@/lib/idempotency-key';
import { useSubmitLock } from '@/lib/use-submit-lock';
import {
  getAssignmentPools, submitPoolOperation,
  type PoolCommand, type PoolIntent, type PoolOption, type PoolOutcome,
} from '@/lib/work-distribution-api';

const button = 'rounded-lg bg-primary px-3 py-2 text-sm font-medium text-white hover:bg-primary/90 disabled:opacity-50';
const secondary = 'rounded-lg border px-3 py-2 text-sm hover:bg-slate-50 disabled:opacity-50';

type AssignmentCommand = Extract<PoolCommand, { operation: 'ASSIGN' }>;
type AssignmentReceipt = {
  resume?: AssignmentCommand;
  onPending?: (pending: AssignmentCommand | null) => void;
};

interface PoolActionProps extends AssignmentReceipt {
  intent: PoolIntent | null;
  label: string;
  onLock: (locked: boolean) => void;
  onConfirmed: () => Promise<void>;
}

// Hesap veya nesne değiştiğinde çağıran yeni bir anahtarla bileşeni yeniden kurar.
export function PoolAction({ intent, label, onLock, onConfirmed, resume, onPending }: PoolActionProps) {
  const { run, isMounted } = useSubmitLock();
  const [pending, setPending] = useState<PoolCommand | null>(resume ?? null);
  const [outcome, setOutcome] = useState<PoolOutcome | null>(null);
  const [busy, setBusy] = useState(false);

  function submit(mode: 'submit' | 'check' | 'retry') {
    void run(async () => {
      let command = pending;
      if (mode === 'submit') {
        if (!intent || pending || outcome?.state === 'confirmed') return;
        try {
          command = { ...intent, idempotencyKey: createIdempotencyKey() };
        } catch {
          setOutcome({ state: 'rejected', message: 'Güvenli işlem anahtarı üretilemedi. İşlem başlatılmadı.' });
          return;
        }
      }
      if (!command) return;
      setBusy(true);
      onLock(true);
      // Satır, yanıt gelmeden de yenilenebilir. Yalnız kullanıcının bu görevdeki komutunu sakla.
      if (command.operation === 'ASSIGN') onPending?.(command);
      const result = await submitPoolOperation(command, mode, isMounted);
      if (!isMounted()) return;
      if (command.operation === 'ASSIGN' && result.state !== 'pending') onPending?.(null);
      setOutcome(result);
      setPending(result.state === 'pending' ? command : null);
      // Doğrulanan yazımda kilidi yeni formun sahibi yönetir. Yenileme sonrası eski işlem tekrar kilitlemez.
      if (result.state === 'confirmed') await onConfirmed();
      else if (result.state === 'rejected') onLock(false);
      if (isMounted()) setBusy(false);
    });
  }

  if (outcome?.state === 'confirmed') return null;
  return (
    <div className="space-y-2">
      {outcome && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{outcome.message}</p>}
      {pending ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={secondary} disabled={busy} onClick={() => submit('check')}>Sonucu doğrula</button>
          {outcome?.state === 'pending' && outcome.canRetry && (
            <button type="button" className={button} disabled={busy} onClick={() => submit('retry')}>Aynı işlemle tekrar dene</button>
          )}
        </div>
      ) : !intent && outcome?.state === 'rejected' ? null : (
        <button type="button" className={button} disabled={!intent || busy} onClick={() => submit('submit')}>
          {busy ? 'İşlem doğrulanıyor…' : label}
        </button>
      )}
    </div>
  );
}

type Props = AssignmentReceipt & {
  task: { id: string; title: string; status: string; reviewStatus?: string | null;
    assigneeId?: string | null; assignee?: unknown; assigneeRestricted?: boolean };
  onAssigned: () => Promise<void>;
};

export function AssignFromPool({ task, onAssigned, resume, onPending }: Props) {
  const { user, loading } = useAuth();
  if (loading || !user || !['ADMIN', 'USER'].includes(user.role) || task.assigneeId !== null || task.assignee
    || task.assigneeRestricted || !['PENDING', 'IN_PROGRESS'].includes(task.status) || task.reviewStatus === 'AWAITING') return null;
  return <AssignDialog key={JSON.stringify([user.tenantId, user.id, user.role, task.id])}
    task={task} onAssigned={onAssigned} resume={resume} onPending={onPending} admin={user.role === 'ADMIN'} />;
}

function AssignDialog({ task, onAssigned, admin, resume, onPending }: Props & { admin: boolean }) {
  const { run, isMounted } = useSubmitLock();
  const [open, setOpen] = useState(false);
  const [locked, setLocked] = useState(!!resume);
  const [loading, setLoading] = useState(false);
  const [pools, setPools] = useState<PoolOption[] | null>(null);
  const [poolId, setPoolId] = useState('');
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState(false);

  function show() {
    void run(async () => {
      setOpen(true);
      setLoading(true);
      setPoolId('');
      setPools([]);
      setError('');
      try {
        const rows = await getAssignmentPools(admin);
        if (isMounted()) setPools(rows.filter(row => !('isActive' in row) || row.isActive));
      } catch (e) {
        if (isMounted()) setError((e as { status?: number })?.status === 403
          ? 'Havuzları görme yetkiniz yok.' : 'Atama havuzları yüklenemedi.');
      } finally {
        if (isMounted()) setLoading(false);
      }
    });
  }

  async function refresh() {
    setConfirmed(true);
    setLoading(true);
    try {
      await onAssigned();
      if (isMounted()) setOpen(false);
    } catch {
      if (isMounted()) setError('Görev atandı ancak liste yenilenemedi.');
    } finally {
      if (isMounted()) setLoading(false);
    }
  }

  const trigger = (
    <button type="button" onClick={locked ? () => setOpen(true) : show} className="whitespace-nowrap rounded-md border px-2 py-1 text-xs font-medium text-primary hover:bg-slate-50">
      {locked ? 'Atama sonucunu kontrol et' : 'Havuza ata'}
    </button>
  );
  if (!open && !locked) return trigger;
  return (
    <>
    {!open && trigger}
    <div hidden={!open} className={open ? 'fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4' : 'hidden'}>
      <div role="dialog" aria-modal="true" aria-label="Havuza ata" className="w-full max-w-md space-y-4 rounded-xl bg-white p-6 shadow-lg">
        <h2 className="text-lg font-semibold">Havuza ata</h2>
        <p className="break-words text-sm">{task.title}</p>
        {loading ? <p role="status">Yükleniyor…</p> : error ? (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-red-700">{error}</p>
            <button type="button" className={secondary} onClick={confirmed ? refresh : show}>
              {confirmed ? 'Listeyi yeniden yükle' : 'Tekrar dene'}
            </button>
          </div>
        ) : pools === null ? (
          <PoolAction label="Atamayı yap" intent={null} resume={resume} onPending={onPending}
            onLock={setLocked} onConfirmed={refresh} />
        ) : !pools.length ? <p role="status">Etkin havuz yok.</p> : (
          <>
            <label className="block text-sm font-medium">
              Atama havuzu
              <select value={poolId} disabled={locked} onChange={e => setPoolId(e.target.value)}
                className="mt-1 w-full rounded-lg border px-3 py-2 font-normal">
                <option value="">Havuz seçin</option>
                {pools.map(pool => <option key={pool.id} value={pool.id}>{pool.name}</option>)}
              </select>
            </label>
            <p className="text-sm text-muted-foreground">Görev, seçilen havuzda sırası gelen ilk uygun üyeye atanır.</p>
            <PoolAction label="Atamayı yap" onPending={onPending} onLock={setLocked} onConfirmed={refresh}
              intent={poolId ? { operation: 'ASSIGN', taskId: task.id, input: { poolId } } : null} />
          </>
        )}
        <button type="button" disabled={loading} className={secondary} onClick={() => setOpen(false)}>{locked ? 'Kapat' : 'Vazgeç'}</button>
      </div>
    </div>
    </>
  );
}
