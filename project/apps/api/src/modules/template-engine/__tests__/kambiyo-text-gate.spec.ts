import { BadRequestException } from '@nestjs/common';
import { assertDraftPenaltyWritten, assertPenaltyHeirsClear, needsPenaltyNote } from '../kambiyo-text-gate';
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
    expect([needsPenaltyNote(ceza, [iki[0]]), needsPenaltyNote(ceza, [kisi('c', 'CIRANTA')])]).toEqual([false, true]);
    // iki keşideci, iki ayrı çek: her biri yalnız kendi çekinin tazminatından sorumludur; ödenmiş çek sayılmaz
    const ikiKesideci = [kesideci, kisi('m', 'KESIDECI')];
    const cekler = [{ drawerName: 'Sentetik k', isBounced: true }, { drawerName: 'Sentetik m', isBounced: true }];
    expect([needsPenaltyNote(ceza, ikiKesideci), needsPenaltyNote(ceza, ikiKesideci, cekler), needsPenaltyNote(ceza, [kesideci, kisi('b', 'CIRANTA')], [{ ...cekler[0] }, { drawerName: 'Sentetik b', isBounced: false }])]).toEqual([false, true, true]);
  });

  it('çekte düzenleyen olarak başka kişi yazılıysa borçlunun rolü onu düzenleyen saymaya yetmez (VB-1)', () => {
    const ceza = [{ type: 'CHECK_PENALTY' }];
    const kisi = (role: string, ek: object = {}) => ({ debtorId: 'k', role, debtor: { name: 'Sentetik Borçlu Ltd. Şti.', ...ek } });
    const baska = { drawerName: 'Dosyada Olmayan Sentetik A.Ş.' };
    for (const role of ['ASIL_BORCLU', 'KESIDECI']) {
      const not = (cek: object, ek?: object) => needsPenaltyNote(ceza, [kisi(role, ek)], [cek]);
      // sırayla: başka ad; aynı ad (yazımı farklı); ad yok; aynı numara, adı farklı yazılmış; başka numara; numarası kayıtlı olmayan aynı ad
      expect([role, not(baska), not({ drawerName: 'SENTETİK BORÇLU LTD ŞTİ' }), not({ drawerName: null }), not({ ...baska, drawerIdentity: '1112223334' }, { vkn: '1112223334' }), not({ drawerName: 'Sentetik Borçlu Ltd. Şti.', drawerIdentity: '9998887776' }, { vkn: '1112223334' }), not({ drawerName: 'Sentetik Borçlu Ltd. Şti.', drawerIdentity: '1112223334' })])
        .toEqual([role, true, false, false, false, true, false]);
      // iki karşılıksız çekten biri başkasınınsa tazminatın o kısmından sorumlu değildir
      expect(needsPenaltyNote(ceza, [kisi(role)], [{ drawerName: 'Sentetik Borçlu Ltd. Şti.', isBounced: true }, { ...baska, isBounced: true }])).toBe(true);
    }
    const aval = { debtorId: 'a', role: 'AVAL', avalForDebtorId: 'k', debtor: { name: 'Sentetik Aval' } };
    expect([needsPenaltyNote(ceza, [kisi('KESIDECI'), aval], [baska]), needsPenaltyNote(ceza, [kisi('KESIDECI'), aval], [{}])]).toEqual([true, false]);
  });

  describe('çeki düzenleyen ölmüşse (VD-1)', () => {
    const ceza = [{ type: 'CHECK_PENALTY' }];
    const tereke = (role: string, ek: object = {}) => ({ debtorId: 't', role, debtor: { type: 'ESTATE', name: 'Sentetik Muris Mirasçıları', deceasedName: 'Sentetik Muris', identityNo: '10000000146', ...ek } });
    const kisi = (debtorId: string, role: string) => ({ debtorId, role, debtor: { type: 'COMPANY', name: `Sentetik ${debtorId}` } });
    const sonuc = (borclular: any[], cek: object, kalem = ceza) => {
      try {
        assertPenaltyHeirsClear(kalem, borclular, [cek]);
      } catch (error) {
        return ((error as BadRequestException).getResponse() as { code: string }).code;
      }
      return needsPenaltyNote(kalem, borclular, [cek]) ? 'CÜMLE' : 'YOK';
    };
    const DURUR = 'CEK_TAZMINATI_MIRASCI_BELIRSIZ';

    it('muris düzenlediyse terekeye karşı takipte cümle yazılmaz; belirsizse belge durur', () => {
      for (const role of ['KESIDECI', 'ASIL_BORCLU']) {
        const tek = (cek: object, ek?: object) => sonuc([tereke(role, ek)], cek);
        expect([role, tek({ drawerName: 'SENTETİK MURİS' }), tek({ drawerName: 'Sentetik Muris', drawerIdentity: '10000000146' }), tek({}), tek({ drawerName: 'Sentetik Muris' }, { deceasedName: null }), tek({ drawerName: 'Sentetik Muris' }, { name: 'Müteveffa Sentetik Muris Terekesi', deceasedName: 'Müteveffa Sentetik Muris' })]).toEqual([role, 'YOK', 'YOK', 'YOK', 'YOK', 'YOK']);
        // ad tutmuyor ve numara karşılaştırılamıyor: muris mi başkası mı belli değil; numara farklıysa başkası olduğu bellidir
        expect([role, tek({ drawerName: 'Sentetik Mürüs' }), tek({ drawerName: 'Başka Sentetik', drawerIdentity: '10000000146' }), tek({ drawerName: 'Başka Sentetik', drawerIdentity: '11111111110' })]).toEqual([role, DURUR, 'YOK', 'CÜMLE']);
      }
    });

    it('cümle murisi ya da mirasçısını sorumluluk dışında gösterecekse belge durur', () => {
      const muris = { drawerName: 'Sentetik Muris' };
      const mirasci = kisi('m', 'MIRASCI');
      expect([sonuc([tereke('KESIDECI'), kisi('c', 'CIRANTA')], muris), sonuc([tereke('ASIL_BORCLU'), kisi('c', 'CIRANTA')], muris), sonuc([tereke('ASIL_BORCLU'), kisi('c', 'CIRANTA')], {}), sonuc([tereke('KESIDECI'), mirasci], muris), sonuc([mirasci], muris), sonuc([mirasci], {})]).toEqual(Array(6).fill(DURUR));
      // avalist: murisin avalisti de sorumludur; ölen avalistin terekesi ciranta ile birlikte cümleye sığmaz
      const aval = (row: object, avalForDebtorId: string) => ({ ...row, role: 'AVAL', avalForDebtorId });
      expect([sonuc([tereke('KESIDECI'), aval(kisi('a', 'AVAL'), 't')], muris), sonuc([kisi('k', 'KESIDECI'), aval(tereke('AVAL'), 'k'), kisi('c', 'CIRANTA')], {})]).toEqual(['YOK', DURUR]);
    });

    it('düzenleyen yaşayan borçluysa ya da tazminat istenmiyorsa durulmaz', () => {
      const kesideci = kisi('k', 'KESIDECI');
      expect([sonuc([kesideci, tereke('CIRANTA')], { drawerName: 'Sentetik k' }), sonuc([kesideci, kisi('m', 'MIRASCI')], {}), sonuc([kisi('m', 'MIRASCI')], { drawerName: 'Sentetik m' }), sonuc([kisi('m', 'MIRASCI')], {}, [{ type: 'PRINCIPAL' }])]).toEqual(['CÜMLE', 'CÜMLE', 'YOK', 'YOK']);
    });
  });

  it('ayrılmış cümlede senedin başlangıcı "vade tarihi" kalır', () => {
    const text = 'senet alacağının icra gideri, vek.ücr. ve vade tarihinden itibaren asıl alacağa işleyecek değişen oranlarda ticari faizi ile tahsili talebidir.';
    expect(withSplitInterestSentence(text, { withInterest: { amount: 100, labels: ['Asıl Alacak'] }, withoutInterest: { amount: 50, labels: ['Masraf'] } }, (n) => `${n} TL`)).toContain(
      '(Asıl Alacak) vade tarihinden itibaren değişen oranlarda ticari faiz işletilmesi talebidir. Kalan 50 TL (Masraf) için faiz istenmemektedir.',
    );
  });
});
