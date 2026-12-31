import { previousNoticeBlock } from './garnishment-notice-period';
import { ThirdPartyService } from './third-party.service';

/**
 * 89 süreleri tebliğ gününden sayılır (İİK m. 89; K-METIN 3, 31.12.2026). Takvim: 04.01.2027 pazartesi. Değerler sentetiktir.
 */
describe('89 ihbarname süresi tebliğ gününden sayılır', () => {
  const servis = new ThirdPartyService({} as never, {} as never, {} as never, {} as never, {} as never);
  const gun = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const durum = (kayit: object, simdi: string) => {
    jest.useFakeTimers({ now: new Date(simdi) });
    try {
      return servis.getIhbarnameStatus(kayit);
    } finally {
      jest.useRealTimers();
    }
  };
  const BIR = { ihbarname89_1_date: gun('2027-01-04'), ihbarname89_1_status: 'GONDERILDI' };

  it('tebliğ günü yoksa süre başlamaz: aylar geçse de sonraki ihbarname açılmaz, neden yazılır', () => {
    expect(durum(BIR, '2027-06-01T09:00:00Z')).toMatchObject({
      currentStage: '89_1', nextAction: 'ENTER_SERVICE_DAY', daysRemaining: null, canProceed: false,
      message: '89/1 tebliğ günü girilmemiş: süre başlamadı, 89/2 hazırlanamaz.',
    });
    const iki = { ...BIR, ihbarname89_1_served_on: gun('2027-01-11'), ihbarname89_2_date: gun('2027-01-20') };
    expect(durum(iki, '2027-06-01T09:00:00Z')).toMatchObject({ canProceed: false, nextAction: 'ENTER_SERVICE_DAY', message: expect.stringContaining('89/2 tebliğ günü girilmemiş') });
    const uc = { ...iki, ihbarname89_2_served_on: gun('2027-01-25'), ihbarname89_3_date: gun('2027-02-03') };
    expect(durum(uc, '2027-06-01T09:00:00Z')).toMatchObject({ canProceed: false, nextAction: 'ENTER_SERVICE_DAY', message: '89/3 tebliğ günü girilmemiş: süre başlamadı.' });
  });

  it('yedi gün tebliğin ertesi günü başlar, son gün bitmeden dolmaz (Türkiye günü)', () => {
    const kayit = { ...BIR, ihbarname89_1_served_on: gun('2027-01-11') };
    expect(durum(kayit, '2027-01-12T09:00:00Z')).toMatchObject({ nextAction: 'WAIT_RESPONSE', daysRemaining: 6, canProceed: false });
    // 18.01.2027 son gündür; 23.59'a kadar sürer
    expect(durum(kayit, '2027-01-18T20:59:00Z')).toMatchObject({ nextAction: 'WAIT_RESPONSE', daysRemaining: 0, canProceed: false });
    expect(durum(kayit, '2027-01-18T21:01:00Z')).toMatchObject({ nextAction: 'SEND_89_2', canProceed: true });
  });

  it('son gün pazara rastlarsa süre pazartesi biter (İİK m. 19)', () => {
    const kayit = { ...BIR, ihbarname89_1_served_on: gun('2027-01-10') };
    expect(durum(kayit, '2027-01-17T09:00:00Z')).toMatchObject({ nextAction: 'WAIT_RESPONSE' });
    const pazara = { ...BIR, ihbarname89_1_date: gun('2027-01-05'), ihbarname89_1_served_on: gun('2027-01-17') };
    expect(durum(pazara, '2027-01-25T09:00:00Z')).toMatchObject({ nextAction: 'WAIT_RESPONSE' });
    expect(durum(pazara, '2027-01-26T09:00:00Z')).toMatchObject({ nextAction: 'SEND_89_2' });
  });

  it('son gün cumartesiye rastlarsa süre pazartesi biter: 89/2 pazar ya da pazartesi açılmaz (12. HD 2018/5010 K.)', () => {
    const kayit = { ihbarname89_1_date: gun('2026-12-15'), ihbarname89_1_status: 'TEBLIG_EDILDI', ihbarname89_1_served_on: gun('2026-12-19') };
    for (const simdi of ['2026-12-27T09:00:00Z', '2026-12-28T09:00:00Z']) expect(durum(kayit, simdi)).toMatchObject({ nextAction: 'WAIT_RESPONSE', canProceed: false, message: expect.stringContaining('cumartesiye rastlıyor') });
    expect(durum(kayit, '2026-12-29T09:00:00Z')).toMatchObject({ nextAction: 'SEND_89_2', canProceed: true });
  });

  it('önceki ihbarnamenin süresi dolmadan çıkmış görünen aşama uyarır; sonraki adım ve haciz açılmaz (D05-02)', () => {
    // 89/1 tebliği sonradan 13.11 yapıldı: süre 20.11'de biter, 89/2 günü 16.11
    const erken = { ihbarname89_1_date: gun('2026-11-02'), ihbarname89_1_served_on: gun('2026-11-13'), ihbarname89_2_date: gun('2026-11-16'), ihbarname89_2_served_on: gun('2026-11-18') };
    const uyari = { nextAction: null, canProceed: false, daysRemaining: null, message: '89/2 günü (16.11.2026), 89/1 süresi 20.11.2026 günü dolmadan önce. Sonraki adım kapalı; günleri kontrol edin, avukat değerlendirsin.' };
    expect(durum(erken, '2026-12-31T09:00:00Z')).toMatchObject({ currentStage: '89_2', ...uyari });
    const uc = { ...erken, ihbarname89_3_date: gun('2026-12-01'), ihbarname89_3_served_on: gun('2026-12-03') };
    expect(durum(uc, '2026-12-31T09:00:00Z')).toMatchObject({ currentStage: '89_3', ...uyari });
    // Tebliğ günü henüz girilmemiş 89/2 için de aynı uyarı çıkar
    expect(durum({ ...erken, ihbarname89_2_served_on: null }, '2026-12-31T09:00:00Z')).toMatchObject(uyari);
  });

  it('89/3 süresi dolsa da önceki tebliğ günü yoksa haciz başlatılabilir denmez', () => {
    const uc = { ihbarname89_1_date: gun('2026-10-01'), ihbarname89_2_date: gun('2026-10-20'), ihbarname89_2_served_on: gun('2026-10-21'), ihbarname89_3_date: gun('2026-11-10'), ihbarname89_3_served_on: gun('2026-11-11') };
    expect(durum(uc, '2026-12-31T09:00:00Z')).toMatchObject({ nextAction: 'ENTER_SERVICE_DAY', canProceed: false, message: expect.stringContaining('89/1 tebliğ günü girilmemiş') });
  });

  it('ileri tarihli kayıtlı 89/2 günü belgeyi süresi dolmadan açmaz (D05-03)', () => {
    jest.useFakeTimers({ now: new Date('2026-12-31T09:00:00Z') });
    try {
      const kayit = { ihbarname89_1_date: gun('2026-12-28'), ihbarname89_1_served_on: gun('2026-12-29'), ihbarname89_2_date: gun('2027-02-15') };
      expect(previousNoticeBlock(kayit, '89_2')).toMatchObject({ code: 'IHBARNAME_SURESI_DOLMADI' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('cevap süresinden sonra geldiyse ya da tebliğ günü yoksa söylenir (D05-12)', () => {
    const tebligli = { ihbarname89_1_date: gun('2026-11-02'), ihbarname89_1_served_on: gun('2026-11-04') };
    expect(durum({ ...tebligli, responseDate: gun('2026-11-11') }, '2026-12-31T09:00:00Z')).toMatchObject({ currentStage: 'COMPLETED', message: 'Üçüncü şahıstan cevap alındı' });
    // Geç cevap zinciri tamamlamaz (İİK m. 89; D04-Y03)
    expect(durum({ ...tebligli, responseDate: gun('2026-11-12') }, '2026-12-31T09:00:00Z')).toMatchObject({ nextAction: 'SEND_89_2', canProceed: true, message: '89/1 süresi doldu - 89/2 gönderilebilir. Üçüncü kişinin 12.11.2026 günlü cevabı süresinde verilmemiş; cevabı ayrıca değerlendirin.' });
    expect(durum({ ihbarname89_1_date: gun('2026-11-02'), responseDate: gun('2026-11-12') }, '2026-12-31T09:00:00Z').message).toBe('Üçüncü şahıstan cevap alındı. 89/1 tebliğ günü girilmediği için cevabın süresinde olup olmadığı bilinmiyor.');
  });

  it('kayıtlı cevap ihbarnamesizse, ihbarnameden ya da tebliğden önceyse söylenir (D05-Y3)', () => {
    const not = (kayit: object) => durum(kayit, '2026-12-31T09:00:00Z').message;
    const bas = 'Üçüncü şahıstan cevap alındı. ';
    expect(not({ responseDate: gun('2020-01-01') })).toBe(`${bas}Kayıtlı ihbarname yok; kaydı kontrol edin.`);
    const tebligli = { ihbarname89_1_date: gun('2026-12-01'), ihbarname89_1_served_on: gun('2026-12-07') };
    expect(not({ ...tebligli, responseDate: gun('2020-01-01') })).toBe(`${bas}Cevap günü 01.01.2020, 89/1 gününden (01.12.2026) önce; kaydı kontrol edin.`);
    expect(not({ ...tebligli, responseDate: gun('2026-12-03') })).toBe(`${bas}Cevap günü 03.12.2026, 89/1 tebliğ gününden (07.12.2026) önce; kaydı kontrol edin.`);
    expect(not({ ...tebligli, responseDate: gun('2026-12-07') })).toBe('Üçüncü şahıstan cevap alındı');
  });

  it('takvimi onaylanmamış yıl süreye giriyorsa not eklenir (D05-10)', () => {
    const kayit = { ...BIR, ihbarname89_1_served_on: gun('2027-01-11') };
    jest.useFakeTimers({ now: new Date('2027-01-12T09:00:00Z') });
    try {
      expect(servis.getIhbarnameStatus(kayit, [2027]).message).toContain('2027 tatil takvimi henüz onaylanmadı; günler onay bekleyen listeyle hesaplandı.');
      expect(servis.getIhbarnameStatus(kayit, [2026]).message).not.toContain('onaylanmadı');
    } finally {
      jest.useRealTimers();
    }
  });

  it('89/3 süresi on beş gündür; önceki ihbarnamelerin tebliğ günü eksikse 89/3 açılmaz', () => {
    const iki = { ...BIR, ihbarname89_1_served_on: gun('2027-01-11'), ihbarname89_2_date: gun('2027-01-20'), ihbarname89_2_served_on: gun('2027-01-25') };
    expect(durum(iki, '2027-02-02T09:00:00Z')).toMatchObject({ nextAction: 'SEND_89_3', canProceed: true });
    expect(durum({ ...iki, ihbarname89_1_served_on: null }, '2027-02-02T09:00:00Z')).toMatchObject({ canProceed: false, message: expect.stringContaining('89/1 tebliğ günü girilmemiş') });
    const uc = { ...iki, ihbarname89_3_date: gun('2027-02-03'), ihbarname89_3_served_on: gun('2027-02-08') };
    expect(durum(uc, '2027-02-23T09:00:00Z')).toMatchObject({ nextAction: 'WAIT_RESPONSE', daysRemaining: 0 });
    expect(durum(uc, '2027-02-24T09:00:00Z')).toMatchObject({ nextAction: 'COMPLETED', canProceed: false });
  });

  it('geç verilen cevap zinciri durdurmaz; 89/2 gününden önceki cevap 89/2 cevabı sayılmaz (D04-Y03)', () => {
    // 89/1 tebliğ 11.01 → son gün 18.01; 89/2 günü 20.01, tebliğ 25.01 → son gün 01.02
    const bir = { ...BIR, ihbarname89_1_served_on: gun('2027-01-11') };
    const iki = { ...bir, ihbarname89_2_date: gun('2027-01-20'), ihbarname89_2_served_on: gun('2027-01-25') };
    const cevapli = (kayit: object, cevap: string) => durum({ ...kayit, responseDate: gun(cevap) }, '2027-02-02T09:00:00Z');
    expect(cevapli(bir, '2027-01-18')).toMatchObject({ currentStage: 'COMPLETED', canProceed: false });
    expect(cevapli(bir, '2027-01-19')).toMatchObject({ nextAction: 'SEND_89_2', canProceed: true, message: expect.stringContaining('19.01.2027 günlü cevabı süresinde verilmemiş') });
    expect(cevapli(iki, '2027-01-19')).toMatchObject({ nextAction: 'SEND_89_3', canProceed: true });
    for (const suresinde of ['2027-01-15', '2027-01-20', '2027-01-25', '2027-02-01']) expect(cevapli(iki, suresinde)).toMatchObject({ currentStage: 'COMPLETED', canProceed: false });
    expect(cevapli(iki, '2027-02-02')).toMatchObject({ nextAction: 'SEND_89_3', canProceed: true });
    // tebliğ günü bilinmiyorsa cevabın geç olduğu söylenemez
    expect(cevapli({ ...iki, ihbarname89_2_served_on: null }, '2027-01-28')).toMatchObject({ currentStage: 'COMPLETED', canProceed: false });
    expect(cevapli(BIR, '2027-01-28')).toMatchObject({ currentStage: 'COMPLETED', canProceed: false });
  });
});
