import { parseTtk1530Terms } from '../../calc-prep/ttk1530-terms';
import { balance, principal, rate } from './r06f-balance.fixture';

// TTK_1530-04 / -05: geç ödeme faizi yalnız koşulları kayıtlıysa ve kanunun izin verdiği günden işler. Tutarlar sentetiktir.
const TERMS = { commercialEnterprises: true, creditorPerformed: true, subject: 'MAL', basis: 'FATURA', basisDate: '2025-01-05', sourceReference: 'Sentetik fatura 7' };
const RATES = [rate('t1', '2024-01-01', null, 36.5, 'TTK_1530'), rate('a1', '2024-01-01', null, 20, 'COMMERCIAL_AVANS_3095_2_2')];
const run = (start: string, terms: unknown) =>
  balance({ items: [principal('p1', 10_000, start, { interestTypeCode: 'TTK_1530', ttk1530Terms: terms })], rates: RATES, caseRow: { caseDate: new Date(`${start}T00:00:00.000Z`) } }, '2025-03-07');
const messages = (r: Awaited<ReturnType<typeof run>>) => (r.diagnostics.perCurrency as Array<{ message?: string }>).map((d) => d.message ?? '').join(' ');

describe('TTK m.1530 koşul kaydı', () => {
  it('koşul kaydı yoksa hesap durur ve ne yapılacağını yazar', async () => {
    const result = await run('2025-02-05', null);
    expect(result.currencyResults[0].result).toBeNull();
    expect(result.unsimulatedPrincipals).toEqual([expect.objectContaining({ amount: 10_000, reasonCode: 'TTK1530_TERMS_MISSING' })]);
    expect(messages(result)).toContain('Koşulları yazın ya da başka bir faiz türü seçin');
  });

  it.each([
    ['FATURA', '2025-01-05', '2025-02-04', '2025-02-05'],
    ['TESLIM', '2025-01-05', '2025-02-04', '2025-02-05'],
    ['KABUL', '2025-01-05', '2025-02-04', '2025-02-05'],
    ['ODEME_SURESI', '2025-01-31', '2025-01-31', '2025-02-01'],
  ])('%s %s: %s gününden başlatılırsa durur, %s gününden hesaplanır', async (basis, basisDate, early, first) => {
    const terms = { ...TERMS, basis, basisDate };
    const stopped = await run(early, terms);
    expect(stopped.currencyResults[0].result).toBeNull();
    expect(stopped.unsimulatedPrincipals?.[0].reasonCode).toBe('TTK1530_START_TOO_EARLY');
    expect(messages(stopped)).toContain(`en erken ${first.split('-').reverse().join('.')}`);
    const days = (Date.parse('2025-03-07') - Date.parse(first)) / 86_400_000;
    expect((await run(first, terms)).currencyResults[0].result!.totalInterest).toBe(days * 10);
  });

  it('mal tedarikinde nitelik uyarısı yazılmaz; hizmet ve eser sözleşmesinde uyarı sürer', async () => {
    const codes = async (subject: string) => (await run('2025-02-05', { ...TERMS, subject })).currencyResults[0].result!.policyWarnings.map((w) => w.code);
    expect(await codes('MAL')).toEqual([]);
    expect([await codes('HIZMET'), await codes('ESER')]).toEqual([['TTK_1530_NATURE_UNCONFIRMED'], ['TTK_1530_NATURE_UNCONFIRMED']]);
  });

  it.each([
    [{ commercialEnterprises: false }, 'ticari işletme'],
    [{ creditorPerformed: false }, 'kendi borcunu yerine getirdiğini'],
    [{ subject: 'KIRA' }, 'mal, hizmet ya da eser'],
    [{ basis: 'IHTAR' }, 'dayandığı gün'],
    [{ basisDate: '2025-02-30' }, 'geçerli bir gün değil'],
    [{ sourceReference: ' ' }, 'Yazılı kaynak'],
  ])('eksik koşul kaydedilmez: %j', (patch, text) => {
    expect(() => parseTtk1530Terms({ ...TERMS, ...patch })).toThrow(text);
  });

  // m.1530/5: sözleşmedeki süre kural olarak en çok altmış gündür
  it('altmış günü aşan ödeme süresi istisna koşulları beyan edilmeden kaydedilmez', () => {
    const term = (termCountedFrom: string, extra = {}) => parseTtk1530Terms({ ...TERMS, basis: 'ODEME_SURESI', basisDate: '2025-03-01', termCountedFrom, ...extra });
    expect(term('2024-12-31')).toMatchObject({ termCountedFrom: '2024-12-31' });
    expect(() => term('2024-12-30')).toThrow(/Ödeme süresi 61 gün.*KOBİ ya da tarım \/ hayvan üreticisiyse veya borçlu büyük ölçekli işletmeyse hiç kabul etmez/);
    expect(term('2024-12-30', { longerTermConfirmed: true })).toMatchObject({ longerTermConfirmed: true });
    expect(term('2024-12-31', { longerTermConfirmed: true })).not.toHaveProperty('longerTermConfirmed');
    expect(() => term('2025-03-02')).toThrow('sonra olamaz');
    expect(parseTtk1530Terms({ ...TERMS, termCountedFrom: '2020-01-01' })).not.toHaveProperty('termCountedFrom');
  });

  it('sürenin sayıldığı gün yazılmamışsa ya da istisna uygulanmışsa uyarır; altmış gün içinde uyarmaz', async () => {
    const warned = async (extra: object) => (await run('2025-03-02', { ...TERMS, basis: 'ODEME_SURESI', basisDate: '2025-03-01', ...extra })).currencyResults[0].result!.policyWarnings.map((w) => w.message).join();
    expect(await warned({})).toContain('altmış günlük sınır (TTK m.1530/5) denetlenemedi');
    expect(await warned({ termCountedFrom: '2024-12-30', longerTermConfirmed: true })).toContain('Ödeme süresi 61 gün');
    expect(await warned({ termCountedFrom: '2024-12-31' })).toBe('');
  });
});
