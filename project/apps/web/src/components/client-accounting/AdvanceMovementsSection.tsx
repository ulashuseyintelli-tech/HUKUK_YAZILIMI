'use client';

import { useState, useSyncExternalStore, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, Card, Spinner } from '@hukuk/ui';
import {
  acknowledgeAdvanceAttempts, advanceAttemptInFlight, advanceAttemptPersisted, advanceAttemptScope, advanceAttemptSnapshot, advanceRefusal,
  beginAdvanceAttempt, clearAdvanceRefusal, finishAdvanceAttempt, readAdvanceAttempts, subscribeAdvanceAttempts,
} from '@/lib/advance-movement-attempt';
import { useAuth } from '@/lib/auth-context';
import { classifyExpensePaymentFailure } from '@/lib/expense-payment-attempt';
import { createIdempotencyKey } from '@/lib/idempotency-key';
import { resolveMoneyInput } from '@/lib/money-input';
import { formatMoneyString, type CaseBalanceInfo } from '@/lib/api/client-accounting';
import { caseBalanceOwnerApi, type AdvanceMovement, type AdvanceMovementKind, type AdvanceOwnership, type ExpenseActualNotification } from '@/lib/api/case-balance-owner';
import { AccountingTable } from './AccountingTable';
import { AdvanceEffect, ClientSelect, EvidenceSelect, field, FormButtons, NamedDocumentChoice, namedDocumentRefusal, type NamedDocument } from './advance-form-parts';
import { BalanceDifferenceNotice } from './BalanceDifferenceNotice';
import { OffsetSplitForm } from './OffsetSplitForm';
import { actionRefusalText, readRefusalText } from './read-refusal';

const KIND_LABELS: Record<AdvanceMovementKind, string> = { credit: 'Avans', debit: 'Borç', 'expense-actual': 'Gerçekleşen masraf' };
/** Uyarıdaki gönderim ile listedeki satır eşleştirilebilsin diye ikisi de aynı biçimde (tarih + saat) yazılır. */
const dateTime = (value: string | number) => new Date(value).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Masrafın müvekkile bildirimi: gönderilmediyse neden (S12). */
function notificationText(notification: ExpenseActualNotification | undefined) {
  if (notification?.outcome === 'PREPARED_NOT_SENT') return ' Müvekkile bildirim hazırlandı; dosyada birden çok müvekkil olduğu için gönderilmedi. Sorumlu avukat, o müvekkilin muhasebe sayfasındaki Bekleyen Müvekkil İletileri bölümünden önizleyip gönderebilir.';
  if (notification?.outcome !== 'NOT_PREPARED') return '';
  return notification.reason === 'CLIENT_INACTIVE' ? ' Müvekkil pasif olduğu için bildirim hazırlanmadı.' : ' Müvekkilin e-posta adresi olmadığı için bildirim hazırlanmadı.';
}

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
 *
 * `clientId`: müvekkilin sayfasında ortak dosyanın listesi o müvekkile daralır; öteki müvekkilin adı, hareketi ve tutarı gelmez (K-8).
 * Sahip belirleyebilen kişi bütün hareketleri kendisi açar.
 */
