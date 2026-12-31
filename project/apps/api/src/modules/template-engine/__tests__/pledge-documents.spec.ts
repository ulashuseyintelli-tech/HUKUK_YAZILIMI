import { pledgeWriteData, type PledgeRow } from '../../case-collateral/pledge-record';
import { assertCaseDocumentRequirements, assertClientDraftRequirements, casePledgeInfo, type CaseDocumentType } from '../case-document-requirements';
import type { PaymentOrderSource } from '../payment-order-notice';
import { resolveProceedingSelection } from '../template-case-classification';
import { TemplateEngineService, type TemplateData } from '../template-engine.service';
import { sentetikOran } from './sentetik-oran';

/** S45-A (owner 31.12.2026): İİK m. 149 / 149/b / 150/ı ayrımı, üçüncü kişi rehin maliki ve örnek numaraları. Değerler sentetiktir. */
const IPOTEK: PledgeRow = {
  collateralType: 'IPOTEK', description: 'Sentetik taşınmaz', tapuInfo: '7774 ada 3 parsel', registrationDate: '2025-01-05', registrationNo: '77743',
  registrationOffice: 'Sentetik Tapu Müdürlüğü', mortgageDeedNature: 'DIGER', ownerStatus: 'BORCLU',
};
const REHIN: PledgeRow = { collateralType: 'TASIT_REHNI', description: 'Sentetik araç', vehiclePlate: '00 SNT 777', ownerStatus: 'BORCLU' };
const UCUNCU = { ownerStatus: 'UCUNCU_KISI_REHIN_VERDI', ownerName: 'Sentetik Malik', ownerAddress: 'Sentetik Malik Sokak 3' };
const ILAM = { name: 'Sentetik Mahkeme', caseNumber: '1', decisionNumber: '2', decisionDate: '2026-01-01' };

const MORTGAGE: PaymentOrderSource = { proceedingType: 'MORTGAGE' };
const PLEDGE: PaymentOrderSource = { takipTuruCode: 'REHIN_TASINIR', executionPath: 'REHIN' };
const FORM_6: PaymentOrderSource = { formType: { code: 'FORM_6', procedureType: 'IPOTEK', hasJudgment: true } };
const FORM_44: PaymentOrderSource = { formType: { code: 'FORM_44', procedureType: 'REHIN', hasJudgment: true } };

const kod = (source: PaymentOrderSource, documentType: CaseDocumentType, pledges: PledgeRow[], ilam = false): string | undefined => {
  try {
    assertCaseDocumentRequirements({ source, documentType, pledges, selection: resolveProceedingSelection(source), court: ilam ? { missing: [], conflicting: [], courtInfo: ILAM } : { missing: ['mahkeme adı'], conflicting: [] } });
  } catch (error) { return (error as { response?: { code?: string } }).response?.code ?? String(error); }
  return undefined;
};
const eksik = (is: () => unknown): string[] => {
  try { is(); } catch (error) { return (error as { response?: { eksikAlanlar?: string[] } }).response?.eksikAlanlar ?? []; }
  return [];
};

