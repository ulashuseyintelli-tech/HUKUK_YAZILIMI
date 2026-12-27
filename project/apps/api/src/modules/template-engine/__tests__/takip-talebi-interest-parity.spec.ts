import { compareInterestClaims, interestDifferenceMessage, type UyapInterestLine } from '../takip-talebi-interest-parity';

/** S19 — takip talebi ile UYAP dosyasının faiz karşılaştırması (SAF). Değerler sentetiktir. */
const TALEP = { demanded: true, type: 'YASAL', rate: 24, startDate: '2026-02-01', currency: 'TRY', principal: 1000 };
const SATIR: UyapInterestLine = { principal: true, amount: 1000, currency: 'TRY', interestType: 'YASAL', interestRate: 24, interestStartDate: '2026-02-01' };
const alanlar = (lines: UyapInterestLine[], claim: { demanded?: boolean; startDate?: string | null; principal?: number; rate?: number | null } = {}) =>
  compareInterestClaims({ ...TALEP, ...claim } as never, lines).map((d) => d.alan);

describe('compareInterestClaims', () => {
  it('faiz istenmeyen takip talebi: UYAP satırı da faizsizse fark yok, faiz yazıyorsa durur (soru 6-A)', () => {
    const faizsiz = { ...SATIR, interestType: null, interestRate: null, interestStartDate: null };
    expect(alanlar([faizsiz], { demanded: false, rate: null })).toEqual([]);
    expect(alanlar([SATIR], { demanded: false, rate: null })).toEqual(['faiz bilgisi']);
  });

  it('bütün alanlar aynıysa fark yok; tutar satırlara bölünmüş olabilir', () => {
    expect(alanlar([SATIR])).toEqual([]);
    expect(alanlar([{ ...SATIR, amount: 400.1 }, { ...SATIR, amount: 599.9 }])).toEqual([]);
  });

  it('oran bir tarafta yazılı değilse ya da farklıysa farktır; iki tarafta da yoksa değildir', () => {
    expect(alanlar([{ ...SATIR, interestRate: null }])).toEqual(['faiz oranı']);
    expect(alanlar([SATIR], { rate: null })).toEqual(['faiz oranı']);
    expect(alanlar([{ ...SATIR, interestRate: null }], { rate: null })).toEqual([]);
    expect(alanlar([{ ...SATIR, interestRate: 24.01 }])).toEqual(['faiz oranı']);
    expect(alanlar([{ ...SATIR, interestRate: 0 }])).toEqual(['faiz oranı']);
  });

  it('para birimi farklıysa tutar ayrıca karşılaştırılmaz (kur çevrilmez)', () => {
    expect(alanlar([{ ...SATIR, currency: 'USD' }])).toEqual(['para birimi']);
  });

  it('eksik değer tahmin edilmez: tür ya da gün yoksa farktır; takip tarihi yoksa da farktır', () => {
    expect(alanlar([{ ...SATIR, interestType: null }])).toEqual(['faiz türü']);
    expect(alanlar([{ ...SATIR, interestStartDate: null }])).toEqual(['faiz başlangıç günü']);
    expect(alanlar([SATIR], { startDate: null })).toEqual(['faiz başlangıç günü']);
  });

  it('takip talebinde asıl alacak varken UYAP dosyasında satır yoksa tutar farkıdır; ikisi de boşsa fark yok', () => {
    expect(alanlar([])).toEqual(['faiz uygulanan tutar']);
    expect(alanlar([], { principal: 0 })).toEqual([]);
  });

  it('bilinen tür listesi verilirse listede olmayan tür için kod tahmin edilmez', () => {
    expect(compareInterestClaims({ ...TALEP, type: 'SABIT' }, [{ ...SATIR, interestType: 'SABIT' }], new Set(['YASAL'])).map((d) => d.alan)).toEqual(['faiz türü kodu']);
  });

  it('ileti alanı ve iki değeri söyler, taraf seçmez, kod adı göstermez', () => {
    const message = interestDifferenceMessage(compareInterestClaims(TALEP, [{ ...SATIR, interestType: 'AVANS', interestStartDate: '2026-01-10' }]));
    expect(message).toContain('faiz türü (takip talebi: yasal; UYAP dosyası: avans)');
    expect(message).toContain('faiz başlangıç günü (takip talebi: 01.02.2026; UYAP dosyası: 10.01.2026)');
    expect(message).not.toMatch(/YASAL|AVANS/);
  });
});

describe('Karma dosya (soru 53-A): faizsiz kalem fark değildir, faizli tutarlar aynı olmalıdır (soru 23-A)', () => {
  const claim = { demanded: true, type: 'YASAL', rate: 24, startDate: '2026-02-01', currency: 'TRY', principal: 1500, sideTotal: 777.43, interestAmounts: { principal: 1000, side: 777.43 } };
  const line = (principal: boolean, amount: number, faizli: boolean, extra: object = {}) => ({
    principal, amount, currency: 'TRY', interestType: faizli ? 'YASAL' : null, interestRate: faizli ? 24 : null, interestStartDate: faizli ? '2026-02-01' : null, ...extra,
  });
  const same = [line(true, 1000, true), line(true, 500, false), line(false, 777.43, true)];
  const fields = (lines: Parameters<typeof compareInterestClaims>[1]) => compareInterestClaims(claim, lines).map((d) => d.alan);

  it('aynı kalemler faizliyse fark yok', () => expect(fields(same)).toEqual([]));
  it('faizsiz asıl alacağa UYAP faiz yazarsa ya da faizli kalemi düşürürse fark', () => {
    expect(fields([same[0], line(true, 500, true), same[2]])).toEqual(['faiz bilgisi']);
    expect(fields([line(true, 1000, false), same[1], same[2]])).toEqual(['faiz bilgisi']);
    expect(fields([same[0], same[1], line(false, 777.43, false)])).toEqual(['yan kalem faizi']);
  });
  it('yan kalemin türü, oranı ve başlangıç günü de karşılaştırılır', () => {
    expect(fields([same[0], same[1], line(false, 777.43, true, { interestType: 'AVANS', interestRate: 1, interestStartDate: '2026-01-10' })])).toEqual(['faiz türü', 'faiz oranı', 'faiz başlangıç günü']);
  });
});
