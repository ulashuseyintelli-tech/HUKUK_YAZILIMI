"use client";

import { useEffect, useRef, useState } from 'react';
import { useAuth } from '@/lib/auth-context';
import { createIdempotencyKey } from '@/lib/idempotency-key';
import { toActionError } from '@/lib/action-error';
import { resolveMoneyInput } from '@/lib/money-input';
import { turkeyToday } from '@/lib/turkey-calendar';
import {
  canonicalPaymentContent, clearStoredAttempt, decideExpensePaymentAttempt, readStoredAttempt, reconcileExpensePaymentAttempt,
  writeStoredAttempt, type ExpensePaymentReconciliation, type ExpensePaymentScope, type StoredExpensePaymentAttempt,
} from '@/lib/expense-payment-attempt';
import {
  describeExpensePaymentEmail, describeExpensePaymentFailure, formatExpensePaymentAmount, postExpensePayment,
  readExpensePaymentHistory, readExpensePaymentSource, verifyExpensePaymentResult, type ExpensePaymentHistory,
} from '@/lib/api/expense-payment';
import { EXPENSE_AUDIT_INFO_UNAVAILABLE_TEXT } from '@/lib/expense-status-badge';
import { expenseReservationNote } from './expense-reservation-note';
import { expenseSettlementNote } from './expense-settlement-note';

const METHOD_LABELS: Record<string, string> = { BANK_TRANSFER: 'Banka kaydı', CASH: 'Nakit', OTHER: 'Diğer' };
const RECONCILIATION_TEXT: Record<ExpensePaymentReconciliation | 'UNREAD', string> = {
  KEY_MATCH: 'Geri okumada bu denemenin işlem anahtarıyla kaydedilmiş bir ödeme görünüyor; deneme kaydedildi.',
  MATCH: 'Geri okumada bu denemeyle aynı içerikte yeni bir ödeme kaydı görünüyor; deneme büyük olasılıkla kaydedildi.',
  NO_MATCH: 'Geri okumada bu denemeye uyan yeni bir ödeme kaydı görünmüyor; istek hâlâ işleniyor olabilir.',
  INCONCLUSIVE: 'Deneme öncesi ödeme listesi bilinmediği için geri okuma bu denemeyi ayırt edemiyor.',
  UNREAD: 'Ödeme geçmişi geri okunamadı.',
};
const displayDate = (iso: string) => { const [y, m, d] = iso.slice(0, 10).split('-'); return y && m && d ? `${d}.${m}.${y}` : iso; };
const attemptStorage = (): Storage | null => { try { return typeof window === 'undefined' ? null : window.sessionStorage; } catch { return null; } };

/**
 * Records an existing receipt; does not execute a bank transfer. Avans hesabını ekran açmaz: hesap yoksa sunucu ilk ödemeyle aynı
 * işlemde açar (FINAL R03 K-EK-02; yalnız dosyada tek alacaklı varsa).
 *
 * F07 R03 PR-6: kalan ve önceki ödemeler gösterilir; başarılı kısmi kayıttan sonra yeniden okunur ve yeni ödeme başlatılabilir.
 * İşlem anahtarı POST'tan önce sekme kaydına yazılır (ham içerik yazılmaz); yanıt kaybında ya da yenilemede AYNI içerik aynı
 * anahtarla, yalnız kullanıcının tıklamasıyla yinelenir. Otomatik ikinci POST yoktur. Ayrıntı: `lib/expense-payment-attempt.ts`.
 */
