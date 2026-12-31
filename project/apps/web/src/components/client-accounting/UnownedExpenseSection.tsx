'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type UnownedExpenses } from '@/lib/api';
import { formatMoneyString } from '@/lib/api/client-accounting';
import { resolveMoneyInput } from '@/lib/money-input';
import { EvidenceSelect, field, FormButtons, labelClass } from './advance-form-parts';
import { actionRefusalText } from './read-refusal';

const CURRENCIES = ['TRY', 'USD', 'EUR', 'GBP'];
const shownDay = (day: string) => day.split('-').reverse().join('.');

/**
 * Müvekkili kalmamış dosyanın "sahibi bekleyen gider" kayıtları (owner kararı 27.12.2026, soru 14-A). Yalnız büronun bütün
 * müvekkillerine mali izni olan kişiye görünür: sunucu vermediyse bölüm hiç çizilmez, kayıt olup olmadığı da söylenmez.
 */
export function UnownedExpenseSection({ caseId }: { caseId: string }) {
  const [data, setData] = useState<UnownedExpenses | null>(null);
  const [open, setOpen] = useState(false);
  const [transferring, setTransferring] = useState('');
  const [notice, setNotice] = useState('');
  const current = useRef(caseId);
  const load = useCallback(async () => {
    current.current = caseId;
    const answer = await Promise.resolve(api.getUnownedExpenses(caseId)).catch(() => null);
    if (current.current === caseId) setData(answer && Array.isArray(answer.rows) ? answer : null);
  }, [caseId]);
  useEffect(() => {
    setData(null);
    setOpen(false);
    setTransferring('');
    setNotice('');
    void load();
    return () => { current.current = ''; };
  }, [load]);

  if (!data || (!data.clientless && data.rows.length === 0)) return null;
  return (
    <section aria-label="Sahibi bekleyen giderler" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-gray-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-medium">Sahibi bekleyen giderler</h4>
        {data.canRecord && !open && <button type="button" className="underline" onClick={() => { setNotice(''); setOpen(true); }}>Gider kaydet</button>}
      </div>
      <p className="mt-1 text-xs text-gray-700">Dosyada müvekkil kalmadıktan sonra bulunan giderler. Kimseye borç yazılmaz, hiçbir toplama girmez. Yalnız büronun bütün müvekkillerinin mali bilgilerini görebilen kişiler görür.</p>
      {notice && <p role="status" className="mt-1 text-emerald-700">{notice}</p>}
      {data.pending > 0 && <p className="mt-1 text-xs text-amber-800">Onay bekleyen gider talebi: {data.pending}</p>}
      {data.rows.length === 0 ? <p className="mt-1 text-gray-600">Kayıtlı gider yok.</p> : (
        <ul className="mt-2 space-y-1">
          {data.rows.map((row) => (
            <li key={row.id}>{shownDay(row.expenseDate)} · <strong>{formatMoneyString(row.amount, row.currency)}</strong> · {row.description} · Belge: {row.documentRef} · {row.reason}
              {row.transfer && <span className="block text-xs text-gray-700">{row.transfer.target === 'CLIENT' ? `Müvekkile aktarıldı: ${row.transfer.clientName ?? 'Müvekkil'}` : 'Büro gideri olarak kapatıldı'} · {new Date(row.transfer.createdAt).toLocaleDateString('tr-TR')} · Belge: {row.transfer.documentRef} · {row.transfer.reason}</span>}
              {row.transferPending && <span className="block text-xs text-amber-800">Aktarım talebi onay bekliyor.</span>}
              {data.canTransfer && !row.transfer && !row.transferPending && transferring !== row.id && <button type="button" className="ml-2 underline" aria-label={`Aktar: ${row.description}`} onClick={() => { setNotice(''); setTransferring(row.id); }}>Aktar</button>}
              {data.canTransfer && transferring === row.id && <TransferForm caseId={caseId} expenseId={row.id} data={data} onCancel={() => setTransferring('')}
                onDone={(message) => { setTransferring(''); setNotice(`${message} Onaylanana kadar gider aktarılmaz.`); void load(); }} />}
            </li>
          ))}
        </ul>
      )}
      {open && <RecordForm caseId={caseId} data={data} onCancel={() => setOpen(false)} onDone={(message) => { setOpen(false); setNotice(`${message} Onaylanana kadar kayıt yazılmaz.`); void load(); }} />}
    </section>
  );
}

