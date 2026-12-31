/**
 * PR-N3-pure — OCR enstrüman → CaseInstrument / bağlı ClaimItem SAF dönüşüm birim testi.
 * Kararlar: docs/case-instrument-canonical-design.md
 *   D4 (enum eşleme, FATURA/DIGER→null) · K2 (CEK→presentment, SENET/BONO/POLICE→maturity) ·
 *   Corollary-2 (currency korunur, sessiz TRY-default yok) · K1 (instrumentId bağ) ·
 *   INVARIANT (CaseInstrument zorunlulukları gevşemez; eksikse sessiz create YOK → null).
 */

import 'reflect-metadata';
import { InstrumentType, ClaimItemType } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  mapOcrInstrumentTypeToCaseInstrumentType,
  resolveCaseInstrumentType,
  caseInstrumentRejectionReason,
  buildCaseInstrumentData,
  buildEndorsersJson,
  buildInstrumentPrincipalClaimItemData,
} from '../ocr-instrument-to-case-instrument.mapper';
import { CaseInstrumentInputDto, CreateCaseDto, DueDto, OcrInstrumentInputType, Currency } from '../dto/case.dto';

const input = (over: Partial<CaseInstrumentInputDto>): CaseInstrumentInputDto =>
  ({
    type: OcrInstrumentInputType.CEK,
    amount: 1000,
    issueDate: '2026-01-10',
    documentNo: 'CK-1',
    currency: Currency.TRY,
    ...over,
  } as CaseInstrumentInputDto);

describe('Z-3 — evrak günü: /case-instruments ile aynı kural', () => {
  const BAD = ['2026', '2026-01', '20260115', '2026-W03', '2026-015', '2026-02-30', '12026-01-01', '1', ''];
  const errors = (type: new () => object, field: string, value: unknown) =>
    validateSync(plainToInstance(type, { [field]: value })).filter((error) => error.property === field).length;

  it.each<[string, new () => object, string]>([
    ['düzenleme günü', CaseInstrumentInputDto, 'issueDate'], ['vade', CaseInstrumentInputDto, 'dueDate'], ['ibraz günü', CaseInstrumentInputDto, 'presentmentDate'],
    ['karşılıksız günü', CaseInstrumentInputDto, 'bounceDate'], ['alacak kaleminin vadesi', DueDto, 'dueDate'], ['faiz başlangıcı', DueDto, 'interestStartDate'],
    ['takip günü', CreateCaseDto, 'startDate'],
  ])('%s: eksik ya da olmayan gün reddedilir, tam gün geçer', (_ad, type, field) => {
    const body = (value: string) => (field === 'bounceDate' ? { isBounced: true, bounceDate: value } : { [field]: value });
    const refused = (value: string) => validateSync(plainToInstance(type, body(value))).some((error) => error.property === field);
    expect(BAD.filter((value) => !refused(value))).toEqual([]);
    for (const day of ['2026-01-15', '2026-01-15T00:00:00.000Z', '2026-01-15T10:00:00+03:00']) expect([day, refused(day)]).toEqual([day, false]);
    expect(errors(type, field, 20260115)).toBe(1);
  });

  it('saatli gün Türkiye takvimindeki güne yazılır (evrak ve bağlı alacak kalemi)', () => {
    const late = input({ type: OcrInstrumentInputType.SENET, issueDate: '2026-01-01T23:30:00Z', dueDate: '2026-01-31T21:00:00Z' });
    const day = (value: unknown) => (value as Date).toISOString();
    const data = buildCaseInstrumentData('t', 'c', late, InstrumentType.SENET);
    expect([day(data.issueDate), day(data.maturityDate)]).toEqual(['2026-01-02T00:00:00.000Z', '2026-02-01T00:00:00.000Z']);
    expect(day(buildInstrumentPrincipalClaimItemData('t', 'c', 'i', late).dueDate)).toBe('2026-02-01T00:00:00.000Z');
    const bounced = buildCaseInstrumentData('t', 'c', input({ isBounced: true, bounceDate: '2026-01-01T23:30:00Z' }), InstrumentType.CEK);
    expect(day(bounced.bounceDate)).toBe('2026-01-02T00:00:00.000Z');
  });
});