describe('ipotekte ödeme emri / icra emri ayrımı', () => {
  it.each<[string, PledgeRow[], string | undefined, string | undefined]>([
    ['ikrar içermeyen akit tablosu (m. 149/b)', [IPOTEK], undefined, 'IPOTEKTE_ODEME_EMRI'],
    ['kayıtsız şartsız ikrar (m. 149)', [{ ...IPOTEK, mortgageDeedNature: 'KAYITSIZ_SARTSIZ_IKRAR' }], 'IPOTEKTE_ICRA_EMRI', undefined],
    ['kredi ipoteği, tebliğli hesap özeti (m. 150/ı)', [{ ...IPOTEK, mortgageDeedNature: 'KREDI_HESAP_OZETI', accountStatementServedAt: '2026-01-10' }], 'IPOTEKTE_ICRA_EMRI', undefined],
    ['kredi ipoteği, tebliğ günü yok', [{ ...IPOTEK, mortgageDeedNature: 'KREDI_HESAP_OZETI' }], 'IPOTEKTE_ICRA_EMRI', 'REHIN_BILGISI_EKSIK'],
    ['nitelik yazılmamış', [{ ...IPOTEK, mortgageDeedNature: null }], 'IPOTEK_NITELIGI_BELIRSIZ', 'IPOTEK_NITELIGI_BELIRSIZ'],
    ['tanınmayan nitelik', [{ ...IPOTEK, mortgageDeedNature: 'BASKA' }], 'IPOTEK_NITELIGI_BELIRSIZ', 'IPOTEK_NITELIGI_BELIRSIZ'],
    ['iki ipotek, farklı nitelik', [IPOTEK, { ...IPOTEK, mortgageDeedNature: 'KAYITSIZ_SARTSIZ_IKRAR' }], 'IPOTEK_NITELIGI_BELIRSIZ', 'IPOTEK_NITELIGI_BELIRSIZ'],
    ['iki ipotek, biri boş', [IPOTEK, { ...IPOTEK, mortgageDeedNature: '' }], 'IPOTEK_NITELIGI_BELIRSIZ', 'IPOTEK_NITELIGI_BELIRSIZ'],
    ['ipotek kaydı yok', [], 'REHIN_BILGISI_EKSIK', 'REHIN_BILGISI_EKSIK'],
    ['yalnız taşınır rehni kaydı', [REHIN], 'REHIN_BILGISI_EKSIK', 'REHIN_BILGISI_EKSIK'],
  ])('%s', (_ad, rows, odeme, icra) => {
    expect({ odeme: kod(MORTGAGE, 'odeme-emri', rows), icra: kod(MORTGAGE, 'icra-emri', rows) }).toEqual({ odeme, icra });
  });

  it('ilamlı ipotek formunda dayanak akit tablosudur: ilam aranmaz; nitelik yoksa ya da 149/b ise belge nedeniyle durur', () => {
    const ikrar = [{ ...IPOTEK, mortgageDeedNature: 'KAYITSIZ_SARTSIZ_IKRAR' }];
    expect([kod(FORM_6, 'takip-talebi', ikrar), kod(FORM_6, 'icra-emri', ikrar), kod(FORM_6, 'odeme-emri', ikrar)]).toEqual([undefined, undefined, 'ILAMLI_TAKIPTE_ICRA_EMRI']);
    expect([kod(FORM_6, 'takip-talebi', []), kod(FORM_6, 'icra-emri', [IPOTEK]), kod(FORM_6, 'odeme-emri', [IPOTEK])]).toEqual(['IPOTEK_NITELIGI_BELIRSIZ', 'IPOTEKTE_ODEME_EMRI', 'ILAMLI_TAKIPTE_ICRA_EMRI']);
    const ilamli: PaymentOrderSource = { proceedingType: 'JUDGMENT_ENFORCEMENT', judgmentExecutionType: 'MORTGAGE_JUDGMENT' };
    expect([kod(ilamli, 'odeme-emri', [IPOTEK]), kod(ilamli, 'odeme-emri', [IPOTEK], true)]).toEqual(['ILAMLI_TAKIPTE_ICRA_EMRI', 'ILAMLI_TAKIPTE_ICRA_EMRI']);
  });
});

