import { kambiyoInterestTextConflicts, withoutFixedCheckPenalty } from '../kambiyo-text-gate';
import { withSplitInterestSentence } from '../split-interest-sentence';

describe('çek / senet takip talebinin sabit cümlesi', () => {
  const TAKIP = '2026-02-01';
  const VADE = '2026-01-15';
  const senet = { kind: 'KAMBIYO_SENET' as const, type: 'TICARI', filingDay: TAKIP, maturityDays: [VADE], items: [{ interestType: 'TICARI', startDay: VADE }] };
  const cek = { kind: 'KAMBIYO_CEK' as const, type: 'TICARI', filingDay: TAKIP, maturityDays: [null], items: [{ interestType: 'TICARI', startDay: null }] };

  it('kayıt cümleyle aynı türü ve başlangıcı söylüyorsa çelişki yoktur', () => {
    expect(kambiyoInterestTextConflicts(senet)).toBe(false);
    expect(kambiyoInterestTextConflicts(cek)).toBe(false);
    expect(kambiyoInterestTextConflicts({ ...cek, items: [{ interestType: null, interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2', startDay: null }] })).toBe(false);
    expect(kambiyoInterestTextConflicts({ ...cek, items: [] })).toBe(false);
  });

  it.each([
    ['dosyanın faiz türü ticari değil', { ...senet, type: 'YASAL' }],
    ['kalemin faiz türü ticari değil', { ...cek, items: [{ interestType: 'AVANS', startDay: null }] }],
    ['kalemin faizi yalnız ayrıntılı kodla yazılı ve ticari değil', { ...cek, items: [{ interestType: null, interestTypeCode: 'LEGAL_3095', startDay: null }] }],
    ['ayrıntılı kod geç ödeme faizi', { ...cek, items: [{ interestType: null, interestTypeCode: 'TTK_1530', startDay: null }] }],
    ['senette kayıtlı başlangıç vade değil', { ...senet, items: [{ interestType: 'TICARI', startDay: TAKIP }] }],
    ['senette başlangıç yazılmamış (öteki biçimler takip tarihini yazar)', { ...senet, items: [{ interestType: 'TICARI', startDay: null }] }],
    ['senedin vadesi yok', { ...senet, maturityDays: [null] }],
    ['senet kaydı yok', { ...senet, maturityDays: [] }],
    ['vadeleri farklı iki senet', { ...senet, maturityDays: [VADE, '2026-01-20'] }],
    ['çekte kayıtlı başlangıç takip tarihi değil', { ...cek, items: [{ interestType: 'TICARI', startDay: VADE }] }],
    ['takip tarihi kayıtlı değil', { ...cek, filingDay: null }],
  ])('%s: çelişki', (_ad, input) => {
    expect(kambiyoInterestTextConflicts(input)).toBe(true);
  });

  it('tazminat ibaresi yalnız kendisi çıkar; faiz cümlesi aynen kalır', () => {
    expect(withoutFixedCheckPenalty('100,00 TL tutarındaki çek alacağının icra gideri, vek.ücr., %10 çek tazminatı ve takip tarihinden itibaren ticari faizi ile tahsili')).toBe(
      '100,00 TL tutarındaki çek alacağının icra gideri, vek.ücr. ve takip tarihinden itibaren ticari faizi ile tahsili',
    );
  });

  it('ayrılmış cümlede senedin başlangıcı "vade tarihi" kalır', () => {
    const text = 'senet alacağının icra gideri, vek.ücr. ve vade tarihinden itibaren asıl alacağa işleyecek değişen oranlarda ticari faizi ile tahsili talebidir.';
    expect(withSplitInterestSentence(text, { withInterest: { amount: 100, labels: ['Asıl Alacak'] }, withoutInterest: { amount: 50, labels: ['Masraf'] } }, (n) => `${n} TL`)).toContain(
      '(Asıl Alacak) vade tarihinden itibaren değişen oranlarda ticari faiz işletilmesi talebidir. Kalan 50 TL (Masraf) için faiz istenmemektedir.',
    );
  });
});
