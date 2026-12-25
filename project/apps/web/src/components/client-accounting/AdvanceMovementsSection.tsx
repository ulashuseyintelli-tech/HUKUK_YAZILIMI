'use client';

import { useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, Card, Spinner } from '@hukuk/ui';
import { isDefiniteRefusal } from '@/lib/action-error';
import { createIdempotencyKey } from '@/lib/idempotency-key';
import { formatMoneyString, type CaseBalanceInfo } from '@/lib/api/client-accounting';
import { caseBalanceOwnerApi, type AdvanceMovement, type AdvanceMovementKind, type AdvanceOwnership } from '@/lib/api/case-balance-owner';
import { AccountingTable } from './AccountingTable';
import { actionRefusalText, readRefusalText } from './read-refusal';

const KIND_LABELS: Record<AdvanceMovementKind, string> = { credit: 'Avans', debit: 'Borç', 'expense-actual': 'Gerçekleşen masraf' };
const field = 'w-full border rounded px-3 py-2 text-sm';
/** Türkçe / düz ondalık, en çok iki hane; binlik ayraç yorumlanmaz (yanlış tutar yazılmasın). */
const AMOUNT = /^\d{1,13}([.,]\d{1,2})?$/;

function movementLabel(row: AdvanceMovement) {
  if (row.entryKind === 'EXPENSE_ACTUAL') return KIND_LABELS['expense-actual'];
  return row.type === 'CREDIT' ? 'Avans' : row.type === 'DEBIT' ? 'Borç' : row.type === 'ADJUST' ? 'Düzeltme' : row.type;
}

/**
 * FINAL R04 K2-A — dosyanın masraf avansı hareketleri: elle yazım (çok müvekkilli dosyada müvekkil seçimi zorunlu), her hareketin
 * müvekkili ve sahibi belirsiz TEK hareketin belgeli ataması. Otomatik / toplu atama yoktur; tutar değiştirilemez.
 *
 * Para birimi avans HESABINDAN gelir, dosyadan değil: dövizli dosyada masraf avansı TL olabilir ve hesabın para birimi sonradan
 * değişmez. Hesap yoksa dövizli dosyada kullanıcı seçer; hesap okunamadıysa (`account` yok) hareket eklenemez.
 */