describe('taşınır rehni ve iflas', () => {
  it('ilamsız taşınır rehninde ödeme emri, ilamlıda yalnız gerçek ilam bilgisiyle icra emri çıkar', () => {
    expect([kod(PLEDGE, 'odeme-emri', [REHIN]), kod(PLEDGE, 'icra-emri', [REHIN], true)]).toEqual([undefined, 'ICRA_EMRI_SURESI_BELIRSIZ']);
    expect([kod(FORM_44, 'icra-emri', [REHIN], true), kod(FORM_44, 'icra-emri', [REHIN]), kod(FORM_44, 'odeme-emri', [REHIN], true)]).toEqual([undefined, 'ILAM_BILGISI_EKSIK', 'ILAMLI_TAKIPTE_ICRA_EMRI']);
  });

  it('türü yazılmamış rehinde emir çıkmaz; takip talebi yalnız kayıtların hepsi aynı türdense çıkar', () => {
    const rehin: PaymentOrderSource = { proceedingType: 'PLEDGE' };
    expect([kod(rehin, 'odeme-emri', [REHIN]), kod(rehin, 'icra-emri', [REHIN], true)]).toEqual(['ODEME_EMRI_SURESI_BELIRSIZ', 'ICRA_EMRI_SURESI_BELIRSIZ']);
    expect([kod(rehin, 'takip-talebi', [REHIN]), kod(rehin, 'takip-talebi', [IPOTEK]), kod(rehin, 'takip-talebi', [REHIN, IPOTEK]), kod(rehin, 'takip-talebi', []), kod(rehin, 'takip-talebi', [{ ...REHIN, collateralType: 'DIGER' }])])
      .toEqual([undefined, undefined, 'REHIN_BILGISI_EKSIK', 'REHIN_BILGISI_EKSIK', 'REHIN_BILGISI_EKSIK']);
  });

  it('iflas yolunda rehin bilgisi aranmaz, icra emri çıkmaz', () => {
    const iflas: PaymentOrderSource = { takipTuruCode: 'IFLAS_ADI', executionPath: 'IFLAS' };
    expect([kod(iflas, 'odeme-emri', []), kod(iflas, 'takip-talebi', []), kod(iflas, 'icra-emri', [], true)]).toEqual([undefined, undefined, 'ICRA_EMRI_SURESI_BELIRSIZ']);
  });
});

describe('rehin maliki ve sonra gelen rehin hakkı sahibi (m. 145, 146, 149, 149/b)', () => {
  it.each<[string, Partial<PledgeRow>, string[]]>([
    ['malik belirtilmemiş', { ownerStatus: null }, ['rehnedilenin maliki (borçlu ya da üçüncü kişi)']],
    ['üçüncü kişinin adı ve adresi yok', { ownerStatus: 'MULKIYET_UCUNCU_KISIYE_GECTI' }, ['üçüncü kişi malikin adı', 'üçüncü kişi malikin adresi']],
    ['üçüncü kişinin adresi yok', { ...UCUNCU, ownerAddress: ' ' }, ['üçüncü kişi malikin adresi']],
    ['sonra gelen rehin hakkı sahibinin adresi yok', { subsequentCreditor: 'Sentetik Banka' }, ['sonra gelen rehin hakkı sahibinin adresi']],
    ['ipotek belgesinin tarihi yok', { registrationDate: null }, ['ipotek belgesinin tarihi']],
  ])('%s: belge durur ve eksik alan söylenir', (_ad, alan, beklenen) => {
    expect(eksik(() => casePledgeInfo(MORTGAGE, [{ ...IPOTEK, ...alan }], 'odeme-emri'))).toEqual(beklenen);
  });

  it('iki taşınmazın ikisi de ve ikisinin maliki de yazılır; ayrıca gönderim notu bir kez basılır', () => {
    const info = casePledgeInfo(MORTGAGE, [IPOTEK, { ...IPOTEK, description: 'İkinci taşınmaz', ...UCUNCU, subsequentCreditor: 'Sentetik Banka', subsequentAddress: 'Banka Sokak 5' }], 'odeme-emri')!;
    const metin = info.lines.join('\n');
    expect(metin).toMatch(/Sentetik taşınmaz \(tapu: 7774 ada 3 parsel\)[\s\S]*İkinci taşınmaz[\s\S]*Rehni veren üçüncü kişi: Sentetik Malik, Adres: Sentetik Malik Sokak 3[\s\S]*Sonra gelen rehin hakkı sahibi: Sentetik Banka, Adres: Banka Sokak 5/);
    expect(metin.match(/üçüncü kişiye de ayrıca gönderilir \(İİK m\. 149\/b\)/g)).toHaveLength(1);
    expect(info).toMatchObject({ type: 'IPOTEK', ownerName: 'Sentetik Malik', subsequentCreditor: 'Sentetik Banka' });
  });
});

