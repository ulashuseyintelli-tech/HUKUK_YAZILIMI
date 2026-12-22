'use client';

import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Pencil, Plus, RefreshCw, X } from 'lucide-react';
import { PoolAction } from '@/components/tasks/AssignFromPool';
import { useAuth } from '@/lib/auth-context';
import {
  getAssignmentPools, getPoolCandidates,
  type AssignmentPool, type PoolCandidate, type PoolIntent, type PoolOption,
} from '@/lib/work-distribution-api';

const plain = 'rounded-lg border bg-white px-3 py-2 text-sm hover:bg-slate-50 disabled:opacity-50';
const icon = 'rounded-md p-1.5 text-slate-600 hover:bg-slate-100 disabled:opacity-30';
const denied = 'Atama havuzlarını görme yetkiniz yok.';

export default function AssignmentPoolsPage() {
  const { user, loading } = useAuth();
  if (loading) return <p role="status">Yükleniyor…</p>;
  if (!user?.id || !user.tenantId || !['ADMIN', 'USER'].includes(user.role)) return <p role="alert">{denied}</p>;
  return <Pools key={JSON.stringify([user.tenantId, user.id, user.role])} admin={user.role === 'ADMIN'} />;
}

function Pools({ admin }: { admin: boolean }) {
  const [revision, setRevision] = useState(0);
  const [pools, setPools] = useState<Array<AssignmentPool | PoolOption>>([]);
  const [people, setPeople] = useState<PoolCandidate[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState<AssignmentPool | null>(null);

  function reload(message = '') {
    setNotice(message);
    setEditing(null);
    setLoading(true);
    setLocked(false);
    setError('');
    setRevision(value => value + 1);
  }

  useEffect(() => {
    let current = true;
    void Promise.allSettled([getAssignmentPools(admin), admin ? getPoolCandidates() : null]).then(([list, candidates]) => {
      if (!current) return;
      setLoading(false);
      if (list.status === 'rejected') {
        setPools([]);
        setPeople(null);
        setError(list.reason?.status === 403 ? denied : 'Atama havuzları yüklenemedi.');
        return;
      }
      setPools(list.value);
      if (candidates.status === 'rejected') {
        setPeople(null);
        setError(candidates.reason?.status === 403 ? 'Adayları görme yetkiniz yok.' : 'Üye adayları yüklenemedi.');
      } else {
        setPeople(candidates.value);
      }
    });
    return () => { current = false; };
  }, [admin, revision]);

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-xl font-bold">Atama havuzları</h1>
          <p className="text-sm text-muted-foreground">Görevler ekranında “Havuza ata” seçildiğinde sıradaki uygun üye atanır.</p>
        </div>
        <button type="button" disabled={loading || locked} className={plain + ' inline-flex items-center gap-2'} onClick={() => reload()}>
          <RefreshCw aria-hidden="true" className="h-4 w-4" /> Yenile
        </button>
      </div>
      {notice && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">{notice}</p>}
      {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p>}
      {loading ? <p role="status">Havuzlar yükleniyor…</p> : (
        <div className={people ? 'grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]' : ''}>
          {(!error || pools.length > 0) && (
            <section aria-labelledby="pool-list" className="rounded-xl border bg-white">
              <h2 id="pool-list" className="border-b p-4 font-semibold">{admin ? 'Tüm havuzlar' : 'Etkin havuzlar'}</h2>
              {!pools.length && <p className="p-4 text-sm text-muted-foreground">{admin ? 'Henüz atama havuzu yok.' : 'Etkin havuz yok.'}</p>}
              <ul className="divide-y">
                {pools.map(pool => (
                  <li key={pool.id} className={'flex items-center justify-between gap-3 p-4 ' + (editing?.id === pool.id ? 'bg-slate-50' : '')}>
                    <div className="min-w-0 space-y-1">
                      <h3 className="break-words font-medium">{pool.name}</h3>
                      {'version' in pool && (
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span className={pool.isActive ? 'rounded bg-emerald-50 px-2 py-1 text-emerald-800' : 'rounded bg-slate-100 px-2 py-1'}>
                            {pool.isActive ? 'Etkin' : 'Pasif'}
                          </span>
                          <span>{pool.memberUserIds.length} üye</span>
                          <span>Sürüm {pool.version}</span>
                        </div>
                      )}
                    </div>
                    {people && 'version' in pool && (
                      <button type="button" className={icon} disabled={locked} aria-label={pool.name + ' düzenle'} title="Düzenle"
                        onClick={() => { setNotice(''); setEditing(pool); }}>
                        <Pencil aria-hidden="true" className="h-4 w-4" />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {people && (
            <PoolEditor key={editing?.id ?? 'new'} pool={editing} people={people} locked={locked}
              onLock={setLocked} onCancel={() => setEditing(null)} onConfirmed={async () => reload(editing ? 'Havuz güncellendi.' : 'Havuz oluşturuldu.')} />
          )}
        </div>
      )}
    </div>
  );
}

function PoolEditor({ pool, people, locked, onLock, onCancel, onConfirmed }: {
  pool: AssignmentPool | null;
  people: PoolCandidate[];
  locked: boolean;
  onLock: (locked: boolean) => void;
  onCancel: () => void;
  onConfirmed: () => Promise<void>;
}) {
  const names = new Map(people.map(person => [person.userId, person.displayName]));
  const existing = pool?.memberUserIds ?? [];
  const [name, setName] = useState(pool?.name ?? '');
  const [active, setActive] = useState(pool?.isActive ?? true);
  const [selected, setSelected] = useState(() => existing.filter(id => names.has(id)));
  const unavailable = existing.filter(id => !names.has(id)).length;
  const remaining = people.filter(person => !selected.includes(person.userId));
  const input = { name: name.trim(), memberUserIds: selected };
  const intent: PoolIntent = pool
    ? { operation: 'UPDATE', poolId: pool.id, input: {
      ...input, version: pool.version, isActive: active,
      ...(pool.selectionRevision ? { selectionRevision: pool.selectionRevision } : {}),
    } }
    : { operation: 'CREATE', input };

  function move(index: number, by: number) {
    const changed = [...selected];
    const [member] = changed.splice(index, 1);
    changed.splice(index + by, 0, member);
    setSelected(changed);
  }

  return (
    <section aria-labelledby="pool-editor" className="space-y-4 rounded-xl border bg-white p-4">
      <div className="flex items-center justify-between gap-3">
        <h2 id="pool-editor" className="font-semibold">{pool ? 'Havuzu düzenle' : 'Yeni havuz'}</h2>
        {pool && <button type="button" disabled={locked} onClick={onCancel} className={plain}>Vazgeç</button>}
      </div>
      <label className="block text-sm font-medium">
        Havuz adı
        <input value={name} maxLength={120} disabled={locked} onChange={e => setName(e.target.value)}
          className="mt-1 w-full rounded-lg border px-3 py-2 font-normal disabled:bg-slate-50" />
      </label>
      {pool && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={active} disabled={locked} onChange={e => setActive(e.target.checked)} />
          Etkin havuz
        </label>
      )}
      <div className="space-y-2">
        <h3 className="text-sm font-semibold">Atama sırası <span className="font-normal text-slate-500">({selected.length}/200)</span></h3>
        {pool?.selectionRevision && (
          <p className="rounded-lg bg-amber-50 p-2 text-sm text-amber-900">
            Eski üyelikler kendiliğinden etkinleşmez. Geri dönen kişileri eklemek için aşağıdaki listeden yeniden seçin.
          </p>
        )}
        {unavailable > 0 && (
          <p className="rounded-lg bg-amber-50 p-2 text-sm text-amber-900">
            {unavailable} eski üye artık seçilebilir değil. Kaydettiğinizde bu üyeler listeden çıkarılır.
          </p>
        )}
        {selected.length === 0 && <p className="text-sm text-muted-foreground">Üye seçilmedi. Boş havuzdan görev atanamaz.</p>}
        <ol aria-label="Atama sırası" className="max-h-64 divide-y overflow-auto">
          {selected.map((id, index) => (
            <li key={id} className="flex items-center gap-2 py-1 text-sm">
              <span className="w-6 text-center tabular-nums text-slate-500">{index + 1}</span>
              <span className="min-w-0 flex-1 break-words">{names.get(id)}</span>
              <button type="button" className={icon} aria-label={names.get(id) + ' yukarı taşı'}
                disabled={locked || index === 0} onClick={() => move(index, -1)}><ArrowUp className="h-4 w-4" /></button>
              <button type="button" className={icon} aria-label={names.get(id) + ' aşağı taşı'}
                disabled={locked || index === selected.length - 1} onClick={() => move(index, 1)}><ArrowDown className="h-4 w-4" /></button>
              <button type="button" className={icon} aria-label={names.get(id) + ' çıkar'}
                disabled={locked} onClick={() => setSelected(selected.filter(member => member !== id))}><X className="h-4 w-4" /></button>
            </li>
          ))}
        </ol>
      </div>
      <div className="space-y-2 border-t pt-3">
        <h3 className="text-sm font-semibold">Üye ekle</h3>
        {!remaining.length && <p className="text-sm text-muted-foreground">Eklenecek başka aday yok.</p>}
        <div className="flex max-h-48 flex-wrap gap-2 overflow-auto">
          {remaining.map(person => (
            <button key={person.userId} type="button" aria-label={person.displayName + ' ekle'}
              disabled={locked || selected.length >= 200} className={plain + ' inline-flex items-center gap-1'}
              onClick={() => setSelected([...selected, person.userId])}>
              <Plus aria-hidden="true" className="h-4 w-4" />{person.displayName}
            </button>
          ))}
        </div>
      </div>
      <PoolAction intent={input.name && input.name.length <= 120 ? intent : null}
        label={pool ? 'Değişiklikleri kaydet' : 'Havuz oluştur'} onLock={onLock} onConfirmed={onConfirmed} />
    </section>
  );
}