export function AdvanceMovementsSection({ caseId, caseCurrency, account, accountFailed = false }: {
  caseId: string; caseCurrency: string; account: CaseBalanceInfo | undefined; accountFailed?: boolean;
}) {
  const cache = useQueryClient();
  const [writing, setWriting] = useState(false);
  const [assigning, setAssigning] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  // Belirsizlik uyarısı ve anahtarlar burada durur: form Vazgeç'le ya da hesabın para birimi belirlenince sökülse de kaybolmaz.
  // Her belirsiz içerik ayrı tutulur: başka bir hareketin başarısı ötekinin sonucunu doğrulamaz.
  const [uncertain, setUncertain] = useState<string[]>([]);
  // Anahtar içeriğe bağlıdır: aynı içeriğin tekrarı aynı anahtarla gider (çift kayıt olmaz), başka içerik yeni anahtar alır.
  const keys = useRef(new Map<string, string>());
  const query = useQuery({ queryKey: ['case-advance-ownership', caseId], queryFn: () => caseBalanceOwnerApi.get(caseId), retry: false });
  const data = query.data;
  const fixedCurrency = account?.exists ? account.currency : caseCurrency === 'TRY' ? 'TRY' : null;
  const nameOf = (id: string | null) => data?.clients.find((c) => c.id === id)?.name ?? 'Bilinmeyen müvekkil';

  const keyFor = (body: string) => {
    const key = keys.current.get(body) ?? createIdempotencyKey('advance');
    keys.current.set(body, key);
    return key;
  };
  const refresh = () => {
    void cache.invalidateQueries({ queryKey: ['case-advance-ownership', caseId] });
    void cache.invalidateQueries({ queryKey: ['client-accounting-balance', caseId] });
  };
  const done = (text: string) => {
    setWriting(false);
    setAssigning(null);
    setNotice(text);
    refresh();
  };
  const settle = (body: string) => {
    keys.current.delete(body); // sonraki aynı içerikli kayıt bilinçli yeni harekettir
    setUncertain((list) => list.filter((item) => item !== body));
  };

  return (
    <Card className="p-4">
      <section aria-label="Masraf avansı hareketleri">
        <div className="flex items-center justify-between mb-3">
          <h2 className="font-medium text-gray-900">Masraf Avansı Hareketleri</h2>
          {data?.canWrite && <Button size="sm" disabled={!account} onClick={() => { setNotice(''); setWriting((open) => !open); }}>Hareket Ekle</Button>}
        </div>
        {notice && <p role="status" className="mb-2 text-sm text-emerald-700">{notice}</p>}
        {uncertain.length > 0 && (
          <div role="alert" className="mb-2 text-sm text-amber-800">
            Sonuç doğrulanamadı; hareket kaydedilmiş olabilir. Listeyi kontrol edin; aynı bilgilerle yeniden Kaydet güvenlidir, ikinci kayıt oluşturmaz.
            <button type="button" className="ml-2 underline" onClick={() => uncertain.forEach(settle)}>Listeyi kontrol ettim</button>
          </div>
        )}
        {query.isLoading && <Spinner className="w-5 h-5" />}
        {query.isError && <p role="alert" className="text-sm text-red-600">{readRefusalText(query.error, 'Avans hareketleri yüklenemedi.')}</p>}
        {data && !data.canWrite && <p role="note" className="mb-2 text-sm text-gray-600">Hareket eklemek ve müvekkilini belirlemek ortak ya da yönetici yetkisi ister.</p>}
        {data?.canWrite && !account && accountFailed && <p role="note" className="mb-2 text-sm text-gray-600">Avans hesabının para birimi okunamadığı için hareket eklenemiyor. Sayfayı yenileyin.</p>}
        {/* key: hesabın para birimi form açıkken belirlenirse yazılmış tutar başka para birimine taşınmaz, form baştan açılır. */}
        {data?.canWrite && writing && account && <MovementForm key={fixedCurrency ?? 'secim'} caseId={caseId} fixedCurrency={fixedCurrency} caseCurrency={caseCurrency} data={data} keyFor={keyFor}
          onCancel={() => setWriting(false)} onDone={(body) => { settle(body); done('Hareket kaydedildi.'); }}
          onUncertain={(body) => { setUncertain((list) => [...list.filter((item) => item !== body), body]); refresh(); }} />}
        {data && (data.rows.length === 0 ? <p className="text-sm text-gray-500 py-4 text-center">Avans hareketi yok.</p> : (
          <div className="overflow-auto border rounded-lg">
            <AccountingTable head={<><th>Tarih</th><th>Tür</th><th className="text-right">Tutar</th><th>Açıklama</th><th>Müvekkil</th><th /></>}>
              {data.rows.map((row) => (
                <MovementRow key={row.id} row={row} canWrite={data.canWrite} nameOf={nameOf} open={assigning === row.id} onOpen={() => { setNotice(''); setAssigning(row.id); }}>
                  <OwnerForm caseId={caseId} row={row} data={data} onCancel={() => setAssigning(null)}
                    onDone={() => done('Müvekkil kaydedildi. Bu hareketi kapsayan eski ekstreler kendiliğinden değişmez.')} />
                </MovementRow>
              ))}
            </AccountingTable>
          </div>
        ))}
      </section>
    </Card>
  );
}

