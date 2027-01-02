'use client';

import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { formatMoneyString } from '@/lib/api/client-accounting';
import { caseBalanceOwnerApi, type AdvanceMovement, type AdvanceOwnership } from '@/lib/api/case-balance-owner';
import { resolveMoneyInput } from '@/lib/money-input';
import { AdvanceEffect, EvidenceSelect, field, FormButtons, labelClass, NamedDocumentChoice, namedDocumentRefusal, type NamedDocument } from './advance-form-parts';
import { actionRefusalText } from './read-refusal';

/** Boş alan sıfırdır. Geçersiz ya da belirsiz yazımda null. */
const amountText = (raw: string): string | null => {
  const money = resolveMoneyInput(raw.trim() || '0', { allowZero: true });
  return money.ok ? money.amount : null;
};
/** Kuruş; ondalık sayı toplamı yuvarlama hatası vermesin. */
const kurus = (amount: string) => Math.round(Number(amount) * 100);

/**
 * Tahsilat dağıtımındaki avans mahsubunu "borç kapattı" / "serbest avans" diye ayırma talebi (owner kararı 27.12.2026, soru 12-A).
 * Onaylanınca serbest kısım kullanılabilir avansa bir kez eklenir; ekstre değişmez.
 */
export function OffsetSplitForm({ caseId, row, data, onCancel, onDone }: { caseId: string; row: AdvanceMovement; data: AdvanceOwnership; onCancel: () => void; onDone: (message: string) => void }) {
  const [closed, setClosed] = useState('');
  const [free, setFree] = useState('');
  const [reason, setReason] = useState('');
  const [documentRef, setDocumentRef] = useState('');
  const [named, setNamed] = useState<NamedDocument>({ supportingDocumentRef: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const documents = (data.documents ?? []).filter((d) => !d.clientId || d.clientId === row.clientId);
  const client = data.clients.find((c) => c.id === row.clientId);
  const closedAmount = amountText(closed);
  const freeAmount = amountText(free);
  const complete = closedAmount !== null && freeAmount !== null && kurus(closedAmount) + kurus(freeAmount) === kurus(row.amount);
  const preview = useQuery({
    queryKey: ['case-advance-split-preview', caseId, row.id, freeAmount], queryFn: () => caseBalanceOwnerApi.previewOffsetSplit(caseId, row.id, freeAmount!),
    enabled: complete, retry: false, staleTime: 0, gcTime: 0,
  });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!complete) return setError(`İki tutarın toplamı mahsup tutarına (${formatMoneyString(row.amount, row.currency)}) eşit olmalıdır.`);
    if (!reason.trim() || !documentRef) return setError('Gerekçe ve dayanak evrak zorunludur.');
    const refusal = namedDocumentRefusal(named, documentRef);
    if (refusal) return setError(refusal);
    if (!preview.data) return setError('Avans etkisi görülmeden talep gönderilemez.');
    setBusy(true);
    setError('');
    try {
      onDone((await caseBalanceOwnerApi.requestOffsetSplit(caseId, row.id, {
        closedAmount: closedAmount!, freeAmount: freeAmount!, reason: reason.trim(), documentRef, clientNamedInDocument: named.clientNamedInDocument!,
        ...(named.clientNamedInDocument ? {} : { supportingDocumentRef: named.supportingDocumentRef }),
      })).message);
    } catch (e) {
      setError(actionRefusalText(e, 'Talep gönderilemedi.'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} aria-label="Mahsubu ayır" className="grid gap-3 p-2 sm:grid-cols-3">
      <p className="text-sm text-gray-900 sm:col-span-3">Mahsup: {formatMoneyString(row.amount, row.currency)}{client ? ` · ${client.name}` : ''}</p>
      <div>
        <label htmlFor={`split-closed-${row.id}`} className={labelClass}>{`Borç kapattı (${row.currency})`}</label>
        <input id={`split-closed-${row.id}`} inputMode="decimal" className={field} value={closed} onChange={(e) => setClosed(e.target.value)} />
      </div>
      <div>
        <label htmlFor={`split-free-${row.id}`} className={labelClass}>{`Serbest avans (${row.currency})`}</label>
        <input id={`split-free-${row.id}`} inputMode="decimal" className={field} value={free} onChange={(e) => setFree(e.target.value)} />
      </div>
      <div>
        <label htmlFor={`split-reason-${row.id}`} className={labelClass}>Gerekçe</label>
        <input id={`split-reason-${row.id}`} maxLength={500} className={field} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <EvidenceSelect id={`split-document-${row.id}`} documents={documents} value={documentRef} onChange={setDocumentRef} />
      <NamedDocumentChoice id={`split-${row.id}`} documents={documents.filter((d) => d.id !== documentRef)} value={named} onChange={setNamed} />
      {complete && <AdvanceEffect preview={preview} />}
      {client?.detached && <p role="note" className="text-xs text-amber-800 sm:col-span-3">Bu müvekkil dosyadan ayrılmış. Gerekçeye ayrıldığı tarihi yazın (örnek: 15.03.2026).</p>}
      <p className="text-xs text-gray-600 sm:col-span-3">
        Talep farklı bir ikinci kişinin onayına gider. Onaylanınca yalnız serbest avans kısmı müvekkilin kullanılabilir avansına bir kez eklenir; borç kapatan kısım eklenmez. Ekstre değişmez.
        Mahsup bir kez ayrılır, kayıt sonradan değiştirilemez.
      </p>
      {error && <p role="alert" className="text-sm text-red-600 sm:col-span-3">{error}</p>}
      <FormButtons busy={busy} blocked={preview.isFetching} onCancel={onCancel} />
    </form>
  );
}