/** S33 (A): giderin sahibi belli olunca bugün dosyaya bağlı müvekkile ya da büroya aktarma talebi. */
function TransferForm({ caseId, expenseId, data, onCancel, onDone }: { caseId: string; expenseId: string; data: UnownedExpenses; onCancel: () => void; onDone: (message: string) => void }) {
  const [target, setTarget] = useState('');
  const [reason, setReason] = useState('');
  const [documentRef, setDocumentRef] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const clients = data.clients ?? [];

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!target || !reason.trim() || !documentRef) return setError('Giderin kime aktarılacağı, gerekçe ve dayanak evrak zorunludur.');
    setBusy(true);
    setError('');
    try {
      onDone((await api.requestUnownedExpenseTransfer(caseId, expenseId, {
        ...(target === 'OFFICE' ? { target: 'OFFICE' as const } : { target: 'CLIENT' as const, clientId: target.slice('CLIENT:'.length) }), reason: reason.trim(), documentRef,
      })).message);
    } catch (e) {
      setError(actionRefusalText(e, 'Talep gönderilemedi.'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate aria-label="Gideri aktar" className="mt-2 grid gap-3 rounded border bg-white p-3 sm:grid-cols-3">
      <div>
        <label htmlFor="transfer-target" className={labelClass}>Kime aktarılacak</label>
        <select id="transfer-target" className={field} value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="">Seçin</option>
          {clients.map((client) => <option key={client.id} value={`CLIENT:${client.id}`}>{client.name}</option>)}
          <option value="OFFICE">Büro (gideri büro karşılar)</option>
        </select>
        {clients.length === 0 && <p className="mt-1 text-xs text-amber-800">Dosyada bağlı müvekkil yok. Gider bir müvekkile aitse önce müvekkili dosyaya ekleyin.</p>}
      </div>
      <EvidenceSelect id="transfer-document" documents={data.documents ?? []} value={documentRef} onChange={setDocumentRef} />
      <div className="sm:col-span-3">
        <label htmlFor="transfer-reason" className={labelClass}>Aktarma gerekçesi</label>
        <input id="transfer-reason" maxLength={500} className={field} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <p className="text-xs text-gray-600 sm:col-span-3">
        Talep farklı bir ikinci kişinin onayına gider. Müvekkile aktarılan gider onaylanınca o müvekkile masraf talebi olarak yazılır, müvekkile ileti gönderilmez; büroya aktarılan gider hiçbir müvekkile borç yazmadan kapanır. Bir gider yalnız bir kez aktarılır.
      </p>
      {error && <p role="alert" className="text-red-600 sm:col-span-3">{error}</p>}
      <FormButtons busy={busy} onCancel={onCancel} />
    </form>
  );
}

function RecordForm({ caseId, data, onCancel, onDone }: { caseId: string; data: UnownedExpenses; onCancel: () => void; onDone: (message: string) => void }) {
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('TRY');
  const [expenseDate, setExpenseDate] = useState('');
  const [description, setDescription] = useState('');
  const [reason, setReason] = useState('');
  const [documentRef, setDocumentRef] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const money = resolveMoneyInput(amount);
    if (!money.ok) return setError(money.message);
    if (!expenseDate || !description.trim() || !reason.trim() || !documentRef) return setError('Tarih, açıklama, gerekçe ve dayanak evrak zorunludur.');
    setBusy(true);
    setError('');
    try {
      onDone((await api.requestUnownedExpense(caseId, { amount: money.amount, currency, expenseDate, description: description.trim(), reason: reason.trim(), documentRef })).message);
    } catch (e) {
      setError(actionRefusalText(e, 'Talep gönderilemedi.'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate aria-label="Sahibi bekleyen gider kaydet" className="mt-2 grid gap-3 rounded border bg-white p-3 sm:grid-cols-3">
      <div>
        <label htmlFor="unowned-amount" className={labelClass}>Gider tutarı</label>
        <div className="flex gap-2">
          <input id="unowned-amount" inputMode="decimal" className={field} value={amount} onChange={(e) => setAmount(e.target.value)} />
          <select aria-label="Gider para birimi" className="border rounded px-2 text-sm" value={currency} onChange={(e) => setCurrency(e.target.value)}>{CURRENCIES.map((code) => <option key={code}>{code}</option>)}</select>
        </div>
      </div>
      <div>
        <label htmlFor="unowned-date" className={labelClass}>Belgedeki tarih</label>
        <input id="unowned-date" type="date" className={field} value={expenseDate} onChange={(e) => setExpenseDate(e.target.value)} />
      </div>
      <EvidenceSelect id="unowned-document" documents={data.documents ?? []} value={documentRef} onChange={setDocumentRef}
        emptyText="Bu dosyada kayıtlı evrak yok. Önce makbuzu dosyanın evraklarına ekleyin; evrak olmadan talep gönderilemez." />
      <div>
        <label htmlFor="unowned-description" className={labelClass}>Giderin ne olduğu</label>
        <input id="unowned-description" maxLength={200} className={field} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="sm:col-span-2">
        <label htmlFor="unowned-reason" className={labelClass}>Neden sahibi bekliyor</label>
        <input id="unowned-reason" maxLength={500} className={field} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <p className="text-xs text-gray-600 sm:col-span-3">Talep farklı bir ikinci kişinin onayına gider. Kayıt sonradan değiştirilemez ve silinemez.</p>
      {error && <p role="alert" className="text-red-600 sm:col-span-3">{error}</p>}
      <FormButtons busy={busy} onCancel={onCancel} />
    </form>
  );
}