function MovementRow({ row, canWrite, nameOf, open, onOpen, children }: {
  row: AdvanceMovement; canWrite: boolean; nameOf: (id: string | null) => string; open: boolean; onOpen: () => void; children: React.ReactNode;
}) {
  const documented = row.history.filter((record) => record.basis === 'DOCUMENTED');
  return (
    <>
      <tr>
        <td className="whitespace-nowrap">{new Date(row.createdAt).toLocaleDateString('tr-TR')}</td>
        <td>{movementLabel(row)}</td>
        <td className="text-right">{formatMoneyString(row.amount, row.currency)}</td>
        <td className="text-gray-600">{row.description ?? '—'}</td>
        <td>
          {row.state === 'UNDETERMINED' ? <Badge variant="secondary">Müvekkili belirsiz</Badge>
            : row.state === 'SOURCE_UNVERIFIED' ? <Badge variant="secondary">Kaynağı doğrulanamadı</Badge>
              : nameOf(row.clientId)}
          {documented.map((record) => (
            <div key={record.id} className="text-xs text-gray-500">
              {nameOf(record.clientId)} · {new Date(record.createdAt).toLocaleString('tr-TR')} · Belge: {record.documentRef} · {record.reason}
            </div>
          ))}
        </td>
        <td className="text-right">
          {canWrite && row.assignable && !open && (
            <button type="button" className="px-2 py-1 border rounded text-xs" onClick={onOpen}>{row.state === 'RECORDED' ? 'Müvekkili düzelt' : 'Müvekkili belirle'}</button>
          )}
        </td>
      </tr>
      {open && <tr><td colSpan={6} className="bg-gray-50">{children}</td></tr>}
    </>
  );
}

