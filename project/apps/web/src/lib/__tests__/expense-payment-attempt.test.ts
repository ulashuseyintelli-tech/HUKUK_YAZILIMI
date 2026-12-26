import { describe, expect, it, vi } from 'vitest';
import {
  canonicalPaymentAmount, canonicalPaymentContent, classifyExpensePaymentFailure, clearStoredAttempt, decideExpensePaymentAttempt,
  expensePaymentContentDigest, expensePaymentScopeDigest, expensePaymentStorageKey, readStoredAttempt, reconcileExpensePaymentAttempt,
  sha256Hex, writeStoredAttempt, type ExpensePaymentContent, type ExpensePaymentScope, type StoredExpensePaymentAttempt,
} from '../expense-payment-attempt';

/**
 * F07 R03 PR-6 — ödeme denemesi işlem anahtarı: saf karar mantığı (anahtar / özet / kapsam / uzlaştırma).
 * Katman: saf birim (ağ, React ve gerçek tarayıcı kaydı yok; kayıt alanı bellek içi ikamedir). Veriler sentetiktir.
 */
const scope: ExpensePaymentScope = { tenantId: 'tenant-a', userId: 'user-a', caseId: 'case-a', expenseId: 'expense-a' };
const content: ExpensePaymentContent = { amount: '731.45', paymentDate: '2031-03-09', method: 'BANK_TRANSFER', reference: 'SENTETIK-REF-Q' };
const fixedNow = () => new Date('2031-03-10T08:00:00.000Z');

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}
const fresh = (over: Partial<Parameters<typeof decideExpensePaymentAttempt>[0]> = {}) => decideExpensePaymentAttempt({
  current: null, scope, content, baselinePaymentIds: ['pay-0'], createKey: () => 'synthetic-key-1', now: fixedNow, ...over,
});
const newAttempt = (over: Partial<Parameters<typeof decideExpensePaymentAttempt>[0]> = {}): StoredExpensePaymentAttempt => {
  const decision = fresh(over);
  if (decision.kind !== 'NEW') throw new Error('yeni deneme bekleniyordu');
  return decision.attempt;
};

describe('sha256Hex', () => {
  it('bilinen SHA-256 değerlerini üretir (boş, kısa, çok bloklu ve ASCII dışı girdi)', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
    expect(sha256Hex('a'.repeat(1000))).toBe('41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3');
    expect(sha256Hex('ğüşiöçİ')).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Hex('ğüşiöçİ')).not.toBe(sha256Hex('gusioci'));
  });
});

describe('kanonik içerik', () => {
  it('tutarı kayan nokta kullanmadan iki ondalığa getirir; geçersiz ve sıfır tutarı reddeder', () => {
    expect(canonicalPaymentAmount('600')).toBe('600.00');
    expect(canonicalPaymentAmount('600.5')).toBe('600.50');
    expect(canonicalPaymentAmount('0600.50')).toBe('600.50');
    expect(canonicalPaymentAmount('0.10')).toBe('0.10');
    // Talimat tercihi (26.12.2026): virgüllü ve noktalı ondalık aynı tutardır; aynı içerik aynı işlem anahtarını korur.
    expect(canonicalPaymentAmount('1,50')).toBe('1.50');
    expect(canonicalPaymentAmount('100,00')).toBe(canonicalPaymentAmount('100.00'));
    expect(canonicalPaymentAmount('9007199254740.93')).toBe('9007199254740.93');
    for (const bad of ['', '0', '0.00', '-5', '1.234', '1,234', '1.234,50', '10000000000000', 'abc', '1e3', ' ']) expect([bad, canonicalPaymentAmount(bad)]).toEqual([bad, null]);
  });
  it('tutar ya da tarih geçersizse içerik yoktur; referans kırpılır', () => {
    expect(canonicalPaymentContent({ amount: '600', date: '2031-03-09', method: 'CASH', reference: '  R1 ' }))
      .toEqual({ amount: '600.00', paymentDate: '2031-03-09', method: 'CASH', reference: 'R1' });
    expect(canonicalPaymentContent({ amount: '600', date: '', method: 'CASH', reference: '' })).toBeNull();
    expect(canonicalPaymentContent({ amount: '600', date: '2031-13-45', method: 'CASH', reference: '' })).toBeNull();
    expect(canonicalPaymentContent({ amount: '0', date: '2031-03-09', method: 'CASH', reference: '' })).toBeNull();
  });
});