export function ExpensePaymentAction({ expenseId, caseId, status, onRecorded }: {
  expenseId: string; caseId: string; status: string; onRecorded?: () => void | Promise<void>;
}) {
  const { user, tenant } = useAuth();
  const scope: Partial<ExpensePaymentScope> = { tenantId: tenant?.id ?? user?.tenantId, userId: user?.id, caseId, expenseId };
  const key = JSON.stringify([scope.tenantId, scope.userId, caseId, expenseId]);
  const current = useRef(key); current.current = key;
  const pending = useRef(false);
  // Sonucu doğrulanmamış deneme: bellekteki kopya + (yazılabildiyse) sekme kaydı. Kapsam değişince yeni kapsamın kaydı okunur.
  // `persisted: false` → sekme kaydına yazılamadı; anahtar yalnız bellekte, sayfa yenilenirse kaybolur (kullanıcıya söylenir).
  const attempt = useRef<{ key: string; value: StoredExpensePaymentAttempt | null; persisted: boolean }>({ key: '', value: null, persisted: true });
  if (attempt.current.key !== key) attempt.current = { key, value: readStoredAttempt(attemptStorage(), scope), persisted: true };
  const [opened, setOpened] = useState(false), [busy, setBusy] = useState(false);
  const [source, setSource] = useState<{ key: string; currency: string } | null>(null);
  const [history, setHistory] = useState<{ key: string; value: ExpensePaymentHistory | null } | null>(null);
  const [unresolved, setUnresolved] = useState<{ key: string; startedAt: string; persisted: boolean; reconciliation: ExpensePaymentReconciliation | 'UNREAD' | null } | null>(null);
  const [amount, setAmount] = useState(''), [date, setDate] = useState(''), [method, setMethod] = useState('BANK_TRANSFER');
  const [reference, setReference] = useState('');
  const [outcome, setOutcome] = useState<{ key: string; ok: boolean; message: string; email?: string; closed?: boolean } | null>(null);
  useEffect(() => {
    pending.current = false; setOpened(false); setBusy(false); setSource(null); setHistory(null);
    setAmount(''); setDate(''); setReference(''); setOutcome(null);
    const stored = attempt.current.key === key ? attempt.current.value : null;
    setUnresolved(stored ? { key, startedAt: stored.startedAt, persisted: attempt.current.persisted, reconciliation: null } : null);
    return () => { current.current = ''; };
  }, [key]);
  // LAWYER_PAID: sunucu ödemeyi 409 ile reddeder (F07 R03 PR-1 §3.3); reddedilecek eylem sunulmaz.
  if (!user || user.role === 'VIEWER') return null;
  const result = outcome?.key === key ? outcome : null;
  const resultLines = <>
    {result && <p role={result.ok ? 'status' : 'alert'}>{result.message}</p>}
    {result?.ok && result.email && <p data-testid="expense-payment-email">{result.email}</p>}
  </>;
  if (status === 'CANCELLED' || status === 'PAID' || status === 'LAWYER_PAID') {
    // Eylem sunulmaz. Bu ekranda az önce kaydedilen ödemenin sonucu (e-posta satırı dahil) liste yenilenince kaybolmaz.
    return result?.ok ? <div className="mt-2 border-t pt-2 text-xs">{resultLines}</div> : null;
  }
  const currency = source?.key === key ? source.currency : null;
  const shownHistory = history?.key === key ? history : null;
  const openAttempt = unresolved?.key === key ? unresolved : null;
  const closed = result?.closed === true;

  /** Kalan ve önceki ödemeleri yeniden okur (salt okuma); okunamazsa `null` (ödeme engellenmez, kalan uydurulmaz). */
  const readBack = async (): Promise<ExpensePaymentHistory | null> => {
    let value: ExpensePaymentHistory | null = null;
    try { value = await readExpensePaymentHistory(expenseId); } catch { value = null; }
    if (current.current !== key) return value;
    setHistory({ key, value });
    const stored = attempt.current.key === key ? attempt.current.value : null;
    setUnresolved(stored ? { key, startedAt: stored.startedAt, persisted: attempt.current.persisted, reconciliation: value ? reconcileExpensePaymentAttempt(stored, value.payments) : 'UNREAD' } : null);
    return value;
  };
  const setAttempt = (value: StoredExpensePaymentAttempt | null) => {
    // Yazım başarısızsa (kayıt alanı kapalı / dolu) istek yine gider: anahtar bellekte kalır ve sınır uyarı satırında söylenir.
    const persisted = value ? writeStoredAttempt(attemptStorage(), value) : true;
    if (!value) clearStoredAttempt(attemptStorage(), scope);
    attempt.current = { key, value, persisted };
  };
  const open = async () => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setOutcome(null);
    try {
      const value = await readExpensePaymentSource(expenseId, caseId);
      if (current.current !== key) return;
      await readBack();
      if (current.current === key) { setSource({ key, currency: value.currency }); setOpened(true); }
    } catch (error) { if (current.current === key) setOutcome({ key, ok: false, message: toActionError(error, 'Ödeme kaynağı okunamadı.').message }); }
    finally { if (current.current === key) { pending.current = false; setBusy(false); } }
  };
  const refresh = async () => {
    if (pending.current) return;
    pending.current = true; setBusy(true);
    try { await readBack(); } finally { if (current.current === key) { pending.current = false; setBusy(false); } }
  };
  const discard = () => {
    if (pending.current) return;
    setAttempt(null); setUnresolved(null); setOutcome(null);
  };
  const pay = async () => {
    if (pending.current || !currency || closed) return;
    pending.current = true; setBusy(true); setOutcome(null);
    try {
      const resolved = resolveMoneyInput(amount);
      if (!resolved.ok) { setOutcome({ key, ok: false, message: resolved.message }); return; }
      const content = canonicalPaymentContent({ amount, date, method, reference });
      if (!content) { setOutcome({ key, ok: false, message: 'Geçerli bir ödeme tarihi seçin.' }); return; }
      if (content.paymentDate > turkeyToday()) {
        setOutcome({ key, ok: false, message: 'İleri tarihli ödeme kaydedilemez. Ödeme tarihi bugün ya da geçmiş bir gün olmalıdır.' });
        return;
      }
      let decision;
      try {
        decision = decideExpensePaymentAttempt({
          current: attempt.current.value, scope, content,
          baselinePaymentIds: shownHistory?.value ? shownHistory.value.payments.map(row => row.id) : null,
          createKey: () => createIdempotencyKey('expense-payment'),
        });
      } catch (error) { setOutcome({ key, ok: false, message: toActionError(error, 'İşlem anahtarı üretilemedi; istek gönderilmedi.').message }); return; }
      if (decision.kind === 'BLOCKED_UNRESOLVED') {
        setOutcome({ key, ok: false, message: 'Sonucu doğrulanmamış bir ödeme denemesi var ve girdiğiniz içerik o denemeden farklı. İstek gönderilmedi. Aynı içeriği girerek aynı işlem anahtarıyla yineleyin ya da önceki ödemeleri kontrol edip denemeyi bırakın.' });
        return;
      }
      // Kalıcı kayıt POST'tan ÖNCE yazılır: yanıt kaybolsa ya da sayfa yenilense de aynı anahtar bulunur.
      if (decision.kind === 'NEW') setAttempt(decision.attempt);
      const sent = { expenseId, caseId, currency };
      let response: unknown;
      try {
        response = await postExpensePayment(expenseId, {
          amount: Number(content.amount), paymentDate: new Date(`${content.paymentDate}T12:00:00.000Z`).toISOString(),
          method: content.method, reference: content.reference, idempotencyKey: decision.attempt.idempotencyKey,
        });
      } catch (error) {
        if (current.current !== key) return;
        // Yalnız İLK gönderimin reddi kesindir. Aynı anahtarla yinelemenin reddi ilk isteğin yazmadığını kanıtlamaz:
        // deneme ve anahtarı korunur (kapanış: doğrulanmış başarı ya da "Denemeyi bırak").
        const failure = describeExpensePaymentFailure(error, decision.kind === 'REUSE');
        if (failure.kind === 'REJECTED') { setAttempt(null); setUnresolved(null); }
        setOutcome({ key, ok: false, message: failure.message });
        await readBack(); // salt okuma; POST yinelenmez
        return;
      }
      if (current.current !== key) return;
      const verified = verifyExpensePaymentResult(response, sent);
      if (!verified) {
        setOutcome({ key, ok: false, message: 'Ödeme sonucu doğrulanamadı; ödeme kaydedilmiş olabilir. Otomatik tekrar yapılmadı.' });
        await readBack();
        return;
      }
      // Doğrulanmış başarı: deneme kapanır; sonraki ödeme (aynı tutarda olsa da) yeni anahtar alır.
      setAttempt(null); setUnresolved(null); setAmount(''); setDate(''); setReference('');
      const done = (suffix = '') => setOutcome({
        key, ok: true, closed: verified.status === 'PAID',
        message: (verified.idempotentReplay
          ? 'Bu deneme daha önce kaydedilmişti; yeni ödeme kaydı oluşmadı.'
          : 'Ödeme kaydı tamamlandı. Banka transferi yapılmadı.') + suffix,
        email: describeExpensePaymentEmail({ currency, idempotentReplay: verified.idempotentReplay }).message,
      });
      done();
      await readBack();
      try { await onRecorded?.(); } catch { if (current.current === key) done(' Liste yenilenemedi; listeyi yeniden okuyun.'); }
    } finally { if (current.current === key) { pending.current = false; setBusy(false); } }
  };
  const money = (value: number) => formatExpensePaymentAmount(value, currency ?? '');
  const settlement = shownHistory?.value
    ? expenseSettlementNote({ status, ...shownHistory.value, remaining: shownHistory.value.commonRemaining ?? null }, money) : null;
  // B02-EK-1: dağıtıma ayrılan tutar ödemeyi sınırlamaz; ödemenin dağıtıma etkisi yalnız söylenir.
  const reservation = shownHistory?.value ? expenseReservationNote({ status, ...shownHistory.value }, money) : null;
  return <div className="mt-2 border-t pt-2 text-xs">
    <button type="button" onClick={open} disabled={busy || closed} className="rounded border px-2 py-1">Ödeme kaydet</button>
    {openAttempt && <p role="status" data-testid="expense-payment-unresolved">
      Sonucu doğrulanmamış bir ödeme denemesi var ({new Date(openAttempt.startedAt).toLocaleString('tr-TR')}). Otomatik tekrar yapılmadı.
      {opened && openAttempt.reconciliation && <> {RECONCILIATION_TEXT[openAttempt.reconciliation]}</>}
      {opened
        ? ' Aynı içeriği girip onaylarsanız istek aynı işlem anahtarıyla yinelenir; ödeme ikinci kez yazılmaz.'
        : ' Ayrıntı için "Ödeme kaydet" ile ekranı açın.'}
      {openAttempt.persisted
        ? ' Bu deneme kaydı yalnız bu sekmede tutulur; sekmeyi kapatmadan ya da talebi başka sekmede açmadan önce önceki ödemeleri kontrol edin.'
        : ' Bu deneme tarayıcı kaydına yazılamadı; işlem anahtarı yalnız bu sayfada duruyor. Sonuç doğrulanana kadar sayfayı yenilemeyin ve sekmeyi kapatmayın; önceki ödemeleri kontrol edin.'}
    </p>}
    {opened && currency && !closed && <div>
      <p>Talep para birimi: {currency}. Dosyanın avans hesabı yoksa ilk ödemeyle bu para biriminde açılır (dosyada tek alacaklı varsa). Var olan hesabın para birimi farklıysa ödeme kaydedilmez.</p>
      {shownHistory?.value ? <>
        {shownHistory.value.commonRemaining !== undefined ? <p data-testid="expense-payment-remaining">
          Kalan: {money(shownHistory.value.commonRemaining)} · Toplam: {money(shownHistory.value.totalAmount)} · Ödenen: {money(shownHistory.value.paidAmount)}.
          {' '}Mahsup ve iade bu tutara dahildir; kesin tavanı sunucu ödeme anında uygular.
        </p> : <p data-testid="expense-payment-remaining">
          Kayıtlı ödemelere göre kalan: {money(shownHistory.value.remainingAmount)} · Toplam: {money(shownHistory.value.totalAmount)} · Ödenen: {money(shownHistory.value.paidAmount)}.
          {' '}Mahsup ve iade bu tutara dahil değildir; kesin tavanı sunucu ödeme anında uygular.
        </p>}
        {reservation && <p data-testid="expense-payment-reserved">
          {reservation.reserved}.{!reservation.warning && ' Ödeme engellenmez; kalanı bu tutarın altına düşüren ödemeden sonra dağıtım kesinleştirilemez.'}
        </p>}
        {settlement && <p data-testid="expense-payment-settlement">{settlement}. Yeni ödeme kaydedilemez.</p>}
        {reservation?.warning && <p data-testid="expense-payment-distribution-blocked" className="text-amber-700">{reservation.warning}</p>}
        {shownHistory.value.remainingNeedsReview && <p data-testid="expense-payment-remaining-review">Uygulanan tutarlar talebi aşıyor; kayıt için inceleme gerekir.</p>}
        {shownHistory.value.payments.length === 0 ? <p>Kayıtlı ödeme yok.</p> : <ul aria-label="Önceki ödemeler">
          {shownHistory.value.payments.map(row => <li key={row.id} data-reversed={row.reversedAt ? 'true' : undefined}>
            {displayDate(row.date)} · {money(row.amount)} · {METHOD_LABELS[row.method] ?? row.method}{row.reference ? ` · ${row.reference}` : ''}
            {row.reversedAt ? ` · ters çevrildi (${displayDate(row.reversedAt)})` : ''}
          </li>)}
        </ul>}
        {shownHistory.value.auditInfoUnavailable && <p data-testid="expense-payment-audit-unavailable" role="note">{EXPENSE_AUDIT_INFO_UNAVAILABLE_TEXT}</p>}
        {shownHistory.value.listExceedsPaid && <p>Listedeki kayıtların bir kısmı ters çevrilmiş; bu liste ters kaydı ayrı göstermez.</p>}
      </> : <p>Kalan ve önceki ödemeler okunamadı. Tutar sınırını sunucu ödeme anında uygular.</p>}
      <button type="button" onClick={refresh} disabled={busy} className="rounded border px-2 py-1">Kalanı ve geçmişi yeniden oku</button>
      {openAttempt && <button type="button" onClick={discard} disabled={busy} className="rounded border px-2 py-1"
        title="Bırakılan deneme sunucuda kaydedildiyse önceki ödemelerde görünür; sonraki ödeme yeni işlem anahtarıyla gönderilir.">Denemeyi bırak</button>}
      <label>Tutar<input aria-label="Masraf ödeme tutarı" value={amount} onChange={e => setAmount(e.target.value)} disabled={busy} inputMode="decimal" className="ml-1 w-24 rounded border px-1 py-0.5" /></label>
      <label>Ödeme tarihi<input aria-label="Masraf ödeme tarihi" type="date" max={turkeyToday()} value={date} onChange={e => setDate(e.target.value)} disabled={busy} className="ml-1 rounded border px-1 py-0.5" /></label>
      <label>Yöntem<select aria-label="Masraf ödeme yöntemi" value={method} onChange={e => setMethod(e.target.value)} disabled={busy} className="ml-1 rounded border px-1 py-0.5">
        <option value="BANK_TRANSFER">Banka kaydı</option><option value="CASH">Nakit</option><option value="OTHER">Diğer</option>
      </select></label>
      <label>Referans<input aria-label="Masraf ödeme referansı" value={reference} onChange={e => setReference(e.target.value)} disabled={busy} className="ml-1 w-32 rounded border px-1 py-0.5" /></label>
      <button type="button" onClick={pay} disabled={busy} className="rounded border px-2 py-1">{busy ? 'İşleniyor…' : 'Ödeme kaydını onayla'}</button>
    </div>}
    {resultLines}
  </div>;
}
