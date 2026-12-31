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