describe('mapOcrInstrumentTypeToCaseInstrumentType (D4)', () => {
  const expected: Array<[OcrInstrumentInputType, InstrumentType | null]> = [
    [OcrInstrumentInputType.CEK, InstrumentType.CEK],
    [OcrInstrumentInputType.SENET, InstrumentType.SENET],
    [OcrInstrumentInputType.POLICE, InstrumentType.POLICE],
    [OcrInstrumentInputType.FATURA, null],
    [OcrInstrumentInputType.DIGER, null],
  ];

  it.each(expected)('%s → %s', (ocrType, caseType) => {
    expect(mapOcrInstrumentTypeToCaseInstrumentType(ocrType)).toBe(caseType);
  });

  it('tüm OcrInstrumentInputType eşlemede tanımlı (exhaustive)', () => {
    for (const t of Object.values(OcrInstrumentInputType)) {
      expect(() => mapOcrInstrumentTypeToCaseInstrumentType(t)).not.toThrow();
    }
    expect(expected).toHaveLength(Object.values(OcrInstrumentInputType).length);
  });
});

describe('resolveCaseInstrumentType — INVARIANT (eksikse sessiz create yok)', () => {
  it('tam kambiyo → kanonik tür döner', () => {
    expect(resolveCaseInstrumentType(input({ type: OcrInstrumentInputType.CEK }))).toBe(InstrumentType.CEK);
    expect(resolveCaseInstrumentType(input({ type: OcrInstrumentInputType.SENET }))).toBe(InstrumentType.SENET);
    expect(resolveCaseInstrumentType(input({ type: OcrInstrumentInputType.POLICE }))).toBe(InstrumentType.POLICE);
  });

  it('FATURA/DIGER → null (kambiyo değil)', () => {
    expect(resolveCaseInstrumentType(input({ type: OcrInstrumentInputType.FATURA }))).toBeNull();
    expect(resolveCaseInstrumentType(input({ type: OcrInstrumentInputType.DIGER }))).toBeNull();
  });

  it('documentNo eksik/boş/boşluk → null (serialNo şart)', () => {
    expect(resolveCaseInstrumentType(input({ documentNo: undefined }))).toBeNull();
    expect(resolveCaseInstrumentType(input({ documentNo: '' }))).toBeNull();
    expect(resolveCaseInstrumentType(input({ documentNo: '   ' }))).toBeNull();
  });

  it('amount eksik/0/negatif → null', () => {
    expect(resolveCaseInstrumentType(input({ amount: undefined }))).toBeNull();
    expect(resolveCaseInstrumentType(input({ amount: 0 }))).toBeNull();
    expect(resolveCaseInstrumentType(input({ amount: -5 }))).toBeNull();
  });

  it('currency eksik → null (sessiz TRY yok)', () => {
    expect(resolveCaseInstrumentType(input({ currency: undefined }))).toBeNull();
  });

  it('issueDate eksik → null (şema-zorunlu)', () => {
    expect(resolveCaseInstrumentType(input({ issueDate: undefined }))).toBeNull();
  });
});

describe('caseInstrumentRejectionReason — dosya açılışı kabul reddinin gerekçesi (tek kural kaynağı)', () => {
  it.each([
    ['tam kambiyo', {}, null],
    ['FATURA', { type: OcrInstrumentInputType.FATURA }, 'NOT_KAMBIYO'],
    ['DIGER', { type: OcrInstrumentInputType.DIGER }, 'NOT_KAMBIYO'],
    ['documentNo boşluk', { documentNo: '   ' }, 'DOCUMENT_NO_MISSING'],
    ['amount 0', { amount: 0 }, 'AMOUNT_NOT_POSITIVE'],
    ['amount negatif', { amount: -1 }, 'AMOUNT_NOT_POSITIVE'],
    ['currency yok', { currency: undefined }, 'CURRENCY_MISSING'],
    ['issueDate yok', { issueDate: undefined }, 'ISSUE_DATE_MISSING'],
  ])('%s → %s', (_l, over, reason) => {
    expect(caseInstrumentRejectionReason(input(over as any))).toBe(reason);
  });

  it('gerekçe ile üretim kararı AYRIŞAMAZ: gerekçe null ⇔ resolveCaseInstrumentType null değil', () => {
    const variants: Partial<CaseInstrumentInputDto>[] = [
      {},
      ...Object.values(OcrInstrumentInputType).map((type) => ({ type })),
      { documentNo: '' },
      { amount: 0 },
      { currency: undefined },
      { issueDate: undefined },
    ];
    for (const v of variants) {
      const i = input(v as any);
      expect(caseInstrumentRejectionReason(i) === null).toBe(resolveCaseInstrumentType(i) !== null);
    }
  });
});