describe('belge metni', () => {
  const motor = new TemplateEngineService({} as never, sentetikOran(), { log: jest.fn() } as never);
  const veri = (over: Partial<TemplateData>): TemplateData => ({
    fileNumber: 'T-1', filingDate: '2026-02-01', executionOffice: { name: 'Sentetik', city: 'Ankara' }, creditors: [{ type: 'COMPANY', name: 'Sentetik A.Ş.' }], lawyers: [],
    debtors: [{ type: 'COMPANY', name: 'Sentetik Ltd.' }], claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 777.43, currency: 'TRY' }],
    totals: { principal: 777.43, interest: 0, fees: 0, total: 777.43, currency: 'TRY' }, interestInfo: { type: 'YOK', description: '', variableRate: false, demanded: false }, caseType: '', subCategory: '', executionPath: 'IPOTEK', ...over,
  });

  it('ipotek icra emri: Örnek 6, 30 gün, rehin bilgisi; ilam satırı yok', () => {
    const collateralInfo = casePledgeInfo(MORTGAGE, [{ ...IPOTEK, ...UCUNCU, mortgageDeedNature: 'KAYITSIZ_SARTSIZ_IKRAR' }], 'icra-emri')!;
    const { title, content } = motor.generateIcraEmri(veri({ executionOrderPath: 'IPOTEK', collateralInfo }));
    expect(title).toContain('ÖRNEK 6');
    expect(content).toContain('(ÖRNEK NO: 6)');
    expect(content).toMatch(/TOPLAM[^\n]*777,43[^\n]*\n\nREHİN BİLGİSİ   :\n  Rehnedilen: Sentetik taşınmaz/);
    expect(content).toMatch(/Sentetik Malik Sokak 3[\s\S]*icra emri, rehin maliki üçüncü kişiye de ayrıca gönderilir \(İİK m\. 149\)/);
    expect(content).toMatch(/30 GÜN içinde/);
    expect(content).not.toMatch(/İLAM|hapis|ÖRNEK NO: 4-5|\{\{/);
  });

  it('ilamlı taşınır rehni icra emri: Örnek 44, 7 gün, ilam ve rehin bilgisi', () => {
    const collateralInfo = casePledgeInfo(FORM_44, [REHIN], 'icra-emri')!;
    const { content } = motor.generateIcraEmri(veri({ executionPath: 'REHIN', executionOrderPath: 'TASINIR_REHNI', collateralInfo, courtInfo: ILAM }));
    for (const parca of ['(ÖRNEK NO: 44)', 'DAYANAK İLAM    : Sentetik Mahkeme', 'Rehnedilen: Sentetik araç (plaka: 00 SNT 777)', '7 GÜN içinde', 'rehnedilmiş malın satışını']) expect(content).toContain(parca);
  });

  it('dövizli ipotekte Türk Lirası karşılığı ödeme ve icra emrinde toplamın altında, rehin bilgisinden önce yazılır (İİK m. 58/3)', () => {
    const doviz = {
      claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 777.43, currency: 'USD' }], totals: { principal: 777.43, interest: 0, fees: 0, total: 777.43, currency: 'USD' },
      fxClaim: { form: 'FIILI_ODEME_KURU' as const, formName: 'Fiili ödeme günü kuru', rateType: 'EFEKTIF_SATIS' as const, rateTypeName: 'efektif satış kuru', rate: 40, rateDay: '2026-02-01', rateSource: 'Sentetik kur', tlEquivalent: 31_097.2 },
    };
    const beklenen = /TOPLAM[^\n]*777,43[^\n]*\nTürk Lirası karşılığı: 31\.097,20 TL\nKur: [^\n]*\nTalep biçimi: [^\n]*\n\nREHİN BİLGİSİ/;
    const icra = casePledgeInfo(MORTGAGE, [{ ...IPOTEK, mortgageDeedNature: 'KAYITSIZ_SARTSIZ_IKRAR' }], 'icra-emri')!;
    expect(motor.generateIcraEmri(veri({ ...doviz, executionOrderPath: 'IPOTEK', collateralInfo: icra })).content).toMatch(beklenen);
    expect(motor.generateOdemeEmri(veri({ ...doviz, paymentOrderPath: 'IPOTEK', collateralInfo: casePledgeInfo(MORTGAGE, [IPOTEK], 'odeme-emri')! })).content).toMatch(beklenen);
  });

  it('takip talebinin 5. maddesine rehin bilgisi yazılır; rehinsiz takipte madde boş kalır', () => {
    const collateralInfo = casePledgeInfo(MORTGAGE, [{ ...IPOTEK, ...UCUNCU }], 'takip-talebi')!;
    const madde5 = (data: TemplateData) => /\n5-Taşınır rehni[^\n]*:\n([\s\S]*?)\n6-/.exec(motor.generateTakipTalebi(data).content)![1].trim();
    expect(madde5(veri({ collateralInfo }))).toBe('Rehnedilen: Sentetik taşınmaz (tapu: 7774 ada 3 parsel)\nRehni veren üçüncü kişi: Sentetik Malik, Adres: Sentetik Malik Sokak 3');
    expect(madde5(veri({ executionPath: 'HACIZ' }))).toBe('');
  });
});

