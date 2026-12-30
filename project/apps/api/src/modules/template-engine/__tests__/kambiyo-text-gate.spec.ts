import { BadRequestException } from '@nestjs/common';
import { assertCheckPenaltyRecorded, withoutFixedCheckPenalty } from '../kambiyo-text-gate';
import { withSplitInterestSentence } from '../split-interest-sentence';

describe('çek / senet takip talebinin sabit cümlesi', () => {
  it('tazminat kalemi yoksa metin durur; başka türde tazminat varsa ikinci kalem açtırmaz; taslakta nedeni eklenir', () => {
    const hata = (items: Array<{ type: string }>, not?: string) => {
      try {
        assertCheckPenaltyRecorded(items, not);
        return null;
      } catch (error) {
        return (error as BadRequestException).getResponse() as { code: string; message: string };
      }
    };
    expect(hata([{ type: 'PRINCIPAL' }, { type: 'CHECK_PENALTY' }])).toBeNull();
    expect(hata([{ type: 'PRINCIPAL' }])?.code).toBe('CEK_TAZMINATI_KALEMI_YOK');
    expect(hata([{ type: 'PENALTY' }])?.message).toContain('ikinci bir kalem eklemeyin');
    expect(hata([{ type: 'PRINCIPAL' }], 'Sentetik neden.')?.message).toMatch(/ Sentetik neden\.$/);
  });

  it('tazminat ibaresi yalnız kendisi çıkar; faiz cümlesi aynen kalır', () => {
    expect(withoutFixedCheckPenalty('100,00 TL tutarındaki çek alacağının icra gideri, vek.ücr., %10 çek tazminatı{{interestInfo.clause}} ile tahsili')).toBe(
      '100,00 TL tutarındaki çek alacağının icra gideri, vek.ücr.{{interestInfo.clause}} ile tahsili',
    );
  });

  it('ayrılmış cümlede senedin başlangıcı "vade tarihi" kalır', () => {
    const text = 'senet alacağının icra gideri, vek.ücr. ve vade tarihinden itibaren asıl alacağa işleyecek değişen oranlarda ticari faizi ile tahsili talebidir.';
    expect(withSplitInterestSentence(text, { withInterest: { amount: 100, labels: ['Asıl Alacak'] }, withoutInterest: { amount: 50, labels: ['Masraf'] } }, (n) => `${n} TL`)).toContain(
      '(Asıl Alacak) vade tarihinden itibaren değişen oranlarda ticari faiz işletilmesi talebidir. Kalan 50 TL (Masraf) için faiz istenmemektedir.',
    );
  });
});