export function AdvanceMovementsSection({ caseId, clientId, caseCurrency, account, accountFailed = false }: {
  caseId: string; clientId?: string; caseCurrency: string; account: CaseBalanceInfo | undefined; accountFailed?: boolean;
}) {
  const cache = useQueryClient();
  const [writing, setWriting] = useState(false);
  const [assigning, setAssigning] = useState<string | null>(null);
  const [splitting, setSplitting] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  // Gönderim denemeleri sekme kaydındadır: form sökülse, başka dosyaya geçilse ya da sayfa yenilense de anahtar ve uyarı kaybolmaz.
  const { user, tenant } = useAuth();
  const scope = advanceAttemptScope(tenant?.id ?? user?.tenantId, user?.id, caseId);
  useSyncExternalStore(subscribeAdvanceAttempts, () => advanceAttemptSnapshot(scope), () => '');
  const inFlight = advanceAttemptInFlight(scope);
  const attempts = readAdvanceAttempts(scope);
  // Yanıtı ilk kez beklenen gönderim henüz belirsiz değildir; sayfa yenilendiyse yanıtı artık gelmeyecektir.
  const uncertain = attempts.filter((row) => row.state === 'UNCERTAIN' || (row.state === 'SENT' && row.key !== inFlight));
  const [showAll, setShowAll] = useState(false);
  const only = showAll ? undefined : clientId;
  const query = useQuery({ queryKey: ['case-advance-ownership', caseId, only ?? null], queryFn: () => caseBalanceOwnerApi.get(caseId, only), retry: false });
  const data = query.data;
  const fixedCurrency = account?.exists ? account.currency : caseCurrency === 'TRY' ? 'TRY' : null;
  const nameOf = (id: string | null) => data?.clients.find((c) => c.id === id)?.name ?? 'Bilinmeyen müvekkil';

  const refresh = () => {
    void cache.invalidateQueries({ queryKey: ['case-advance-ownership', caseId] });
    void cache.invalidateQueries({ queryKey: ['client-accounting-balance', caseId] });
    void cache.invalidateQueries({ queryKey: ['held-client-messages', caseId] });
  };
  const refusal = advanceRefusal(scope);
  const done = (text: string) => { setNotice(text); refresh(); };
  return (
    <Card className="p-4">
      <section aria-label="Masraf avansı hareketleri">
        <div className="flex items-center justify-between mb-3">
          <h2 className="font-medium text-gray-900">Masraf Avansı Hareketleri</h2>
          {data?.canWrite && <Button size="sm" disabled={!account || !scope || !!inFlight} onClick={() => { setNotice(''); clearAdvanceRefusal(scope); setWriting((open) => !open); }}>Hareket Ekle</Button>}
        </div>
        {notice && <p role="status" className="mb-2 text-sm text-emerald-700">{notice}</p>}
        {refusal && <p role="alert" className="mb-2 text-sm text-red-600">{refusal}</p>}
        {(inFlight || uncertain.length > 0) && !advanceAttemptPersisted(scope) && <p role="alert" className="mb-2 text-sm text-amber-800">Gönderim bilgisi tarayıcıda saklanamadı; sonucu görmeden sayfayı yenilemeyin.</p>}
        {uncertain.length > 0 && (
          <div role="alert" className="mb-2 text-sm text-amber-800">
            <p>
              Sonuç doğrulanamadı; hareket kaydedilmiş olabilir (gönderim: {uncertain.map((row) => dateTime(row.sentAt) + (dateTime(row.at) === dateTime(row.sentAt) ? '' : `, son deneme ${dateTime(row.at)}`)).join('; ')}).
              Aynı bilgilerle yeniden Kaydet güvenlidir, ikinci kayıt oluşturmaz.
            </p>
            <p>
              Hareket listede yoksa işlem hâlâ sürüyor olabilir. Bilgileri değiştirerek Kaydet derseniz ayrı bir hareket yazılır.
              “Listeyi kontrol ettim” yalnız bu uyarıyı kapatır. Bu uyarı yalnız bu sekmede görünür.
            </p>
            {query.isError && <p>Liste okunamadı; kontrol için listeyi yenileyin.</p>}
            {data?.narrowed && <p>Listede yalnız bu müvekkilin hareketleri var. Hareketi başka müvekkile yazdıysanız önce dosyanın bütün hareketlerini gösterin.</p>}
            <button type="button" className="mr-3 underline disabled:opacity-50" disabled={!!inFlight || query.isFetching} onClick={refresh}>Listeyi yenile</button>
            <button type="button" className="underline disabled:opacity-50" disabled={!!inFlight || !query.isSuccess || query.isFetching}
              onClick={() => { acknowledgeAdvanceAttempts(scope!); clearAdvanceRefusal(scope); setWriting(false); }}>Listeyi kontrol ettim</button>
          </div>
        )}
        {clientId && data?.canWrite && (data.narrowed || (showAll && data.selectionRequired)) && (
          <button type="button" className="mb-2 text-sm text-blue-600 underline disabled:opacity-50" disabled={writing || !!assigning || !!splitting || !!inFlight} onClick={() => { setNotice(''); setShowAll((all) => !all); }}>
            {data.narrowed ? 'Dosyanın bütün hareketlerini göster' : 'Yalnız bu müvekkilin hareketlerini göster'}
          </button>
        )}
        {query.isLoading && <Spinner className="w-5 h-5" />}
        {query.isError && <p role="alert" className="text-sm text-red-600">{readRefusalText(query.error, 'Avans hareketleri yüklenemedi.')}</p>}
        {data && !data.canWrite && <p role="note" className="mb-2 text-sm text-gray-600">Hareket eklemek ve müvekkilini belirlemek ortak ya da yönetici yetkisi ister.</p>}
        {data?.canWrite && !account && accountFailed && <p role="note" className="mb-2 text-sm text-gray-600">Avans hesabının para birimi okunamadığı için hareket eklenemiyor. Sayfayı yenileyin.</p>}
        {/* key: hesabın para birimi form açıkken belirlenirse yazılmış tutar başka para birimine taşınmaz, form baştan açılır. */}
        {data?.canWrite && writing && account && scope && <MovementForm key={fixedCurrency ?? 'secim'} caseId={caseId} fixedCurrency={fixedCurrency} caseCurrency={caseCurrency} data={data} scope={scope} busy={!!inFlight}
          onCancel={() => { clearAdvanceRefusal(scope); setWriting(false); }} onUncertain={refresh}
          onDone={(resend, notification) => { setWriting(false); done(resend ? 'Hareket kaydedildi. Bu, sonucu belirsiz kalan gönderiminizin tekrarıdır; ikinci hareket oluşmadı. Aynı bilgilerle ayrı bir hareket gerekiyorsa yeniden ekleyin.' : `Hareket kaydedildi.${notificationText(notification)}`); }} />}
        {data && <BalanceDifferenceNotice key={`${caseId}:${data.balanceDifference ?? ''}`} caseId={caseId} currency={account?.exists ? account.currency : caseCurrency} data={data} disabled={!!inFlight}
          onDone={(message) => done(`${message} Onaylanana kadar hiçbir kayıt değişmez.`)} />}
        {data?.unownedShortfall && (
          <p role="note" className="mb-2 rounded border border-amber-200 bg-amber-50 p-2 text-sm text-amber-900">
            Sahibi belirsiz, incelemede: {formatMoneyString(data.unownedShortfall, account?.exists ? account.currency : caseCurrency)}. Bu tutar, sahibi belirlenene kadar her müvekkilin kullanılabilir avansından ayrılır; borç kaydı değildir.
          </p>
        )}
        {data?.clients.filter((client) => client.offsetInReview).map((client) => (
          <p key={client.id} role="note" className="mb-2 rounded border border-amber-200 bg-amber-50 p-2 text-sm text-amber-900">
            {client.name} için avans mahsubu incelemede: {formatMoneyString(client.offsetInReview!, account?.exists ? account.currency : caseCurrency)}. Serbest avans olduğu belgelenmedikçe kullanılabilir avansa eklenmez.
          </p>
        ))}
        {data && (data.rows.length === 0 ? <p className="text-sm text-gray-500 py-4 text-center">Avans hareketi yok.</p> : (
          <div className="overflow-auto border rounded-lg [container-type:inline-size]">
            <AccountingTable head={<><th>Tarih</th><th>Tür</th><th className="text-right">Tutar</th><th>Açıklama</th><th>Müvekkil</th><th /></>}>
              {data.rows.map((row) => (
                <MovementRow key={row.id} row={row} canWrite={data.canWrite} nameOf={nameOf} open={assigning === row.id || splitting === row.id}
                  onOpen={() => { setNotice(''); setSplitting(null); setAssigning(row.id); }} onSplit={() => { setNotice(''); setAssigning(null); setSplitting(row.id); }}>
                  {splitting === row.id ? <OffsetSplitForm caseId={caseId} row={row} data={data} onCancel={() => setSplitting(null)}
                    onDone={(message) => { setSplitting(null); done(`${message} Onaylanana kadar kullanılabilir avans değişmez.`); }} /> : <OwnerForm caseId={caseId} row={row} data={data} onCancel={() => setAssigning(null)}
                    onDone={(message) => { setAssigning(null); done(`${message} Onaylanana kadar müvekkil kaydı değişmez; onaydan sonra da bu hareketi kapsayan eski ekstreler kendiliğinden yenilenmez.`); }} />}
                </MovementRow>
              ))}
            </AccountingTable>
          </div>
        ))}
      </section>
    </Card>
  );
}

