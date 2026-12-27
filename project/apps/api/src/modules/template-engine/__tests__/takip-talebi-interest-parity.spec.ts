import { compareInterestClaims, interestDifferenceMessage, type TakipTalebiInterestClaim, type UyapInterestLine } from '../takip-talebi-interest-parity';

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

describe('Karma dosya (soru 53-A): kalem kalem ve para birimiyle karşılaştırılır (soru 23-A)', () => {
  const item = (ref: string, principal: boolean, amount: number, interest: boolean, currency = 'TRY') => ({ ref, label: principal ? 'Asıl Alacak' : 'Masraf', principal, amount, currency, interest });
  const line = (ref: string | undefined, principal: boolean, amount: number, faizli: boolean, extra: object = {}): UyapInterestLine => ({
    ref, principal, amount, currency: 'TRY', interestType: faizli ? 'YASAL' : null, interestRate: faizli ? 24 : null, interestStartDate: faizli ? '2026-02-01' : null, ...extra,
  });
  const base = { demanded: true, itemized: true, type: 'YASAL', rate: 24, startDate: '2026-02-01', currency: 'TRY' };
  const claim = { ...base, principal: 1500, sideTotal: 777.43, items: [item('a', true, 1000, true), item('b', true, 500, false), item('c', false, 777.43, true)] };
  const same = [line('a', true, 1000, true), line('b', true, 500, false), line('c', false, 777.43, true)];
  const fields = (lines: UyapInterestLine[], of: TakipTalebiInterestClaim = claim) => compareInterestClaims(of, lines).map((d) => d.alan);

  it('aynı kalemler faizliyse fark yok; satır sırası önemsizdir', () => {
    expect(fields(same)).toEqual([]);
    expect(fields([...same].reverse())).toEqual([]);
  });
  it('faizsiz asıl alacağa UYAP faiz yazarsa ya da faizli kalemi düşürürse fark', () => {
    expect(fields([same[0], line('b', true, 500, true), same[2]])).toEqual(['faiz bilgisi']);
    expect(fields([line('a', true, 1000, false), same[1], same[2]])).toEqual(['faiz bilgisi']);
    expect(fields([same[0], same[1], line('c', false, 777.43, false)])).toEqual(['yan kalem faizi']);
  });
  it('eşit tutarlı iki kalemden yanlış olanına faiz yazılırsa toplamlar aynı olsa da farktır', () => {
    const equal = { ...base, principal: 200, sideTotal: 0, items: [item('a', true, 100, true), item('b', true, 100, false)] };
    expect(fields([line('a', true, 100, true), line('b', true, 100, false)], equal)).toEqual([]);
    const swapped = compareInterestClaims(equal, [line('a', true, 100, false), line('b', true, 100, true)]);
    expect(swapped.map((d) => [d.alan, d.takipTalebi, d.uyap])).toEqual([
      ['faiz bilgisi', 'Asıl Alacak 100,00 TRY: faiz isteniyor', 'faiz yazılmıyor'], ['faiz bilgisi', 'Asıl Alacak 100,00 TRY: faiz istenmiyor', 'faiz yazılıyor'],
    ]);
    // Bağı olmayan satırda hangisi olduğu bilinemez: tahmin edilmez, durur
    expect(fields([line(undefined, true, 100, false), line(undefined, true, 100, true)], equal)).toEqual(['kalem eşleşmesi']);
    // Tutarı ayırt eden bağsız satır eşlenir; fazlası ve eksiği söylenir
    expect(fields([line(undefined, true, 1000, true), line(undefined, true, 500, false), line(undefined, false, 777.43, true)])).toEqual([]);
    expect(fields([same[0], line('b', true, 250, false), line('d', true, 250, false), same[2]])).toEqual(['kalem tutarı', 'fazla kalem']);
    expect(fields([line('a', true, 1500, true), same[2]])).toEqual(['kalem tutarı', 'eksik kalem']);
  });
  it('toplamı koruyan tutar kayması fark olur', () => {
    expect(fields([line('a', true, 900, true), line('b', true, 600, false), same[2]])).toEqual(['kalem tutarı', 'kalem tutarı']);
  });
  it('yan alacak aynı tutarla başka para biriminde yazılırsa farktır; karma olmayan dosyada da', () => {
    expect(fields([same[0], same[1], line('c', false, 777.43, true, { currency: 'USD' })])).toEqual(['yan alacak para birimi']);
    const plain = { ...claim, itemized: false, principal: 1000, items: [item('a', true, 1000, true), item('c', false, 777.43, false)] };
    expect(fields([same[0], line('c', false, 777.43, false)], plain)).toEqual([]);
    expect(fields([same[0], line('c', false, 777.43, false, { currency: 'USD' })], plain)).toEqual(['yan alacak para birimi']);
    const usd = { ...plain, items: [plain.items[0], item('c', false, 777.43, false, 'USD')] };
    expect(fields([same[0], line('c', false, 777.43, false, { currency: 'USD' })], usd)).toEqual([]);
  });
  it('yan kalemin türü, oranı ve başlangıç günü de karşılaştırılır', () => {
    expect(fields([same[0], same[1], line('c', false, 777.43, true, { interestType: 'AVANS', interestRate: 1, interestStartDate: '2026-01-10' })])).toEqual(['faiz türü', 'faiz oranı', 'faiz başlangıç günü']);
  });
});
