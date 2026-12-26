import { BadRequestException } from '@nestjs/common';
import { assertCaseDocumentRequirements, requiresCourtInfo, resolveCourtInfo, unselectedPathReason } from '../case-document-requirements';
import { hasRentMark, resolveProceedingSelection } from '../template-case-classification';

/** YR-1 — ilam bilgisi kaynakları ve ortak belge kapısı (SAF). Bütün değerler sentetiktir. */
const KARAR = { courtName: 'Sentetik 3. Asliye Hukuk Mahkemesi', caseNo: '2025/101', decisionNo: '2026/202', decisionDate: new Date('2026-01-20T00:00:00Z') };
const KALEM = {
  metadata: { ilam: { mahkemeAdi: KARAR.courtName, esasNo: KARAR.caseNo, kararNo: KARAR.decisionNo } },
  issueDate: '2026-01-20', status: 'ACTIVE', isVirtual: false,
};
const BEKLENEN = { name: KARAR.courtName, caseNumber: '2025/101', decisionNumber: '2026/202', decisionDate: '2026-01-20' };

describe('resolveCourtInfo', () => {
  it('CaseJudgment alanlarını şemadaki adlarıyla okur', () => {
    expect(resolveCourtInfo([{ ...KARAR, judgmentSummary: 'Özet' }], [])).toEqual({ missing: [], conflicting: [], courtInfo: { ...BEKLENEN, summary: 'Özet' } });
  });

  it('kalemdeki ilam bilgisini okur; tarih kalemin ilam tarihidir', () => {
    expect(resolveCourtInfo([], [KALEM])).toEqual({ missing: [], conflicting: [], courtInfo: BEKLENEN });
  });

  it.each([
    ['iptal', { ...KALEM, status: 'CANCELLED' }],
    ['sanal', { ...KALEM, isVirtual: true }],
    ['ilamsız', { ...KALEM, metadata: null }],
  ])('%s kalem kaynak sayılmaz', (_ad, kalem) => {
    expect(resolveCourtInfo([], [kalem]).missing).toEqual(['mahkeme adı', 'esas no', 'karar no', 'karar tarihi']);
  });

  it('boşluktan ibaret değer boştur; bozuk tarih tahmin edilmez', () => {
    expect(resolveCourtInfo([{ ...KARAR, caseNo: '  ', decisionDate: 'tarih değil' }], []).missing).toEqual(['esas no', 'karar tarihi']);
  });

  it('yarım kaynak, tam kaynakla çelişmiyorsa tam olan kullanılır; çelişiyorsa ikisi de kullanılmaz', () => {
    expect(resolveCourtInfo([{ ...KARAR, decisionNo: null }], [KALEM]).courtInfo).toEqual(BEKLENEN);
    const celiski = resolveCourtInfo([{ ...KARAR, decisionNo: null, caseNo: '2025/999' }], [KALEM]);
    expect(celiski.conflicting).toEqual(['esas no']);
    expect(celiski.courtInfo).toBeUndefined();
  });
});

describe('requiresCourtInfo / assertCaseDocumentRequirements', () => {
  it.each([
    ['ILAMLI', null, 'takip-talebi', true],
    ['ILAMLI', null, 'odeme-emri', true],
    ['NAFAKA', 'NAFAKA', 'takip-talebi', true],
    ['ILAMSIZ', 'NAFAKA', 'takip-talebi', true],
    ['ILAMSIZ', null, 'icra-emri', true],
    ['ILAMSIZ', null, 'takip-talebi', false],
    ['KAMBIYO_CEK', null, 'odeme-emri', false],
  ] as const)('%s / %s / %s → %s', (kind, subCategory, documentType, expected) => {
    expect(requiresCourtInfo(kind, subCategory, documentType)).toBe(expected);
  });

  it('eksik alan adları hata gövdesinde ve iletide', () => {
    const source = { proceedingType: 'JUDGMENT_ENFORCEMENT' };
    const selection = resolveProceedingSelection(source);
    const run = (judgments: object[]) => () =>
      assertCaseDocumentRequirements({ selection, source, documentType: 'takip-talebi', court: resolveCourtInfo(judgments, []) });
    expect(run([KARAR])).not.toThrow();
    expect(run([{ ...KARAR, caseNo: null }])).toThrow(BadRequestException);
    expect(run([{ ...KARAR, caseNo: null }])).toThrow('Eksik alanlar: esas no.');
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ['dosya türü', { type: 'RENTAL' }, true],
    ['takip yolu', { executionPath: 'TAHLIYE' }, true],
    ['alt kategori', { subCategory: 'KIRA' }, true],
    ['takip türü', { takipTuruCode: 'ILAMSIZ_TAHLIYE' }, true],
    ['alt tür', { subType: 'KIRA' }, true],
    ['form', { formType: { isRental: true } }, true],
    ['işaret yok', { type: 'GENERAL_EXECUTION', executionPath: 'HACIZ', subCategory: 'GENEL' }, false],
  ])('kira işareti — %s: seçili takip yolu başka olsa da görülür, yol seçilmemişse kira sayılır', (_ad, data, expected) => {
    expect(hasRentMark({ ...data, proceedingType: 'GENERAL_EXECUTION' })).toBe(expected);
    expect(resolveProceedingSelection(data).kind === 'KIRA').toBe(expected);
  });

  it('takip yolu seçilmemişse ilam / kira kaydı yolu sordurur; seçilmişse sordurmaz', () => {
    const secilmemis = resolveProceedingSelection({ type: 'GENERAL_EXECUTION' });
    const kararli = [{ sourceDocumentType: 'KARAR' }];
    expect(unselectedPathReason(secilmemis, {})).toBeNull();
    expect(unselectedPathReason(secilmemis, { claimItems: [{ metadata: { ilam: { esasNo: ' ' } } }] })).toBeNull();
    expect(unselectedPathReason(secilmemis, { claimItems: kararli })).toContain('ilam kaydı var');
    expect(unselectedPathReason(secilmemis, { claimItems: [{ metadata: { kira: { donemBaslangic: '2026-01-01' } } }] })).toContain('kira kaydı var');
    expect(unselectedPathReason(resolveProceedingSelection({ proceedingType: 'GENERAL_EXECUTION' }), { claimItems: kararli, judgments: [{}], leaseCount: 1 })).toBeNull();
  });
});