function MovementRow({ row, canWrite, nameOf, open, onOpen, onSplit, children }: {
  row: AdvanceMovement; canWrite: boolean; nameOf: (id: string | null) => string; open: boolean; onOpen: () => void; onSplit: () => void; children: React.ReactNode;
}) {
  const documented = row.history.filter((record) => record.basis === 'DOCUMENTED');
  return (
    <>
      <tr>
        <td className="whitespace-nowrap">{dateTime(row.createdAt)}</td>
        <td>{row.offsetInReview ? 'Avans mahsubu (incelemede)' : row.offsetSplit ? 'Avans mahsubu (ayrıldı)' : movementLabel(row)}</td>
        <td className="text-right">{formatMoneyString(row.amount, row.currency)}</td>
        <td className="text-gray-600">{row.description ?? '—'}</td>
        <td>
          {row.state === 'UNDETERMINED' ? <Badge variant="secondary">Müvekkili belirsiz</Badge>
            : row.state === 'SOURCE_UNVERIFIED' ? <Badge variant="secondary">Kaynağı doğrulanamadı</Badge>
              : nameOf(row.clientId)}
          {row.unattributedOffset && <div className="text-xs text-amber-800">Alacaklısı yazılmamış eski mahsup; ayrı incelenir.</div>}
          {row.assignRefusal && <div className="text-xs text-amber-800">{row.assignRefusal}</div>}
          {row.offsetSplit && (
            <div className="text-xs text-gray-500">
              Borç kapattı {formatMoneyString(row.offsetSplit.closedAmount, row.currency)} · Serbest avans {formatMoneyString(row.offsetSplit.freeAmount, row.currency)} · {dateTime(row.offsetSplit.createdAt)} · Belge: {[row.offsetSplit.documentRef, row.offsetSplit.supportingDocumentRef].filter(Boolean).join(', ')} · {row.offsetSplit.reason}
              {row.offsetSplit.voided && <div className="text-amber-800">Dağıtımın tahsilatı iptal edilmiş; serbest kısım kullanılamaz.</div>}
            </div>
          )}
          {row.splitPending && <div className="text-xs text-amber-800">Mahsubu ayırma talebi onay bekliyor.</div>}
          {row.pendingApproval && <div className="text-xs text-amber-800">Müvekkil belirleme talebi onay bekliyor.</div>}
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
          {canWrite && row.splittable && !open && <button type="button" className="ml-1 px-2 py-1 border rounded text-xs" onClick={onSplit}>Mahsubu ayır</button>}
        </td>
      </tr>
      {open && <tr><td colSpan={6} className="bg-gray-50">{/* Tablo geniş, form görünen alan kadar: dar ekranda tablo kaysa da form yerinde kalır. */}<div className="sticky left-2.5 w-[calc(100cqw-1.25rem)]">{children}</div></td></tr>}
    </>
  );
}

