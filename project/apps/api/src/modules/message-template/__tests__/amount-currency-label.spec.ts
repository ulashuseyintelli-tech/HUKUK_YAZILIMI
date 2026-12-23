import { withAmountCurrency } from '../message-template.service';

/** F07 K10 — tutarın yanına sabit "TL" yazan kurulu şablon döviz talebinde talebin para birimini gösterir. */
describe('F07 K10 — şablondaki sabit "TL" etiketi', () => {
  const template = { subject: '{{caseFileNumber}} - {{totalAmount}} TL', body: 'Toplam: {{totalAmount}} TL.\nKalan: {{ remainingAmount }}₺\nTutar: ₺{{totalAmount}}' };

  it('TRY talebinde şablon aynen kalır', () => {
    expect(withAmountCurrency(template, 'TRY')).toBe(template);
  });

  it('döviz talebinde tutar alanlarının etiketi değişir; kayıtlı şablon nesnesi değişmez', () => {
    const before = { ...template };
    expect(withAmountCurrency(template, 'USD')).toEqual({
      subject: '{{caseFileNumber}} - {{totalAmount}} USD', body: 'Toplam: {{totalAmount}} USD.\nKalan: {{ remainingAmount }}USD\nTutar: {{totalAmount}} USD',
    });
    expect(template).toEqual(before);
  });

  it('para birimi alanı kullanan, tutara bitişik olmayan ve başka sözcüğün parçası olan metne dokunulmaz', () => {
    const other = { subject: null, body: '{{remainingAmount}} {{currency}} · {{dueDate}} TL · {{totalAmount}} TLX · 50 TL' };
    expect(withAmountCurrency(other, 'EUR')).toEqual(other);
  });
});