describe('buildCaseInstrumentData', () => {
  it('alanları + tenant/case eşler; documentNo→serialNo, branchName→bankBranch', () => {
    const data = buildCaseInstrumentData(
      't1',
      'c1',
      input({ documentNo: 'CK-1', bankName: 'X Bank', branchName: 'Kadıköy', drawerName: 'Ali', payeeName: 'Veli' }),
      InstrumentType.CEK,
    );
    expect(data.tenantId).toBe('t1');
    expect(data.caseId).toBe('c1');
    expect(data.instrumentType).toBe(InstrumentType.CEK);
    expect(data.serialNo).toBe('CK-1');
    expect(data.bankName).toBe('X Bank');
    expect(data.bankBranch).toBe('Kadıköy');
    expect(data.drawerName).toBe('Ali');
    expect(data.payeeName).toBe('Veli');
    expect(data.amount).toBe(1000);
    expect(data.issueDate).toEqual(new Date('2026-01-10'));
  });

  // S41: çekin ibraz günü vadeden kopyalanmaz; yalnız ayrı alandan ve dayanağıyla yazılır
  const dayanak = 'Çekin arkasındaki banka şerhi (sentetik)';
  it('S41: çekte dueDate ibraz günü sayılmaz; gün boş kalır, vade de yazılmaz', () => {
    const cek = input({ type: OcrInstrumentInputType.CEK, dueDate: '2026-03-01' });
    const data = buildCaseInstrumentData('t1', 'c1', cek, InstrumentType.CEK);
    expect([data.presentmentDate, data.presentmentDateSource, data.maturityDate]).toEqual([null, null, null]);
    expect(buildInstrumentPrincipalClaimItemData('t1', 'c1', 'i1', cek).dueDate).toBeNull();
    // İleri tarihli vade ibraz günü olmadığı için açılışı da durdurmaz
    expect(caseInstrumentRejectionReason(input({ type: OcrInstrumentInputType.CEK, dueDate: '2099-01-01' }), '2026-03-01')).toBeNull();
  });

  it('S41: dayanağıyla yazılan ibraz günü kayda ve kaleme geçer', () => {
    const cek = input({ type: OcrInstrumentInputType.CEK, presentmentDate: '2026-03-01', presentmentSource: ` ${dayanak} ` });
    const data = buildCaseInstrumentData('t1', 'c1', cek, InstrumentType.CEK);
    expect([data.presentmentDate, data.presentmentDateSource, data.maturityDate]).toEqual([new Date('2026-03-01'), dayanak, null]);
    expect(buildInstrumentPrincipalClaimItemData('t1', 'c1', 'i1', cek).dueDate).toEqual(new Date('2026-03-01'));
  });

  it('S41: dayanaksız, geçersiz, ileri ya da çek olmayan kayda yazılmış ibraz günü kabul edilmez', () => {
    const at = (extra: Record<string, unknown>) => caseInstrumentRejectionReason(input({ type: OcrInstrumentInputType.CEK, ...extra } as any), '2026-03-01');
    expect(at({ presentmentDate: '2026-03-01' })).toBe('PRESENTMENT_SOURCE_MISSING');
    expect(at({ presentmentDate: '2026-03-01', presentmentSource: ' a ' })).toBe('PRESENTMENT_SOURCE_MISSING');
    expect(at({ presentmentSource: dayanak })).toBe('PRESENTMENT_DAY_MISSING');
    expect(at({ presentmentDate: '2026-03-02', presentmentSource: dayanak })).toBe('PRESENTMENT_DAY_IN_FUTURE');
    expect(at({ presentmentDate: '2026-03-01', presentmentSource: dayanak })).toBeNull();
    expect(at({ type: OcrInstrumentInputType.SENET, presentmentDate: '2026-03-01', presentmentSource: dayanak })).toBe('PRESENTMENT_ONLY_FOR_CHECK');
    expect(at({ type: OcrInstrumentInputType.SENET, dueDate: '2026-03-02' })).toBeNull();
  });

  it('ibraz günü saatli ya da olağan dışı yazılsa da Türkiye takvimindeki gün denetlenir ve o gün yazılır', () => {
    const cek = (presentmentDate: string) => input({ type: OcrInstrumentInputType.CEK, presentmentDate, presentmentSource: dayanak });
    for (const ileri of ['2026-03-01T23:30:00-05:00', '2026-03-01T22:30:00.000Z']) expect([ileri, caseInstrumentRejectionReason(cek(ileri), '2026-03-01')]).toEqual([ileri, 'PRESENTMENT_DAY_IN_FUTURE']);
    for (const olmayan of ['2026-02-30', '+2099-01-01']) expect([olmayan, caseInstrumentRejectionReason(cek(olmayan), '2026-03-01')]).toEqual([olmayan, 'PRESENTMENT_DAY_INVALID']);
    expect(caseInstrumentRejectionReason(cek('2026-02-28T22:30:00.000Z'), '2026-03-01')).toBeNull();
    expect(buildCaseInstrumentData('t1', 'c1', cek('2026-02-28T22:30:00.000Z'), InstrumentType.CEK).presentmentDate).toEqual(new Date('2026-03-01'));
  });

  it('K2 tarih: SENET → maturityDate (presentmentDate null)', () => {
    const data = buildCaseInstrumentData('t1', 'c1', input({ type: OcrInstrumentInputType.SENET, dueDate: '2026-03-01' }), InstrumentType.SENET);
    expect(data.maturityDate).toEqual(new Date('2026-03-01'));
    expect(data.presentmentDate).toBeNull();
  });

  it('K2 tarih: POLICE → maturityDate (CEK-dışı)', () => {
    const data = buildCaseInstrumentData('t1', 'c1', input({ type: OcrInstrumentInputType.POLICE, dueDate: '2026-04-01' }), InstrumentType.POLICE);
    expect(data.maturityDate).toEqual(new Date('2026-04-01'));
    expect(data.presentmentDate).toBeNull();
  });

  it('Corollary-2: currency KORUNUR (sessiz TRY-default YOK)', () => {
    expect(buildCaseInstrumentData('t1', 'c1', input({ currency: Currency.USD }), InstrumentType.CEK).currency).toBe('USD');
    expect(buildCaseInstrumentData('t1', 'c1', input({ currency: Currency.TRY }), InstrumentType.CEK).currency).toBe('TRY');
  });

  it('dueDate yoksa iki tarih de null', () => {
    const data = buildCaseInstrumentData('t1', 'c1', input({ dueDate: undefined }), InstrumentType.CEK);
    expect(data.maturityDate).toBeNull();
    expect(data.presentmentDate).toBeNull();
  });
});