function MovementForm({ caseId, fixedCurrency, caseCurrency, data, scope, busy, onCancel, onDone, onUncertain }: {
  caseId: string; fixedCurrency: string | null; caseCurrency: string; data: AdvanceOwnership;
  scope: string; busy: boolean; onCancel: () => void; onDone: (resend: boolean, notification?: ExpenseActualNotification) => void; onUncertain: () => void;
}) {
  const [kind, setKind] = useState<AdvanceMovementKind>('credit');
  const [chosenCurrency, setChosenCurrency] = useState('');
  const currency = fixedCurrency ?? chosenCurrency;
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [clientId, setClientId] = useState(data.narrowed ? data.clients[0]?.id ?? '' : '');
  const [error, setError] = useState('');
  // Karar 20: gider seçilen müvekkilin kullanılabilir avansını aşamaz. Yalnız bilgi verir; kararı sunucu verir.
  const { availableAdvance: available, availableAdvanceNote } = (kind !== 'credit' && data.clients.find((c) => c.id === clientId)) || {};

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (advanceAttemptInFlight(scope)) return;
    clearAdvanceRefusal(scope); // önceki denemenin ret metni yeni denemeyle karışmasın
    const resolved = resolveMoneyInput(amount);
    if (!resolved.ok) return setError(resolved.message);
    if (data.selectionRequired && !clientId) return setError('Bu dosyada birden çok müvekkil var; hareketin müvekkilini seçin.');
    if (!currency) return setError('Avans hesabının para birimini seçin.');
    const input = { amount: Number(resolved.amount), currency, ...(description.trim() ? { description: description.trim() } : {}), ...(clientId ? { clientId } : {}) };
    setError('');
    let attempt: { key: string; resend: boolean };
    try {
      attempt = beginAdvanceAttempt(scope, JSON.stringify([kind, input]), () => createIdempotencyKey('advance'));
    } catch (e) { return setError(actionRefusalText(e, 'Hareket kaydedilemedi.')); }
    try {
      const { notification } = await caseBalanceOwnerApi.write(caseId, kind, input, attempt.key);
      finishAdvanceAttempt(scope, attempt.key, null);
      onDone(attempt.resend, notification);
    } catch (e) {
      // Sunucu kesin ret vermediyse kayıt yazılmış olabilir, "yapılmadı" denmez. Yinelemenin reddi ilk gönderimi açıklamaz.
      const failure = classifyExpensePaymentFailure(e, attempt.resend);
      finishAdvanceAttempt(scope, attempt.key, failure === 'REJECTED' ? 'REFUSED' : 'UNCERTAIN',
        failure === 'UNKNOWN' ? undefined : `Avans hareketi (${dateTime(Date.now())}): ${actionRefusalText(e, 'Hareket kaydedilemedi.')}`);
      if (failure !== 'REJECTED') onUncertain();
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
      {(available !== undefined || availableAdvanceNote) && (
        <p className="text-xs text-gray-600 sm:col-span-2">
          {[available !== undefined && `Bu müvekkilin kullanılabilir avansı: ${formatMoneyString(Number(available) < 0 ? '0' : available, currency)}`, availableAdvanceNote].filter(Boolean).join('. ')}
        </p>
      )}
      <div>
        <label htmlFor="advance-description" className="block text-xs font-medium text-gray-600 mb-1">Açıklama</label>
        <input id="advance-description" className={field} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      {kind === 'expense-actual' && (
        <p className="text-xs text-amber-800 sm:col-span-2">
          {data.selectionRequired
            ? 'Seçilen müvekkile “gerçekleşen masraf” bildirimi hazırlanır; dosyada birden çok müvekkil olduğu için kendiliğinden gönderilmez, sorumlu avukat onaylayarak gönderir. İletide tutar ve dosya numarası yazmaz.'
            : 'Bu kayıt müvekkile “gerçekleşen masraf” bildirim e-postası gönderebilir.'}
        </p>
      )}
      {error && <p role="alert" className="text-sm text-red-600 sm:col-span-2">{error}</p>}
      {/* Sola yaslı: sağ alttaki kayan düğme gönder düğmesinin üstüne gelmesin. */}
      <div className="flex flex-col items-start gap-2 sm:flex-row sm:col-span-2">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Vazgeç</Button>
        <Button type="submit" disabled={busy}>{busy ? <Spinner className="w-4 h-4" /> : 'Kaydet'}</Button>
      </div>
    </form>
  );
}