describe('kapsam', () => {
  it('dört kimlikten biri değişince kapsam özeti ve saklama adı değişir', () => {
    const base = expensePaymentScopeDigest(scope)!;
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    for (const field of ['tenantId', 'userId', 'caseId', 'expenseId'] as const) {
      expect([field, expensePaymentScopeDigest({ ...scope, [field]: 'other' }) === base]).toEqual([field, false]);
    }
    expect(expensePaymentStorageKey(scope)).toBe(`hy.expensePayment.v1.${base}`);
    // Kimlikler birleşerek başka kapsamla çakışmaz.
    expect(expensePaymentScopeDigest({ ...scope, tenantId: 'tenant-auser', userId: '-a' })).not.toBe(expensePaymentScopeDigest({ ...scope, tenantId: 'tenant-a', userId: 'user-a' }));
  });
  it('eksik kimlikte kapsam yoktur: deneme saklanmaz, okunmaz, karar verilmez', () => {
    for (const field of ['tenantId', 'userId', 'caseId', 'expenseId'] as const) {
      const partial = { ...scope, [field]: undefined };
      expect(expensePaymentScopeDigest(partial)).toBeNull();
      expect(expensePaymentStorageKey(partial)).toBeNull();
      expect(readStoredAttempt(memoryStorage(), partial)).toBeNull();
      expect(() => fresh({ scope: partial })).toThrow(/kapsamı doğrulanamadı/);
    }
  });
});

describe('anahtar kararı', () => {
  it('deneme yoksa yeni anahtar üretir ve içeriğin özetini saklar', () => {
    const createKey = vi.fn(() => 'synthetic-key-1');
    const decision = fresh({ createKey });
    expect(decision).toEqual({ kind: 'NEW', attempt: {
      v: 1, scopeDigest: expensePaymentScopeDigest(scope), idempotencyKey: 'synthetic-key-1',
      contentDigest: expensePaymentContentDigest('synthetic-key-1', expensePaymentScopeDigest(scope)!, content),
      baselinePaymentIds: ['pay-0'], startedAt: '2031-03-10T08:00:00.000Z',
    } });
    expect(createKey).toHaveBeenCalledTimes(1);
  });
  it('sonucu bilinmeyen denemede aynı içerik AYNI anahtarı kullanır; yeni anahtar üretilmez', () => {
    const current = newAttempt();
    const createKey = vi.fn(() => 'synthetic-key-2');
    expect(fresh({ current, createKey })).toEqual({ kind: 'REUSE', attempt: current });
    // Aynı içeriğin farklı yazımı da aynı içeriktir.
    const retyped = canonicalPaymentContent({ amount: '0731.45', date: '2031-03-09', method: 'BANK_TRANSFER', reference: ' SENTETIK-REF-Q ' })!;
    expect(fresh({ current, content: retyped, createKey }).kind).toBe('REUSE');
    expect(createKey).not.toHaveBeenCalled();
  });
  it.each([
    ['tutar', { amount: '731.46' }], ['tarih', { paymentDate: '2031-03-10' }], ['yöntem', { method: 'CASH' }], ['referans', { reference: 'SENTETIK-REF-Z' }],
  ])('sonucu bilinmeyen denemede %s değişirse eski anahtar başka içerikle gönderilmez', (_label, change) => {
    const createKey = vi.fn(() => 'synthetic-key-2');
    expect(fresh({ current: newAttempt(), content: { ...content, ...change }, createKey })).toEqual({ kind: 'BLOCKED_UNRESOLVED' });
    expect(createKey).not.toHaveBeenCalled();
  });
  it('deneme kapandıktan sonra (doğrulanmış başarı / kesin ret / bırakma) aynı içerik YENİ anahtar alır', () => {
    const first = newAttempt();
    const second = newAttempt({ current: null, createKey: () => 'synthetic-key-2' });
    expect(second.idempotencyKey).toBe('synthetic-key-2');
    // Aynı tutardaki iki ayrı ödeme karışmaz: anahtar da içerik özeti de farklıdır.
    expect(second.contentDigest).not.toBe(first.contentDigest);
  });
  it('başka kapsamın denemesi bu kapsamda yok sayılır: yeni anahtar üretilir', () => {
    const foreign = newAttempt({ scope: { ...scope, expenseId: 'expense-b' } });
    const decision = fresh({ current: foreign, createKey: () => 'synthetic-key-2' });
    expect(decision.kind).toBe('NEW');
    expect(decision.kind === 'NEW' && decision.attempt.idempotencyKey).toBe('synthetic-key-2');
  });
  it('anahtar üretilemezse hata çağırana ulaşır (istek başlamaz)', () => {
    expect(() => fresh({ createKey: () => { throw new Error('sentetik: güvenli anahtar yok'); } })).toThrow(/güvenli anahtar yok/);
  });
});