describe('buildEndorsersJson (Faz 1 — InstrumentChain endorsers; A1-d HOLD: nodes-only)', () => {
  it('endorsementNames yoksa undefined (endorsers YAZILMAZ → davranış-nötr)', () => {
    expect(buildEndorsersJson(input({ drawerName: 'Ali' }))).toBeUndefined();
    expect(buildEndorsersJson(input({ endorsementNames: [] }))).toBeUndefined();
    expect(buildEndorsersJson(input({ endorsementNames: ['  '] }))).toBeUndefined();
  });

  it('ciranta varsa DRAWER(0) + ENDORSER(null) nodes; endorsements=[] (sıra yok)', () => {
    const chain = buildEndorsersJson(
      input({ drawerName: 'Ali Veli', endorsementNames: ['Borç A.Ş.', 'Mehmet'] }),
    )!;
    expect(chain.endorsements).toEqual([]);
    const drawer = chain.nodes.find((n) => n.role === 'DRAWER')!;
    expect(drawer.position).toBe(0);
    expect(drawer.party.name).toBe('Ali Veli');
    const endorsers = chain.nodes.filter((n) => n.role === 'ENDORSER');
    expect(endorsers.map((n) => n.party.name)).toEqual(['Borç A.Ş.', 'Mehmet']);
    expect(endorsers.every((n) => n.position === null)).toBe(true); // A1-d HOLD
  });

  it('PAYEE node ASLA üretilmez (payee OCR güvenilmez; #296 park)', () => {
    const chain = buildEndorsersJson(
      input({ drawerName: 'Ali', payeeName: 'Veli', endorsementNames: ['Mehmet'] }),
    )!;
    expect(chain.nodes.some((n) => (n.role as string) === 'PAYEE')).toBe(false);
    expect(chain.nodes.some((n) => n.party.name === 'Veli')).toBe(false);
  });

  it('köken=OCR + confidence taşır; geçerli VKN kalır, geçersiz kimlik düşer', () => {
    const valid = buildEndorsersJson(
      input({ drawerName: 'Borç A.Ş.', drawerIdentityNo: '3961146289', endorsementNames: ['Mehmet'] }),
    )!;
    const drawer = valid.nodes.find((n) => n.role === 'DRAWER')!;
    expect(drawer.party.identityNo).toBe('3961146289'); // geçerli VKN korunur
    expect(drawer.party.type).toBe('COMPANY');
    expect(drawer.provenance.source).toBe('OCR');
    expect(typeof drawer.provenance.confidence).toBe('number');
    const bad = buildEndorsersJson(
      input({ drawerName: 'Ali', drawerIdentityNo: '123', endorsementNames: ['M'] }),
    )!;
    expect(bad.nodes.find((n) => n.role === 'DRAWER')!.party.identityNo).toBeUndefined();
  });

  it('buildCaseInstrumentData: ciranta yoksa endorsers alanı YOK; varsa JSON yazılır', () => {
    const empty = buildCaseInstrumentData('t1', 'c1', input({ drawerName: 'Ali' }), InstrumentType.CEK);
    expect((empty as { endorsers?: unknown }).endorsers).toBeUndefined();
    const filled = buildCaseInstrumentData(
      't1',
      'c1',
      input({ drawerName: 'Ali', endorsementNames: ['Mehmet'] }),
      InstrumentType.CEK,
    );
    expect(
      (filled as { endorsers?: { nodes: Array<{ role: string }> } }).endorsers?.nodes.some(
        (n) => n.role === 'ENDORSER',
      ),
    ).toBe(true);
  });
});

