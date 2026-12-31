'use client';

import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { formatMoneyString } from '@/lib/api/client-accounting';
import { caseBalanceOwnerApi, type AdvanceOwnership } from '@/lib/api/case-balance-owner';
import { resolveMoneyInput } from '@/lib/money-input';
import { AdvanceEffect, ClientSelect, EvidenceSelect, field, FormButtons, labelClass } from './advance-form-parts';
import { actionRefusalText } from './read-refusal';

/**
 * Hareketlerle açıklanamayan avans bakiyesi farkı (owner kararı 27.12.2026, soru 64-A). Eksik fark belgeyle ve ikinci kişinin onayıyla
 * bir müvekkile yazılır; eski hareket ve bakiye değişmez. Müvekkile yazılamayan eksiği büro üstlenebilir (S33-A, 31.12.2026). Fazla fark hiçbir müvekkile yazılmaz, yalnız haber verilir.
 */
export function BalanceDifferenceNotice({ caseId, currency, data, disabled, onDone }: { caseId: string; currency: string; data: AdvanceOwnership; disabled: boolean; onDone: (message: string) => void }) {
  const [open, setOpen] = useState<'client' | 'office' | null>(null);
  const losses = data.officeLosses ?? [];
  const records = (losses.length > 0 || !!data.officeLossPending) && (
    <div role="group" aria-label="Büro zararı kayıtları" className="mb-2 rounded border bg-gray-50 p-2 text-sm text-gray-800">
      {!!data.officeLossPending && <p>Onay bekleyen büro zararı talebi: {data.officeLossPending}</p>}
      {losses.map((loss) => (
        <p key={loss.id}>Büro zararı · {new Date(loss.createdAt).toLocaleDateString('tr-TR')} · <strong>{formatMoneyString(loss.amount, loss.currency)}</strong> · {loss.reason} · Belge: {loss.documentRef ?? 'görüntülenemiyor'}</p>
      ))}
    </div>
  );
  if (!data.balanceDifference) return records || null;
  const difference = Number(data.balanceDifference);
  const shown = formatMoneyString(data.balanceDifference.replace('-', ''), currency);
  return (<>
    {records}
    <div className="mb-2 rounded border border-amber-200 bg-amber-50 p-2 text-sm text-amber-900">
      <p role="note">
        {difference < 0
          ? `Dosyanın avans bakiyesi kayıtlı hareketlerin toplamından ${shown} düşük; farkın nedeni kayıtlı değil. Neden belgelenip onaylanana kadar bu eksik her müvekkilin kullanılabilir avansını sınırlayabilir.`
          : `Dosyanın avans bakiyesi kayıtlı hareketlerin toplamından ${shown} yüksek; kaynağı bilinmeyen tutar hiçbir müvekkilin avansına yazılmaz. Programda bu fazlayı gideren bir işlem yok ve fark durdukça dosya kapatılamaz. Fazlanın hangi avans girişinden kaldığını belgesiyle belirleyip büronun mali yetkilisine bildirin.`}
      </p>
      {difference < 0 && !open && <button type="button" className="mt-1 underline disabled:opacity-50" disabled={disabled} onClick={() => setOpen('client')}>Farkı belgeyle düzelt</button>}
      {difference < 0 && !open && <button type="button" className="ml-4 mt-1 underline disabled:opacity-50" disabled={disabled} onClick={() => setOpen('office')}>Büro zararı olarak yaz</button>}
      {open === 'client' && <DifferenceForm caseId={caseId} data={data} max={data.balanceDifference.replace('-', '')} currency={currency} onCancel={() => setOpen(null)} onDone={(message) => { setOpen(null); onDone(message); }} />}
      {open === 'office' && <OfficeLossForm caseId={caseId} data={data} max={data.balanceDifference.replace('-', '')} currency={currency} onCancel={() => setOpen(null)} onDone={(message) => { setOpen(null); onDone(message); }} />}
    </div>
  </>);
}

interface FormProps { caseId: string; data: AdvanceOwnership; max: string; currency: string; onCancel: () => void; onDone: (message: string) => void }

