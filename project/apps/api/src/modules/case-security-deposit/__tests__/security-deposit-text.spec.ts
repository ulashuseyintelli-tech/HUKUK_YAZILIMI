import { mentionsSecurityDeposit } from '../security-deposit-text';

/** S25-A: teminattan söz eden para, kişi onaylamadan ödeme sayılmaz. Denetim yalnız onay ister; kuşkuda sorar. */
describe('mentionsSecurityDeposit', () => {
  it.each(['İcra TEMİNATI', 'TEMINAT', 'İcra TEMİNATI'.normalize('NFD'), 'temi\u0307nat', 'teminât yatırıldı', 'depo edilen tehiri icra bedeli', 'Tehir-i icra', 'TEHİRİ İCRA', 'mahkeme veznesine depo edildi',
    'icranın geri bırakılması için depo', 'icranın geri bırakılması', 'depo kararı bedeli', 'T E M İ N A T', 'T.E.M.İ.N.A.T', 'te\u200Bmi\u00ADnat', 'te\u2060minat', 'TEM-İNAT', 'ＤＥＰＯ bedeli', 'D E P O', 'bedel/depo/iade', 'kira depozitosu'])('%s: sorulur', (text) => {
    expect(mentionsSecurityDeposit(undefined, text)).toBe(true);
  });
  it.each(['Havale', 'Eylül taksidi', 'Depo kirası borcu', 'depo-kira bedeli', 'Depolama ücreti', 'sistemin ataması', 'geri ödeme', 'icra dosyası ödemesi', '', null, 777.43])('%s: sorulmaz', (text) => {
    expect(mentionsSecurityDeposit(text)).toBe(false);
  });
  it.each(['tehir', 'geri', 'depo kira '])('%s ardından uzun işaret dizisi denetimi kilitlemez', (kok) => {
    const basla = process.hrtime.bigint();
    mentionsSecurityDeposit(`${kok}${'/'.repeat(200_000)}x`);
    expect(Number(process.hrtime.bigint() - basla) / 1e6).toBeLessThan(2_000);
  });
});