function ClientSelect({ id, data, value, onChange }: { id: string; data: AdvanceOwnership; value: string; onChange: (value: string) => void }) {
  return (
    <div>
      <label htmlFor={id} className="block text-xs font-medium text-gray-600 mb-1">Hareketin müvekkili</label>
      <select id={id} className={field} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Müvekkil seçin</option>
        {data.clients.filter((c) => c.linked).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
    </div>
  );
}

function MovementForm({ caseId, fixedCurrency, caseCurrency, data, keyFor, onCancel, onDone, onUncertain }: {
  caseId: string; fixedCurrency: string | null; caseCurrency: string; data: AdvanceOwnership;
  keyFor: (body: string) => string; onCancel: () => void; onDone: (body: string) => void; onUncertain: (body: string) => void;
}) {
  const [kind, setKind] = useState<AdvanceMovementKind>('credit');
  const [chosenCurrency, setChosenCurrency] = useState('');
  const currency = fixedCurrency ?? chosenCurrency;
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [clientId, setClientId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!AMOUNT.test(amount.trim()) || Number(amount.trim().replace(',', '.')) <= 0) return setError('Geçerli bir tutar girin (örnek: 1250,50).');
    if (data.selectionRequired && !clientId) return setError('Bu dosyada birden çok müvekkil var; hareketin müvekkilini seçin.');
    if (!currency) return setError('Avans hesabının para birimini seçin.');
    const input = { amount: Number(amount.trim().replace(',', '.')), currency, ...(description.trim() ? { description: description.trim() } : {}), ...(clientId ? { clientId } : {}) };
    setBusy(true);
    setError('');
    const body = JSON.stringify([kind, input]);
    let sent = false;
    try {
      const key = keyFor(body);
      sent = true;
      await caseBalanceOwnerApi.write(caseId, kind, input, key);
      onDone(body);
    } catch (e) {
      // İstek gönderildi ama sunucu kesin ret vermedi: kayıt yazılmış olabilir, "yapılmadı" denmez.
      if (sent && !isDefiniteRefusal(e)) onUncertain(body);
      else setError(actionRefusalText(e, 'Hareket kaydedilemedi.'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} aria-label="Avans hareketi ekle" className="mb-3 grid gap-3 rounded border bg-gray-50 p-3 sm:grid-cols-2">
      <div>
        <label htmlFor="advance-kind" className="block text-xs font-medium text-gray-600 mb-1">Hareket türü</label>
        <select id="advance-kind" className={field} value={kind} onChange={(e) => setKind(e.target.value as AdvanceMovementKind)}>
          {(Object.keys(KIND_LABELS) as AdvanceMovementKind[]).filter((k) => k !== 'expense-actual' || data.canPostActualExpense).map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
        </select>
      </div>
      <div>
        <label htmlFor="advance-amount" className="block text-xs font-medium text-gray-600 mb-1">{currency ? `Tutar (${currency})` : 'Tutar'}</label>
        <input id="advance-amount" inputMode="decimal" className={field} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0,00" />
      </div>
      {!fixedCurrency && (
        <div>
          <label htmlFor="advance-currency" className="block text-xs font-medium text-gray-600 mb-1">Para birimi</label>
          <select id="advance-currency" className={field} value={chosenCurrency} onChange={(e) => setChosenCurrency(e.target.value)}>
            <option value="">Para birimi seçin</option>
            <option value="TRY">TRY</option>
            <option value={caseCurrency}>{caseCurrency}</option>
          </select>
          <p className="mt-1 text-xs text-amber-800">Avans hesabı bu para biriminde açılır ve sonradan değiştirilemez. TL masraf ödemeleri yalnız TL hesaba işlenebilir.</p>
        </div>
      )}
      {data.selectionRequired && <ClientSelect id="advance-client" data={data} value={clientId} onChange={setClientId} />}
      <div>
        <label htmlFor="advance-description" className="block text-xs font-medium text-gray-600 mb-1">Açıklama</label>
        <input id="advance-description" className={field} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      {kind === 'expense-actual' && !data.selectionRequired && (
        <p className="text-xs text-amber-800 sm:col-span-2">Bu kayıt müvekkile “gerçekleşen masraf” bildirim e-postası gönderebilir.</p>
      )}
      {error && <p role="alert" className="text-sm text-red-600 sm:col-span-2">{error}</p>}
      <div className="flex justify-end gap-2 sm:col-span-2">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Vazgeç</Button>
        <Button type="submit" disabled={busy}>{busy ? <Spinner className="w-4 h-4" /> : 'Kaydet'}</Button>
      </div>
    </form>
  );
}

function OwnerForm({ caseId, row, data, onCancel, onDone }: {
  caseId: string; row: AdvanceMovement; data: AdvanceOwnership; onCancel: () => void; onDone: () => void;
}) {
  const [clientId, setClientId] = useState('');
  const [reason, setReason] = useState('');
  const [documentRef, setDocumentRef] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const current = row.history[0];

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!clientId || !reason.trim() || !documentRef.trim()) return setError('Müvekkil, gerekçe ve belge başvurusu zorunludur.');
    setBusy(true);
    setError('');
    try {
      await caseBalanceOwnerApi.assign(caseId, row.id, { clientId, reason: reason.trim(), documentRef: documentRef.trim(), ...(current ? { supersedesId: current.id } : {}) });
      onDone();
    } catch (e) {
      setError(actionRefusalText(e, 'Müvekkil kaydedilemedi.'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} aria-label="Hareketin müvekkilini belirle" className="grid gap-3 p-2 sm:grid-cols-3">
      <ClientSelect id={`owner-client-${row.id}`} data={data} value={clientId} onChange={setClientId} />
      <div>
        <label htmlFor={`owner-reason-${row.id}`} className="block text-xs font-medium text-gray-600 mb-1">Gerekçe</label>
        <input id={`owner-reason-${row.id}`} maxLength={500} className={field} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <div>
        <label htmlFor={`owner-document-${row.id}`} className="block text-xs font-medium text-gray-600 mb-1">Belge başvurusu</label>
        <input id={`owner-document-${row.id}`} maxLength={200} className={field} value={documentRef} onChange={(e) => setDocumentRef(e.target.value)} placeholder="Evrak / dekont no" />
      </div>
      <p className="text-xs text-gray-600 sm:col-span-3">Kayıt sonradan değiştirilemez; düzeltme yeni kayıtla yapılır ve önceki kayıt görünür kalır. Tutar değişmez.</p>
      {error && <p role="alert" className="text-sm text-red-600 sm:col-span-3">{error}</p>}
      <div className="flex justify-end gap-2 sm:col-span-3">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Vazgeç</Button>
        <Button type="submit" disabled={busy}>{busy ? <Spinner className="w-4 h-4" /> : 'Müvekkili kaydet'}</Button>
      </div>
    </form>
  );
}