/** S33 (A): müvekkile yazılamayan eksiği büro üstlenir; belge ve ikinci kişinin onayı ister. */
function OfficeLossForm({ caseId, data, max, currency, onCancel, onDone }: FormProps) {
  const [amount, setAmount] = useState(max.replace('.', ','));
  const [reason, setReason] = useState('');
  const [documentRef, setDocumentRef] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const money = resolveMoneyInput(amount);
    if (!money.ok) return setError(money.message);
    if (!reason.trim() || !documentRef) return setError('Gerekçe ve dayanak evrak zorunludur.');
    setBusy(true);
    setError('');
    try {
      onDone((await caseBalanceOwnerApi.requestOfficeLoss(caseId, { amount: money.amount, reason: reason.trim(), documentRef })).message);
    } catch (e) {
      setError(actionRefusalText(e, 'Talep gönderilemedi.'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate aria-label="Büro zararı yaz" className="mt-2 grid gap-3 rounded border bg-white p-3 text-gray-900 sm:grid-cols-3">
      <div>
        <label htmlFor="office-loss-amount" className={labelClass}>{`Büronun üstlendiği tutar (${currency})`}</label>
        <input id="office-loss-amount" inputMode="decimal" className={field} value={amount} onChange={(e) => setAmount(e.target.value)} />
      </div>
      <EvidenceSelect id="office-loss-document" documents={data.documents ?? []} value={documentRef} onChange={setDocumentRef} />
      <div className="sm:col-span-3">
        <label htmlFor="office-loss-reason" className={labelClass}>Eksiği neden büro üstleniyor</label>
        <input id="office-loss-reason" maxLength={500} className={field} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <p className="text-xs text-gray-600 sm:col-span-3">
        Talep farklı bir ikinci kişinin onayına gider. Onaylanınca tutar dosyanın avans bakiyesine eklenir; hiçbir müvekkile hareket ya da ekstre satırı yazılmaz. Kayıt değiştirilemez ve silinemez.
        Muhasebe fişi kendiliğinden yazılmaz.
      </p>
      {error && <p role="alert" className="text-sm text-red-600 sm:col-span-3">{error}</p>}
      <FormButtons busy={busy} onCancel={onCancel} />
    </form>
  );
}

function DifferenceForm({ caseId, data, max, currency, onCancel, onDone }: FormProps) {
  const [clientId, setClientId] = useState('');
  const [amount, setAmount] = useState(max.replace('.', ','));
  const [reason, setReason] = useState('');
  const [documentRef, setDocumentRef] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const documents = (data.documents ?? []).filter((d) => !d.clientId || d.clientId === clientId);
  const chosen = documents.some((d) => d.id === documentRef) ? documentRef : '';
  const money = resolveMoneyInput(amount);
  const value = money.ok ? money.amount : '';
  const preview = useQuery({
    queryKey: ['case-advance-difference-preview', caseId, clientId, value], queryFn: () => caseBalanceOwnerApi.previewDifference(caseId, clientId, value),
    enabled: !!clientId && !!value, retry: false, staleTime: 0, gcTime: 0,
  });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!money.ok) return setError(money.message);
    if (!clientId || !reason.trim() || !chosen) return setError('Müvekkil, gerekçe ve dayanak evrak zorunludur.');
    if (!preview.data) return setError('Avans etkisi görülmeden talep gönderilemez.');
    setBusy(true);
    setError('');
    try {
      onDone((await caseBalanceOwnerApi.requestDifference(caseId, { clientId, amount: value, reason: reason.trim(), documentRef: chosen })).message);
    } catch (e) {
      setError(actionRefusalText(e, 'Talep gönderilemedi.'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} aria-label="Bakiye farkını düzelt" className="mt-2 grid gap-3 rounded border bg-white p-3 text-gray-900 sm:grid-cols-3">
      <ClientSelect id="difference-client" label="Farkın müvekkili" data={data} value={clientId} onChange={setClientId} withDetached />
      <div>
        <label htmlFor="difference-amount" className={labelClass}>{`Düzeltilecek tutar (${currency})`}</label>
        <input id="difference-amount" inputMode="decimal" className={field} value={amount} onChange={(e) => setAmount(e.target.value)} />
      </div>
      <EvidenceSelect id="difference-document" documents={documents} value={chosen} onChange={setDocumentRef} />
      <div className="sm:col-span-3">
        <label htmlFor="difference-reason" className={labelClass}>Farkın nedeni</label>
        <input id="difference-reason" maxLength={500} className={field} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      {clientId && value && <AdvanceEffect preview={preview} />}
      {data.clients.some((c) => c.id === clientId && c.detached) && (
        <p role="note" className="text-xs text-amber-800 sm:col-span-3">Bu müvekkil dosyadan ayrılmış. Gerekçeye, farkın onun dosyada olduğu döneme ait olduğunu gösteren tarihi yazın (örnek: 15.03.2026).</p>
      )}
      <p className="text-xs text-gray-600 sm:col-span-3">
        Talep farklı bir ikinci kişinin onayına gider. Onaylanınca bu müvekkile eksi tutarlı yeni bir düzeltme satırı yazılır ve sonraki ekstrelerinde görünür; eski hareketler ve dosyanın bakiyesi değişmez.
        Fark birden çok müvekkile aitse her biri için ayrı talep açın.
      </p>
      {error && <p role="alert" className="text-sm text-red-600 sm:col-span-3">{error}</p>}
      <FormButtons busy={busy} blocked={preview.isFetching} onCancel={onCancel} />
    </form>
  );
}