describe('kalıcı kayıt', () => {
  it('yaz → oku aynı denemeyi verir; kayıtta ham içerik ve kapsam kimliği bulunmaz', () => {
    const storage = memoryStorage();
    const attempt = newAttempt();
    expect(writeStoredAttempt(storage, attempt)).toBe(true);
    expect(readStoredAttempt(storage, scope)).toEqual(attempt);
    const [[name, raw]] = [...storage.map.entries()];
    expect(name).toBe(expensePaymentStorageKey(scope));
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['baselinePaymentIds', 'contentDigest', 'idempotencyKey', 'scopeDigest', 'startedAt', 'v']);
    for (const forbidden of ['731.45', '2031-03-09', 'BANK_TRANSFER', 'SENTETIK-REF-Q', 'tenant-a', 'user-a', 'case-a', 'expense-a']) {
      expect([forbidden, `${name}${raw}`.includes(forbidden)]).toEqual([forbidden, false]);
    }
  });
  it('fazladan alan taşıyan nesne verilse de yalnız izinli alanlar yazılır', () => {
    const storage = memoryStorage();
    const leaky = { ...newAttempt(), amount: '731.45', reference: 'SENTETIK-REF-Q', notes: 'sentetik açıklama', token: 'sentetik-belirteç' } as StoredExpensePaymentAttempt;
    expect(writeStoredAttempt(storage, leaky)).toBe(true);
    const raw = [...storage.map.values()][0];
    for (const forbidden of ['731.45', 'SENTETIK-REF-Q', 'sentetik açıklama', 'sentetik-belirteç']) expect(raw.includes(forbidden)).toBe(false);
  });
  it('başka kapsam aynı kaydı okuyamaz; kaydı başka kapsamın adına kopyalamak da işe yaramaz', () => {
    const storage = memoryStorage();
    writeStoredAttempt(storage, newAttempt());
    for (const field of ['tenantId', 'userId', 'caseId', 'expenseId'] as const) {
      const other = { ...scope, [field]: 'other' };
      expect(readStoredAttempt(storage, other)).toBeNull();
      storage.setItem(expensePaymentStorageKey(other)!, storage.getItem(expensePaymentStorageKey(scope)!)!);
      expect([field, readStoredAttempt(storage, other)]).toEqual([field, null]);
    }
    expect(readStoredAttempt(storage, scope)).not.toBeNull();
  });
  it('bozuk ya da tanınmayan kayıt yok sayılır', () => {
    const storage = memoryStorage();
    const name = expensePaymentStorageKey(scope)!;
    const valid = newAttempt();
    for (const raw of ['{', 'null', '[]', '"x"', JSON.stringify({ ...valid, v: 2 }), JSON.stringify({ ...valid, idempotencyKey: '' }),
      JSON.stringify({ ...valid, contentDigest: 'kısa' }), JSON.stringify({ ...valid, baselinePaymentIds: [1] }), JSON.stringify({ ...valid, startedAt: 'dün' })]) {
      storage.setItem(name, raw);
      expect([raw, readStoredAttempt(storage, scope)]).toEqual([raw, null]);
    }
  });
  it('kayıt alanı yoksa ya da hata veriyorsa sessizce "yok" döner; silme kaydı kaldırır', () => {
    const broken = { getItem: () => { throw new Error('kapalı'); }, setItem: () => { throw new Error('dolu'); }, removeItem: () => { throw new Error('kapalı'); } };
    expect(readStoredAttempt(broken, scope)).toBeNull();
    expect(writeStoredAttempt(broken, newAttempt())).toBe(false);
    expect(() => clearStoredAttempt(broken, scope)).not.toThrow();
    expect(readStoredAttempt(null, scope)).toBeNull();
    expect(writeStoredAttempt(null, newAttempt())).toBe(false);
    const storage = memoryStorage();
    writeStoredAttempt(storage, newAttempt());
    clearStoredAttempt(storage, { ...scope, expenseId: 'expense-b' });
    expect(storage.map.size).toBe(1);
    clearStoredAttempt(storage, scope);
    expect(storage.map.size).toBe(0);
  });
});

