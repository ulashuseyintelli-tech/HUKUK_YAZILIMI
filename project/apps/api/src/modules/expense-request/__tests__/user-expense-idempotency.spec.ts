import { createHash } from 'crypto';
import { stageExpenseRequestFingerprint } from '../stage-expense-idempotency';
import {
  checkUserExpenseIdempotencyKey,
  fingerprintDueDate,
  manualExpenseRequestFingerprint,
  packageExpenseRequestFingerprint,
} from '../user-expense-idempotency';

describe('Elle / paket masraf talebi istek anahtarı — saf kararlar (F06 R03 PR-1)', () => {
  describe('checkUserExpenseIdempotencyKey', () => {
    it('zorunlu uçta eksik anahtar (undefined / null) IDEMPOTENCY_KEY_REQUIRED; isteğe bağlı uçta anahtarsız çağrıdır', () => {
      for (const raw of [undefined, null]) {
        expect(checkUserExpenseIdempotencyKey(raw, { required: true })).toEqual(expect.objectContaining({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED' }));
        expect(checkUserExpenseIdempotencyKey(raw, { required: false })).toEqual({ ok: true, key: null });
      }
    });

    it('geçersiz biçim iki kipte de IDEMPOTENCY_KEY_INVALID (sessizce anahtarsız sayılmaz)', () => {
      for (const raw of ['', '   ', 'x'.repeat(129), 'boşluklu anahtar', 'a/b', 12345, {}, []]) {
        for (const required of [true, false]) {
          expect(checkUserExpenseIdempotencyKey(raw, { required })).toEqual(expect.objectContaining({ ok: false, code: 'IDEMPOTENCY_KEY_INVALID' }));
        }
      }
    });

    it('automation: öneki (harf büyüklüğünden ve baştaki boşluktan bağımsız) IDEMPOTENCY_KEY_RESERVED', () => {
      for (const raw of ['automation:NOTIFICATION_EXPIRED:n1', 'AUTOMATION:x', 'Automation:', '  automation:x  ']) {
        for (const required of [true, false]) {
          expect(checkUserExpenseIdempotencyKey(raw, { required })).toEqual(expect.objectContaining({ ok: false, code: 'IDEMPOTENCY_KEY_RESERVED' }));
        }
      }
    });

    it('geçerli anahtar kırpılmış haliyle döner; "automation" sözcüğünü önek olmadan içeren anahtar serbesttir', () => {
      expect(checkUserExpenseIdempotencyKey('  expense-request-abc  ', { required: true })).toEqual({ ok: true, key: 'expense-request-abc' });
      expect(checkUserExpenseIdempotencyKey('my-automation:1', { required: true })).toEqual({ ok: true, key: 'my-automation:1' });
      expect(checkUserExpenseIdempotencyKey('automation-1', { required: false })).toEqual({ ok: true, key: 'automation-1' });
    });
  });

  describe('parmak izi', () => {
    const manualBase = {
      caseId: 'case-1', clientId: 'client-1', dueDate: fingerprintDueDate('2026-03-01'), paidByLawyer: false,
      items: [
        { canonicalCode: 'TEBLIGAT_GIDERI', description: 'Sentetik tebligat', amount: 120 },
        { canonicalCode: 'DIGER', description: 'Sentetik diğer', amount: 30 },
      ],
    };
    const packageBase = {
      caseId: 'case-1', clientId: 'client-1', packageCode: 'PKG-1', dueDate: fingerprintDueDate('2026-03-01'), paidByLawyer: false,
      items: [
        { itemCode: 'TEBLIGAT_GIDERI', label: 'Sentetik tebligat', suggestedAmount: 100, finalAmount: 110 },
        { itemCode: 'DIGER', label: 'Sentetik diğer', suggestedAmount: 40, finalAmount: 40 },
      ],
    };

    it('elle: aynı içerik aynı özet; kalem sırası özeti değiştirmez', () => {
      const base = manualExpenseRequestFingerprint(manualBase);
      expect(base).toMatch(/^[0-9a-f]{64}$/);
      expect(manualExpenseRequestFingerprint({ ...manualBase, items: [...manualBase.items].reverse() })).toBe(base);
    });

    it('kuruşlu kalemlerde sıra değişse de özet aynıdır (toplam ondalık türetilir; kayan nokta toplamı sıraya bağlıdır)', () => {
      const cents = [0.1, 0.2, 0.3].map((amount, index) => ({ canonicalCode: 'DIGER', description: `Sentetik ${index}`, amount }));
      expect(0.1 + 0.2 + 0.3).not.toBe(0.3 + 0.2 + 0.1);
      expect(manualExpenseRequestFingerprint({ ...manualBase, items: [...cents].reverse() })).toBe(manualExpenseRequestFingerprint({ ...manualBase, items: cents }));
      const lines = cents.map((item) => ({ itemCode: item.canonicalCode, label: item.description, suggestedAmount: item.amount, finalAmount: item.amount }));
      expect(packageExpenseRequestFingerprint({ ...packageBase, items: [...lines].reverse() })).toBe(packageExpenseRequestFingerprint({ ...packageBase, items: lines }));
    });

    it.each([
      ['dosya', { caseId: 'case-2' }],
      ['çözülmüş hedef', { clientId: 'client-2' }],
      ['vade', { dueDate: fingerprintDueDate('2026-03-02') }],
      ['vadesiz', { dueDate: null }],
      ['paidByLawyer', { paidByLawyer: true }],
      ['kalem tutarı', { items: [{ canonicalCode: 'TEBLIGAT_GIDERI', description: 'Sentetik tebligat', amount: 121 }, manualBase.items[1]] }],
      ['kalem açıklaması', { items: [{ canonicalCode: 'TEBLIGAT_GIDERI', description: 'Başka açıklama', amount: 120 }, manualBase.items[1]] }],
      ['kalem kodu', { items: [{ canonicalCode: 'HARC', description: 'Sentetik tebligat', amount: 120 }, manualBase.items[1]] }],
      ['kalem sayısı', { items: [manualBase.items[0]] }],
    ])('elle: %s değişirse özet değişir', (_label, override) => {
      expect(manualExpenseRequestFingerprint({ ...manualBase, ...override })).not.toBe(manualExpenseRequestFingerprint(manualBase));
    });

    it('paket: aynı içerik aynı özet; kalem sırası değiştirmez; paket kodu, etiket, önerilen ve nihai tutar değiştirir', () => {
      const base = packageExpenseRequestFingerprint(packageBase);
      expect(packageExpenseRequestFingerprint({ ...packageBase, items: [...packageBase.items].reverse() })).toBe(base);
      const variants = [
        { packageCode: 'PKG-2' },
        { clientId: 'client-2' },
        { items: [{ ...packageBase.items[0], label: 'Başka etiket' }, packageBase.items[1]] },
        { items: [{ ...packageBase.items[0], suggestedAmount: 101 }, packageBase.items[1]] },
        { items: [{ ...packageBase.items[0], finalAmount: 111 }, packageBase.items[1]] },
        { paidByLawyer: true },
      ];
      for (const override of variants) {
        expect(packageExpenseRequestFingerprint({ ...packageBase, ...override })).not.toBe(base);
      }
    });

    it('yol ayırıcısı: aynı alanlarla elle, paket ve aşama özetleri birbirinden farklıdır; aşama özeti değişmedi', () => {
      const manual = manualExpenseRequestFingerprint(manualBase);
      const pkg = packageExpenseRequestFingerprint(packageBase);
      const stage = stageExpenseRequestFingerprint({ caseId: 'case-1', stageCode: 'SEIZURE', clientId: 'client-1' });
      expect(new Set([manual, pkg, stage]).size).toBe(3);
      // Aşama yolunun bugünkü parmak izi sabittir (geçmiş satırların tekrar kanıtı buna dayanır).
      expect(stage).toBe(createHash('sha256').update(JSON.stringify({ caseId: 'case-1', stageCode: 'SEIZURE', clientId: 'client-1' })).digest('hex'));
      expect(stageExpenseRequestFingerprint({ caseId: 'case-1', stageCode: 'SEIZURE' })).not.toBe(stage);
    });

    it('fingerprintDueDate: boş → null; tarih → ISO; aynı günün farklı yazımı aynı değeri verir', () => {
      expect(fingerprintDueDate(undefined)).toBeNull();
      expect(fingerprintDueDate('')).toBeNull();
      expect(fingerprintDueDate('2026-03-01')).toBe('2026-03-01T00:00:00.000Z');
      expect(fingerprintDueDate('2026-03-01T00:00:00.000Z')).toBe('2026-03-01T00:00:00.000Z');
    });
  });
});