function OwnerForm({ caseId, row, data, onCancel, onDone }: {
  caseId: string; row: AdvanceMovement; data: AdvanceOwnership; onCancel: () => void; onDone: (message: string) => void;
}) {
  const [clientId, setClientId] = useState('');
  const [reason, setReason] = useState('');
  const [documentRef, setDocumentRef] = useState('');
  const [offsetReviewed, setOffsetReviewed] = useState(false);
  const [named, setNamed] = useState<NamedDocument>({ supportingDocumentRef: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const current = row.history[0];
  /** Ayrılmış müvekkilde evraktaki ad beyanı ve gerekirse ikinci evrak istenir (soru 12-A). */
  const detached = data.clients.some((c) => c.id === clientId && c.detached);
  // Dekont yalnız yeni ya da bugünkü müvekkilinse dayanaktır (sunucu kuralı); müvekkil değişince uymayan seçim düşer.
  const documents = (data.documents ?? []).filter((d) => !d.clientId || d.clientId === clientId || d.clientId === current?.clientId);
  const chosen = documents.some((d) => d.id === documentRef) ? documentRef : '';
  // R06b A2: etki gösterilmeden talep gönderilemez.
  const preview = useQuery({ queryKey: ['case-advance-owner-preview', caseId, row.id, clientId], queryFn: () => caseBalanceOwnerApi.previewAssign(caseId, row.id, clientId), enabled: !!clientId, retry: false, staleTime: 0, gcTime: 0 });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!clientId || !reason.trim() || !chosen) return setError('Müvekkil, gerekçe ve dayanak evrak zorunludur.');
    const refusal = detached && namedDocumentRefusal(named, chosen);
    if (refusal) return setError(refusal);
    if (!preview.data) return setError('Avans etkisi görülmeden talep gönderilemez.');
    if (row.unattributedOffset && !offsetReviewed) return setError('Eski mahsubun dağıtım kaydını ayrıca inceleyip işaretleyin.');
    setBusy(true);
    setError('');
    try {
      const { message } = await caseBalanceOwnerApi.assign(caseId, row.id, { clientId, reason: reason.trim(), documentRef: chosen, ...(current ? { supersedesId: current.id } : {}), ...(row.unattributedOffset ? { offsetReviewed } : {}),
        ...(detached ? { clientNamedInDocument: named.clientNamedInDocument, ...(named.clientNamedInDocument ? {} : { supportingDocumentRef: named.supportingDocumentRef }) } : {}) });
      onDone(message);
    } catch (e) {
      setError(actionRefusalText(e, 'Talep gönderilemedi.'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} aria-label="Hareketin müvekkilini belirle" className="grid gap-3 p-2 sm:grid-cols-3">
      <ClientSelect id={`owner-client-${row.id}`} data={data} value={clientId} onChange={setClientId} withDetached />
      <div>
        <label htmlFor={`owner-reason-${row.id}`} className="block text-xs font-medium text-gray-600 mb-1">Gerekçe</label>
        <input id={`owner-reason-${row.id}`} maxLength={500} className={field} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <EvidenceSelect id={`owner-document-${row.id}`} documents={documents} value={chosen} onChange={setDocumentRef} />
      {clientId && <AdvanceEffect preview={preview} />}
      {detached && <NamedDocumentChoice id={`owner-${row.id}`} documents={documents.filter((d) => d.id !== chosen)} value={named} onChange={setNamed} />}
      {detached && (
        <p role="note" className="text-xs text-amber-800 sm:col-span-3">Bu müvekkil dosyadan ayrılmış. Gerekçeye ayrıldığı tarihi yazın (örnek: 15.03.2026) ve hareketin ondan önceki döneme ait olduğunu belirtin. Dosyaya erişimi açılmaz, bildirim gönderilmez.</p>
      )}
      {row.unattributedOffset && (
        <label className="text-xs text-amber-800 sm:col-span-3">
          <input type="checkbox" checked={offsetReviewed} onChange={(e) => setOffsetReviewed(e.target.checked)} /> Bu eski mahsubun dağıtım kaydında müvekkil yazmıyor; dağıtım kaydını ayrıca inceledim.
        </label>
      )}
      <p className="text-xs text-gray-600 sm:col-span-3">Talep farklı bir ikinci kişinin onayına gider. Kayıt sonradan değiştirilemez; düzeltme yeni kayıtla yapılır ve önceki kayıt görünür kalır. Tutar değişmez.</p>
      {error && <p role="alert" className="text-sm text-red-600 sm:col-span-3">{error}</p>}
      <FormButtons busy={busy} blocked={preview.isFetching} onCancel={onCancel} />
    </form>
  );
}
