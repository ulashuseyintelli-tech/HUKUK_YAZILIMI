'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type ManualJournalEntries, type ManualJournalEntry } from '@/lib/api';
import { accountingAccountLabel, MANUAL_JOURNAL_ACCOUNTS } from '@/lib/accounting-account-labels';
import { formatMoneyString } from '@/lib/api/client-accounting';
import { resolveMoneyInput } from '@/lib/money-input';
import { EvidenceSelect, field, FormButtons, labelClass } from './advance-form-parts';
import { actionRefusalText } from './read-refusal';

const CURRENCIES = ['TRY', 'USD', 'EUR', 'GBP'];
const REASON_MIN = 10;
const REASON_SHORT = `Gerekçe en az ${REASON_MIN} karakter olmalıdır.`;
const NO_EVIDENCE = 'Bu dosyada kayıtlı evrak yok. Önce dayanağı dosyanın evraklarına ekleyin; evrak olmadan talep gönderilemez.';

/**
 * Dosyanın elle yazılmış muhasebe fişleri (owner kararı S16-A, 31.12.2026): yeni fiş ve ters kayıt belge ister, farklı bir ikinci kişi
 * onaylayana kadar yazılmaz ve mizana girmez. Sunucu okumayı reddederse bölüm hiç çizilmez; kayıt olup olmadığı söylenmez.
 */