describe('geri okumayla uzlaştırma', () => {
  const row = { id: 'pay-1', amount: 731.45, date: '2031-03-09T12:00:00.000Z', method: 'BANK_TRANSFER', reference: 'SENTETIK-REF-Q' };
  it('deneme öncesinde olmayan ve içeriği uyan satır varsa MATCH', () => {
    expect(reconcileExpensePaymentAttempt(newAttempt(), [{ ...row, id: 'pay-0' }, row])).toBe('MATCH');
  });
  it('aynı içerikli ESKİ ödeme (deneme öncesi listede) eşleşme sayılmaz', () => {
    expect(reconcileExpensePaymentAttempt(newAttempt({ baselinePaymentIds: ['pay-1'] }), [row])).toBe('NO_MATCH');
  });
  it('içeriği farklı yeni satır eşleşme sayılmaz', () => {
    for (const other of [{ ...row, amount: 731.46 }, { ...row, date: '2031-03-10T12:00:00.000Z' }, { ...row, method: 'CASH' }, { ...row, reference: undefined }]) {
      expect(reconcileExpensePaymentAttempt(newAttempt(), [other])).toBe('NO_MATCH');
    }
    expect(reconcileExpensePaymentAttempt(newAttempt(), [])).toBe('NO_MATCH');
  });
  it('deneme öncesi liste bilinmiyorsa sonuç INCONCLUSIVE (eski ödeme yanlışlıkla eşleşme sayılmaz)', () => {
    expect(reconcileExpensePaymentAttempt(newAttempt({ baselinePaymentIds: null }), [row])).toBe('INCONCLUSIVE');
  });
  it('bozuk satır yok sayılır', () => {
    const broken = [{ ...row, amount: Number.NaN }, { ...row, date: 'tarih' }, { ...row, id: '' }] as never;
    expect(reconcileExpensePaymentAttempt(newAttempt(), broken)).toBe('NO_MATCH');
  });
});

describe('başarısız isteğin sınıflandırılması', () => {
  it('4xx (408 hariç) kesin rettir; yanıtsız hata, 408 ve 5xx bilinmeyen sonuçtur', () => {
    for (const status of [400, 401, 403, 404, 409, 422, 429]) expect([status, classifyExpensePaymentFailure({ status })]).toEqual([status, 'REJECTED']);
    for (const status of [408, 500, 502, 503, 504]) expect([status, classifyExpensePaymentFailure({ status })]).toEqual([status, 'UNKNOWN']);
    for (const error of [new TypeError('Failed to fetch'), new Error('sentetik'), null, undefined, 'metin', { status: '409' }]) {
      expect(classifyExpensePaymentFailure(error)).toBe('UNKNOWN');
    }
  });
});
