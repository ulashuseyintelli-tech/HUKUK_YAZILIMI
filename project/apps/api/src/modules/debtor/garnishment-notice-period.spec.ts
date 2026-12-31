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

  it('89/3 süresi on beş gündür; önceki ihbarnamelerin tebliğ günü eksikse 89/3 açılmaz', () => {
    const iki = { ...BIR, ihbarname89_1_served_on: gun('2027-01-11'), ihbarname89_2_date: gun('2027-01-20'), ihbarname89_2_served_on: gun('2027-01-25') };
    expect(durum(iki, '2027-02-02T09:00:00Z')).toMatchObject({ nextAction: 'SEND_89_3', canProceed: true });
    expect(durum({ ...iki, ihbarname89_1_served_on: null }, '2027-02-02T09:00:00Z')).toMatchObject({ canProceed: false, message: expect.stringContaining('89/1 tebliğ günü girilmemiş') });
    const uc = { ...iki, ihbarname89_3_date: gun('2027-02-03'), ihbarname89_3_served_on: gun('2027-02-08') };
    expect(durum(uc, '2027-02-23T09:00:00Z')).toMatchObject({ nextAction: 'WAIT_RESPONSE', daysRemaining: 0 });
    expect(durum(uc, '2027-02-24T09:00:00Z')).toMatchObject({ nextAction: 'COMPLETED', canProceed: false });
  });
});
