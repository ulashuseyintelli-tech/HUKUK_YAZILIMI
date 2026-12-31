import { BadRequestException } from '@nestjs/common';
import { assertDraftPenaltyWritten, needsPenaltyNote } from '../kambiyo-text-gate';
import { withSplitInterestSentence } from '../split-interest-sentence';

describe('çek / senet takip talebinin sabit cümlesi', () => {
  it('istenen tazminat taslakta hesaplanamadıysa metin durur; istenmemişse engel yoktur', () => {
    const hata = (items: Array<{ type: string }>, not?: string) => {
      try {
        assertDraftPenaltyWritten(items, not);
        return null;
      } catch (error) {
        return (error as BadRequestException).getResponse() as { code: string; message: string };
      }
    };
    expect(hata([{ type: 'PRINCIPAL' }])).toBeNull();
    expect(hata([{ type: 'PRINCIPAL' }, { type: 'CHECK_PENALTY' }], 'Sentetik neden.')).toBeNull();
    expect(hata([{ type: 'PRINCIPAL' }], 'Sentetik neden.')).toMatchObject({ code: 'CEK_TAZMINATI_KALEMI_YOK', message: expect.stringMatching(/ Sentetik neden\.$/) });
  });

  it('tazminattan sorumlu olmayan borçlu varsa belge bunu yazmalıdır: keşideci ile onun avalisti sorumludur', () => {
    const [kesideci, ciranta] = [{ debtorId: 'k', role: 'KESIDECI' }, { debtorId: 'c', role: 'CIRANTA' }];
    const aval = (avalForDebtorId: string | null) => ({ debtorId: 'a', role: 'AVAL', avalForDebtorId });
    const ceza = [{ type: 'CHECK_PENALTY' }];
    expect([[kesideci], [kesideci, aval('k')], [kesideci, ciranta], [kesideci, aval('c')], [kesideci, aval(null)]].map((borclular) => needsPenaltyNote(ceza, borclular))).toEqual([false, false, true, true, true]);
    expect(needsPenaltyNote([{ type: 'PRINCIPAL' }], [kesideci, ciranta])).toBe(false);
  });

  it('sorumlu olmayan her rol sayılır; düzenleyen önce çekteki kayıttan okunur (D04-Y02)', () => {
    const ceza = [{ type: 'CHECK_PENALTY' }];
    const kisi = (debtorId: string, role: string, name = `Sentetik ${debtorId}`) => ({ debtorId, role, debtor: { name } });
    const kesideci = kisi('k', 'KESIDECI');
    for (const role of ['MUTESELSIL_KEFIL', 'ADI_KEFIL', 'MUSETEREK_BORCLU', 'LEHDAR', 'ASIL_BORCLU', 'MIRASCI']) expect([role, needsPenaltyNote(ceza, [kesideci, kisi('b', role)])]).toEqual([role, true]);
    const iki = [kisi('a', 'ASIL_BORCLU'), kisi('b', 'ASIL_BORCLU')];
    expect([needsPenaltyNote(ceza, iki), needsPenaltyNote(ceza, iki, [{ drawerName: 'Sentetik a' }])]).toEqual([true, true]);
    expect([needsPenaltyNote(ceza, [iki[0]]), needsPenaltyNote(ceza, [kesideci], [{ drawerName: 'Başka yazım' }]), needsPenaltyNote(ceza, [kisi('c', 'CIRANTA')])]).toEqual([false, false, true]);
    // iki keşideci, iki ayrı çek: her biri yalnız kendi çekinin tazminatından sorumludur; ödenmiş çek sayılmaz
    const ikiKesideci = [kesideci, kisi('m', 'KESIDECI')];
    const cekler = [{ drawerName: 'Sentetik k', isBounced: true }, { drawerName: 'Sentetik m', isBounced: true }];
    expect([needsPenaltyNote(ceza, ikiKesideci), needsPenaltyNote(ceza, ikiKesideci, cekler), needsPenaltyNote(ceza, [kesideci, kisi('b', 'CIRANTA')], [{ ...cekler[0] }, { drawerName: 'Sentetik b', isBounced: false }])]).toEqual([false, true, true]);
  });

  it('ayrılmış cümlede senedin başlangıcı "vade tarihi" kalır', () => {
    const text = 'senet alacağının icra gideri, vek.ücr. ve vade tarihinden itibaren asıl alacağa işleyecek değişen oranlarda ticari faizi ile tahsili talebidir.';
    expect(withSplitInterestSentence(text, { withInterest: { amount: 100, labels: ['Asıl Alacak'] }, withoutInterest: { amount: 50, labels: ['Masraf'] } }, (n) => `${n} TL`)).toContain(
      '(Asıl Alacak) vade tarihinden itibaren değişen oranlarda ticari faiz işletilmesi talebidir. Kalan 50 TL (Masraf) için faiz istenmemektedir.',
    );
  });
});