export function ManualJournalSection({ caseId }: { caseId: string }) {
  const [data, setData] = useState<ManualJournalEntries | null>(null);
  const [form, setForm] = useState<'new' | ManualJournalEntry | null>(null);
  const [notice, setNotice] = useState('');
  const current = useRef(caseId);
  const load = useCallback(async () => {
    current.current = caseId;
    let answer: ManualJournalEntries | null = null;
    try {
      answer = await api.getManualJournalEntries(caseId);
    } catch {
      // Ret ile "kayıt yok" ayırt edilmez.
    }
    if (current.current === caseId) setData(answer && Array.isArray(answer.rows) ? answer : null);
  }, [caseId]);
  useEffect(() => {
    setData(null);
    setForm(null);
    setNotice('');
    void load();
    return () => { current.current = ''; };
  }, [load]);

  if (!data || (!data.canRequest && data.rows.length === 0)) return null;
  const done = (message: string) => { setForm(null); setNotice(`${message} Onaylanana kadar fiş yazılmaz ve mizana girmez.`); void load(); };
  const start = (next: 'new' | ManualJournalEntry) => { setNotice(''); setForm(next); };
  return (
    <section aria-label="Elle muhasebe fişleri" className="rounded-lg border border-gray-200 bg-white p-3 text-sm text-gray-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-medium">Elle muhasebe fişleri</h4>
        {data.canRequest && !form && <button type="button" className="underline" onClick={() => start('new')}>Yeni fiş</button>}
      </div>
      <p className="mt-1 text-xs text-gray-700">Tahsilat, ödeme ve masraf kayıtları kendi ekranlarından düzeltilir. Elle fiş ve ters kaydı dayanak evrak ister ve ikinci bir kişinin onayıyla yazılır.</p>
      {notice && <p role="status" className="mt-1 text-emerald-700">{notice}</p>}
      {data.pendingEntries > 0 && <p className="mt-1 text-xs text-amber-800">Onay bekleyen fiş talebi: {data.pendingEntries}</p>}
      {data.rows.length === 0 ? <p className="mt-1 text-gray-600">Elle yazılmış fiş yok.</p> : (
        <ul className="mt-2 space-y-2">
          {data.rows.map((row) => (
            <li key={row.id} className="border-t pt-2">
              <p>{new Date(row.postedAt).toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' })} · {row.reason ?? 'Gerekçe yazılmamış'} · {row.secondPersonApproved ? `Belge: ${row.documentTitle}` : 'Eski kayıt: belge ve ikinci kişi onayı aranmamış'}</p>
              <ul className="ml-3 text-xs text-gray-700">
                {row.lines.map((line, index) => (
                  <li key={index}>{line.direction === 'DEBIT' ? 'Borç' : 'Alacak'} · {accountingAccountLabel(line.accountCode)} · <strong>{formatMoneyString(line.amount, row.currency)}</strong>{line.label ? ` · ${line.label}` : ''}</li>
                ))}
              </ul>
              {row.reversed && <p className="text-xs text-gray-600">Ters çevrildi</p>}
              {!row.reversed && row.reversalPending && <p className="text-xs text-amber-800">Ters kayıt talebi onay bekliyor</p>}
              {data.canRequest && !row.reversed && !row.reversalPending && !form && <button type="button" className="text-xs underline" onClick={() => start(row)}>Ters kayıt iste</button>}
              {form === row && <ReverseForm caseId={caseId} entry={row} data={data} onCancel={() => setForm(null)} onDone={done} />}
            </li>
          ))}
        </ul>
      )}
      {form === 'new' && <EntryForm caseId={caseId} data={data} onCancel={() => setForm(null)} onDone={done} />}
    </section>
  );
}

interface FormProps { caseId: string; data: ManualJournalEntries; onCancel: () => void; onDone: (message: string) => void }

interface DraftLine { id: number; direction: 'DEBIT' | 'CREDIT'; account: string; amount: string; party: string }
const kurus = (amount: string) => BigInt(amount.replace('.', ''));
const tutar = (value: bigint) => `${value / 100n}.${String(value % 100n).padStart(2, '0')}`;
/** Çok satırlı fişin borç ve alacak toplamı; okunamayan tutar toplama girmez, gönderimde ayrıca reddedilir. */
const totalOf = (lines: DraftLine[], direction: DraftLine['direction']) => lines.reduce((sum, line) => {
  const money = resolveMoneyInput(line.amount);
  return line.direction === direction && money.ok ? sum + kurus(money.amount) : sum;
}, 0n);

/** Gönderilebilecek satırlar ya da ilk eksik. Fiş ancak borç toplamı alacak toplamına eşitse gider; kuralı sunucu ayrıca uygular. */
function readLines(lines: DraftLine[]): { error: string } | { lines: (DraftLine & { amount: string })[]; total: string } {
  const read = [];
  for (const [index, line] of lines.entries()) {
    if (!line.account) return { error: `${index + 1}. satırın hesabını seçin.` };
    const money = resolveMoneyInput(line.amount);
    if (!money.ok) return { error: `${index + 1}. satır: ${money.message}` };
    read.push({ ...line, amount: money.amount });
  }
  // Bir müvekkilden ötekine aktarımda aynı hesap iki yönde yazılabilir; aynı müvekkilde satırlar birbirini götürür.
  const side = (line: DraftLine) => `${line.account}|${line.party}`;
  const debits = new Set(read.filter((line) => line.direction === 'DEBIT').map(side));
  if (read.some((line) => line.direction === 'CREDIT' && debits.has(side(line)))) return { error: 'Aynı hesap, aynı müvekkil için hem borç hem alacak satırında olamaz.' };
  const [debit, credit] = [totalOf(read, 'DEBIT'), totalOf(read, 'CREDIT')];
  if (debit !== credit) return { error: 'Borç toplamı alacak toplamına eşit olmalıdır.' };
  return { lines: read, total: tutar(debit) };
}

/**
 * Olağan fiş iki satırlıdır: aynı tutar bir hesabı borçlandırır, ötekini alacaklandırır. "Satır ekle" ile çok satıra geçilir; o zaman her
 * satırın yönü, hesabı, tutarı ve müvekkili ayrı yazılır.
 */
function EntryForm({ caseId, data, onCancel, onDone }: FormProps) {
  const [debit, setDebit] = useState('');
  const [credit, setCredit] = useState('');
  const [party, setParty] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('TRY');
  const [reason, setReason] = useState('');
  const [evidenceRef, setEvidenceRef] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [lines, setLines] = useState<DraftLine[] | null>(null);
  const nextLine = useRef(3);
  // Aynı formun yinelenen gönderimi ikinci talep açmaz.
  const key = useRef(crypto.randomUUID());
  const accounts = (value: string, onChange: (value: string) => void, id: string, label: string) => (
    <div>
      <label htmlFor={id} className={labelClass}>{label}</label>
      <select id={id} className={field} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Hesap seçin</option>
        {MANUAL_JOURNAL_ACCOUNTS.map((code) => <option key={code} value={code}>{accountingAccountLabel(code)}</option>)}
      </select>
    </div>
  );

  const parties = (value: string, onChange: (value: string) => void, id: string, label: string) => (
    <div>
      <label htmlFor={id} className={labelClass}>{label}</label>
      <select id={id} className={field} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Müvekkile bağlı değil</option>
        {(data.parties ?? []).map((row) => <option key={row.caseClientId} value={row.caseClientId}>{row.name}</option>)}
      </select>
    </div>
  );
  const simple = (): DraftLine[] => [{ id: 1, direction: 'DEBIT', account: debit, amount, party }, { id: 2, direction: 'CREDIT', account: credit, amount, party }];
  const addLine = () => { setError(''); setLines([...(lines ?? simple()), { id: nextLine.current++, direction: 'CREDIT', account: '', amount: '', party }]); };
  const change = (id: number, value: Partial<DraftLine>) => setLines((rows) => rows && rows.map((row) => (row.id === id ? { ...row, ...value } : row)));
  const currencySelect = <select aria-label="Fiş para birimi" className="border rounded px-2 text-sm" value={currency} onChange={(e) => setCurrency(e.target.value)}>{CURRENCIES.map((code) => <option key={code}>{code}</option>)}</select>;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!lines) {
      if (!debit || !credit) return setError('Borç ve alacak hesabını seçin.');
      if (debit === credit) return setError('Borç ve alacak hesabı farklı olmalıdır.');
      const money = resolveMoneyInput(amount);
      if (!money.ok) return setError(money.message);
    }
    const entry = readLines(lines ?? simple());
    if ('error' in entry) return setError(entry.error);
    if (reason.trim().length < REASON_MIN) return setError(REASON_SHORT);
    if (!evidenceRef) return setError('Dayanak evrak zorunludur.');
    setBusy(true);
    setError('');
    try {
      onDone((await api.requestManualJournalEntry({
        idempotencyKey: key.current, sourceName: 'dosya-ekrani', reason: reason.trim(), caseId, evidenceRef, amount: entry.total, currency,
        lines: entry.lines.map((line) => {
          const link = (data.parties ?? []).find((row) => row.caseClientId === line.party);
          return { accountCode: line.account, direction: line.direction, amount: line.amount, caseId, ...(link ? { clientId: link.clientId, caseClientId: link.caseClientId } : {}) };
        }),
      })).message);
    } catch (e) {
      setError(actionRefusalText(e, 'Talep gönderilemedi.'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate aria-label="Yeni muhasebe fişi" className="mt-2 grid gap-3 rounded border bg-gray-50 p-3 sm:grid-cols-3">
      {lines ? (
        <div className="space-y-3 sm:col-span-3">
          {lines.map((line, index) => (
            <fieldset key={line.id} className="grid gap-2 rounded border bg-white p-2 sm:grid-cols-4">
              <legend className="px-1 text-xs text-gray-600">{index + 1}. satır</legend>
              <div>
                <label htmlFor={`journal-direction-${line.id}`} className={labelClass}>{`${index + 1}. satırın yönü`}</label>
                <select id={`journal-direction-${line.id}`} className={field} value={line.direction} onChange={(e) => change(line.id, { direction: e.target.value as DraftLine['direction'] })}>
                  <option value="DEBIT">Borç</option>
                  <option value="CREDIT">Alacak</option>
                </select>
              </div>
              {accounts(line.account, (account) => change(line.id, { account }), `journal-account-${line.id}`, `${index + 1}. satırın hesabı`)}
              <div>
                <label htmlFor={`journal-amount-${line.id}`} className={labelClass}>{`${index + 1}. satırın tutarı`}</label>
                <input id={`journal-amount-${line.id}`} inputMode="decimal" className={field} value={line.amount} onChange={(e) => change(line.id, { amount: e.target.value })} />
              </div>
              {parties(line.party, (value) => change(line.id, { party: value }), `journal-party-${line.id}`, `${index + 1}. satırın müvekkili`)}
              {lines.length > 2 && <button type="button" className="justify-self-start text-xs underline" onClick={() => { setError(''); setLines(lines.filter((row) => row.id !== line.id)); }}>{`${index + 1}. satırı çıkar`}</button>}
            </fieldset>
          ))}
          <p aria-label="Fiş toplamları" role="group" className={totalOf(lines, 'DEBIT') === totalOf(lines, 'CREDIT') ? 'text-xs text-gray-700' : 'text-xs text-amber-800'}>
            Borç toplamı {formatMoneyString(tutar(totalOf(lines, 'DEBIT')), currency)} · Alacak toplamı {formatMoneyString(tutar(totalOf(lines, 'CREDIT')), currency)}
          </p>
          {currencySelect}
        </div>
      ) : (
        <>
          {accounts(debit, setDebit, 'journal-debit', 'Borçlanacak hesap')}
          {accounts(credit, setCredit, 'journal-credit', 'Alacaklanacak hesap')}
          <div>
            <label htmlFor="journal-amount" className={labelClass}>Fiş tutarı</label>
            <div className="flex gap-2">
              <input id="journal-amount" inputMode="decimal" className={field} value={amount} onChange={(e) => setAmount(e.target.value)} />
              {currencySelect}
            </div>
          </div>
          {parties(party, setParty, 'journal-party', 'Müvekkil')}
        </>
      )}
      <button type="button" className="justify-self-start text-xs underline sm:col-span-3" onClick={addLine}>Satır ekle</button>
      <EvidenceSelect id="journal-evidence" documents={data.documents ?? []} value={evidenceRef} onChange={setEvidenceRef} emptyText={NO_EVIDENCE} />
      <Reason id="journal-reason" value={reason} onChange={setReason} />
      <Footer error={error} />
      <FormButtons busy={busy} onCancel={onCancel} />
    </form>
  );
}

function ReverseForm({ caseId, entry, data, onCancel, onDone }: FormProps & { entry: ManualJournalEntry }) {
  const [reason, setReason] = useState('');
  const [evidenceRef, setEvidenceRef] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (reason.trim().length < REASON_MIN) return setError(REASON_SHORT);
    if (!evidenceRef) return setError('Dayanak evrak zorunludur.');
    setBusy(true);
    setError('');
    try {
      onDone((await api.requestJournalReversal(entry.id, { reason: reason.trim(), caseId, evidenceRef })).message);
    } catch (e) {
      setError(actionRefusalText(e, 'Talep gönderilemedi.'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate aria-label="Fişin ters kaydını iste" className="mt-2 grid gap-3 rounded border bg-gray-50 p-3 sm:grid-cols-3">
      <EvidenceSelect id="journal-reverse-evidence" documents={data.documents ?? []} value={evidenceRef} onChange={setEvidenceRef} emptyText={NO_EVIDENCE} />
      <Reason id="journal-reverse-reason" value={reason} onChange={setReason} />
      <Footer error={error} />
      <FormButtons busy={busy} onCancel={onCancel} />
    </form>
  );
}

function Reason({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
  return (
    <div>
      <label htmlFor={id} className={labelClass}>Gerekçe</label>
      <input id={id} maxLength={500} className={field} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

function Footer({ error }: { error: string }) {
  return (
    <>
      <p className="text-xs text-gray-600 sm:col-span-3">Talep farklı bir ikinci kişinin onayına gider. Kendi talebinizi onaylayamazsınız.</p>
      {error && <p role="alert" className="text-red-600 sm:col-span-3">{error}</p>}
    </>
  );
}