describe('dosyasız taslak ve kayıt', () => {
  it.each(['takip-talebi', 'odeme-emri'] as const)('dosyasız %s taslağı rehin bilgisi taşımadığı için durur', (documentType) => {
    for (const caseType of ['REHIN_TASINIR', 'REHIN_TASINMAZ']) {
      expect(() => assertClientDraftRequirements({ caseType }, documentType)).toThrow(/rehin bilgisi/);
    }
    expect(() => assertClientDraftRequirements({ caseType: 'ILAMSIZ_GENEL' }, documentType)).not.toThrow();
  });

  it('kayıtta tanınmayan değer, ileri tarih ve ipotek olmayan rehinde nitelik reddedilir', () => {
    for (const [dto, tur] of [[{ ownerStatus: 'BASKA' }, 'IPOTEK'], [{ mortgageDeedNature: 'BASKA' }, 'IPOTEK'], [{ mortgageDeedNature: 'DIGER' }, 'TASIT_REHNI'], [{ accountStatementServedAt: '2999-01-01' }, 'IPOTEK'], [{ accountStatementServedAt: 'x' }, 'IPOTEK']] as const) {
      expect(() => pledgeWriteData(dto, tur)).toThrow();
    }
  });

  it('malik borçluya çevrilince üçüncü kişi, nitelik değişince tebliğ günü silinir; gönderilmeyen alan yazılmaz', () => {
    expect(pledgeWriteData({ ownerStatus: 'BORCLU', ownerName: 'Eski' }, 'IPOTEK')).toEqual({ ownerStatus: 'BORCLU', ownerName: null, ownerAddress: null, isPledgorDebtor: true });
    expect(pledgeWriteData({ mortgageDeedNature: 'DIGER' }, 'IPOTEK', { mortgageDeedNature: 'KREDI_HESAP_OZETI', accountStatementServedAt: '2026-01-10' })).toEqual({ mortgageDeedNature: 'DIGER', accountStatementServedAt: null });
    expect(pledgeWriteData({}, 'IPOTEK', { mortgageDeedNature: 'DIGER' })).toEqual({});
  });
});
