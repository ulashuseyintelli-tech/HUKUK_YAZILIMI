import { mentionsSecurityDeposit } from '../security-deposit-text';

/** S25-A: teminattan söz eden para, kişi onaylamadan ödeme sayılmaz. Denetim yalnız onay ister; kuşkuda sorar. */
describe('mentionsSecurityDeposit', () => {
  it.each(['İcra TEMİNATI', 'TEMINAT', 'İcra TEMİNATI'.normalize('NFD'), 'temi\u0307nat', 'teminât yatırıldı', 'depo edilen tehiri icra bedeli', 'Tehir-i icra', 'TEHİRİ İCRA', 'mahkeme veznesine depo edildi'])('%s: sorulur', (text) => {
    expect(mentionsSecurityDeposit(undefined, text)).toBe(true);
  });
  it.each(['Havale', 'Eylül taksidi', 'Depo kirası borcu', 'icra dosyası ödemesi', '', null, 777.43])('%s: sorulmaz', (text) => {
    expect(mentionsSecurityDeposit(text)).toBe(false);
  });
});
