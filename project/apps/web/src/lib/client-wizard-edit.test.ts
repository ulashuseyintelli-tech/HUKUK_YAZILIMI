import { describe, expect, it } from 'vitest';
import {
  buildWizardClientEditPayload,
  hasClientMaskPattern,
  readWizardClientEditDetail,
  seedWizardClientEditForm,
  wizardClientEditErrorMessage,
} from './client-wizard-edit';

// F08 R03 PR-9 (§3.17) — sihirbaz müvekkil penceresi düzenleme yardımcıları. Değerler sentetiktir.
const detail = {
  id: 'c-1', type: 'PERSON', version: 7, firstName: 'Sentetik', lastName: 'Müvekkil', name: 'Sentetik Müvekkil',
  tckn: '100****46', identityNo: '100****46', phone: '05550000033', email: 'sentetik@example.test',
  address: 'Sentetik Mahallesi 1', city: 'Sentetik İl', canCollect: true, poaNumber: '1',
};

describe('readWizardClientEditDetail', () => {
  it('istenen kaydın gövdesini döndürür (sarmalı ya da düz)', () => {
    expect(readWizardClientEditDetail({ data: { data: detail } }, 'c-1')).toBe(detail);
    expect(readWizardClientEditDetail({ data: detail }, 'c-1')).toBe(detail);
  });
  it.each([
    ['boş yanıt', undefined],
    ['liste gövdesi', { data: { data: [] } }],
    ['başka kayıt', { data: { data: { ...detail, id: 'c-2' } } }],
    ['sürümsüz kayıt', { data: { data: { ...detail, version: undefined } } }],
  ])('%s → düzenleme kurulamaz', (_label, response) => {
    expect(() => readWizardClientEditDetail(response, 'c-1')).toThrow('Müvekkil kaydı okunamadı');
  });
});

describe('seedWizardClientEditForm', () => {
  it('yalnız sunucunun yazdığı alanları taşır; adres ve vekâlet alanı içermez', () => {
    const seed = seedWizardClientEditForm(detail);
    expect(Object.keys(seed).sort()).toEqual(
      ['canCollect', 'canRelease', 'canSettle', 'canWaive', 'companyName', 'email', 'firstName', 'lastName', 'phone', 'taxOffice', 'tckn', 'vkn'],
    );
    expect(seed.tckn).toBe('100****46');
    expect(seed.vkn).toBe('');
  });
  it('kurumda ad ve kimlik yedeği kurum alanlarına düşer', () => {
    const seed = seedWizardClientEditForm({ type: 'COMPANY', name: 'Sentetik A.Ş.', identityNo: '123****90' });
    expect(seed).toMatchObject({ companyName: 'Sentetik A.Ş.', vkn: '123****90', tckn: '' });
  });
});

describe('buildWizardClientEditPayload', () => {
  const seed = seedWizardClientEditForm(detail);
  it('değişiklik yoksa gövde boştur (maskeli kimlik dahil hiçbir alan gitmez)', () => {
    expect(buildWizardClientEditPayload({ ...seed }, seed)).toEqual({ changes: {}, maskedFields: [] });
  });
  it('yalnız değişen alanlar girer', () => {
    const result = buildWizardClientEditPayload({ ...seed, phone: '05550000044', canWaive: true }, seed);
    expect(result).toEqual({ changes: { phone: '05550000044', canWaive: true }, maskedFields: [] });
  });
  it('tam yazılan yeni kimlik gider; yıldız taşıyan değişiklik durdurulur', () => {
    expect(buildWizardClientEditPayload({ ...seed, tckn: '10000000146' }, seed).changes).toEqual({ tckn: '10000000146' });
    const blocked = buildWizardClientEditPayload({ ...seed, tckn: '100****47', email: 'se***@example.test', firstName: 'Yeni' }, seed);
    expect(blocked.maskedFields).toEqual(['tckn', 'email']);
    expect(JSON.stringify(blocked.changes)).not.toMatch(/\*{3,}/);
  });
  it('alanı boşaltmak bir değişikliktir', () => {
    expect(buildWizardClientEditPayload({ ...seed, email: '' }, seed).changes).toEqual({ email: '' });
  });
  it('kimliği boşaltmak birleşik kimlik alanını da boşaltır (eski kimlik geri gelmez)', () => {
    expect(buildWizardClientEditPayload({ ...seed, tckn: '' }, seed).changes).toEqual({ tckn: '', identityNo: '' });
    // Kimlik değişmediyse ya da yeni değer yazıldıysa birleşik alan gövdeye girmez.
    expect(buildWizardClientEditPayload({ ...seed, email: '' }, seed).changes).not.toHaveProperty('identityNo');
    expect(buildWizardClientEditPayload({ ...seed, tckn: '10000000146' }, seed).changes).not.toHaveProperty('identityNo');
  });
});

describe('hasClientMaskPattern / wizardClientEditErrorMessage', () => {
  it('sunucu kuralıyla aynı kalıp: üç ya da daha çok ardışık yıldız', () => {
    expect(hasClientMaskPattern('0555****33')).toBe(true);
    expect(hasClientMaskPattern('a***@example.test')).toBe(true);
    expect(hasClientMaskPattern('05550000033')).toBe(false);
    expect(hasClientMaskPattern('a**b')).toBe(false);
  });
  it('maske reddi ve sürüm çakışması Türkçe metne çevrilir; değer yanıta girmez', () => {
    const masked = wizardClientEditErrorMessage({ status: 400, message: 'Bad Request', body: { reasonCode: 'CLIENT_MASKED_VALUE_REJECTED', fields: ['phone', 'emails[1].value'] } });
    expect(masked).toContain('Maskeli (yıldızlı) değer kaydedilemez (Telefon)');
    expect(wizardClientEditErrorMessage({ status: 409, message: 'Conflict', body: { code: 'CLIENT_VERSION_CONFLICT' } })).toContain('başka bir işlemde değişti');
  });
  it('tanınmayan hatada sunucu mesajı, o da yoksa genel metin', () => {
    expect(wizardClientEditErrorMessage({ status: 409, message: 'Bu kimlik numarasına sahip başka bir müvekkil mevcut', body: { code: 'DUPLICATE_IDENTITY' } })).toBe('Bu kimlik numarasına sahip başka bir müvekkil mevcut');
    expect(wizardClientEditErrorMessage(undefined)).toBe('Güncelleme başarısız');
  });
});