describe("D-INV-4 (OCR güvenlik ağı): payeeName chain NODE'a dönüşmez; OCR aday-only", () => {
  it('payeeName VARSA bile PAYEE-rol node YOK + payeeName hiçbir node\'da geçmez', () => {
    const chain = buildEndorsersJson(
      input({ drawerName: 'Keşideci', payeeName: 'Lehtar A.Ş.', endorsementNames: ['Ciranta'] }),
    )!;
    expect(chain.nodes.some((n) => (n.role as string) === 'PAYEE')).toBe(false);
    expect(chain.nodes.some((n) => n.party.name === 'Lehtar A.Ş.')).toBe(false);
  });

  it('OCR yolundan yalnız DRAWER + ENDORSER rolleri üretilir (PAYEE/AVALIST node YOK)', () => {
    const chain = buildEndorsersJson(input({ drawerName: 'K', endorsementNames: ['C1', 'C2'] }))!;
    const roles = new Set(chain.nodes.map((n) => n.role));
    expect([...roles].sort()).toEqual(['DRAWER', 'ENDORSER']);
  });

  it('buildCaseInstrumentData: payeeName KOLON kalır ama chain node\'a SIZMAZ', () => {
    const data = buildCaseInstrumentData(
      't1',
      'c1',
      input({ drawerName: 'K', payeeName: 'Lehtar', endorsementNames: ['C1'] }),
      InstrumentType.CEK,
    );
    expect(data.payeeName).toBe('Lehtar'); // belge gerçeği (kolon) — OK
    const endorsers = (data as { endorsers?: { nodes: Array<{ party: { name: string } }> } }).endorsers;
    expect(endorsers?.nodes.some((n) => n.party.name === 'Lehtar')).toBe(false); // node'a SIZMAZ
  });
});

describe('buildInstrumentPrincipalClaimItemData (K1 bağ + Corollary-2)', () => {
  it('PRINCIPAL + üç-tutar eşit + instrumentId bağ + currency korunur', () => {
    const data = buildInstrumentPrincipalClaimItemData('t1', 'c1', 'inst-1', input({ amount: 5000, currency: Currency.EUR, documentNo: 'CK-9' }));
    expect(data.itemType).toBe(ClaimItemType.PRINCIPAL);
    expect(data.originalAmount).toBe(5000);
    expect(data.demandedAmount).toBe(5000);
    expect(data.amount).toBe(5000);
    expect(data.instrumentId).toBe('inst-1');
    expect(data.currency).toBe('EUR');
    expect(data.description).toContain('CK-9');
  });
});
