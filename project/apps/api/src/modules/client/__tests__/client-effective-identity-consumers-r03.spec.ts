/**
 * FINAL-R03 K-EK-20 — türü değişmiş müvekkilde RESMÎ ÇIKTILAR etkin türün kimliğini basar (saf; sentetik değer).
 *
 * Kabul: "Tür değişmiş kayıtta belge, dışa aktarma ve birleşik kimlik VKN gösterir." Şirkete dönen kayıtta kolonda kalan
 * eski TCKN hiçbir çıktıya girmez; şirketin VKN'si yoksa alan boş kalır. Şahıs kaydının çıktısı değişmez.
 * Y-60 (owner 16-A): tam numara yalnız müvekkilin dosyasında görevli aktöre yazılır; burada aktör görevlidir. Görevsiz aktör:
 * case-document-client-identity-y60.http.db-gated.integration.spec.ts.
 * Birleşik kimlik kuralının kendisi: client-effective-identity-r03.spec.ts.
 */
import { DocumentService } from '../../document/document.service';
import { DocumentTemplateService } from '../../document/document-template.service';
import { TemplateService } from '../../document/template.service';
import { UyapXmlService } from '../../uyap/uyap-xml.service';
import { sentetikOran } from '../../template-engine/__tests__/sentetik-oran';
import { UyapCaseMapperService } from '../../uyap-export/uyap-case-mapper.service';
import { UyapExportService } from '../../uyap-export/uyap-export.service';
import { ValidationGateService } from '../../validation-gate/validation-gate.service';

const TCKN = '10000000146';
const VKN = '1234567890';

const ACTOR = 'user-1';
const rates = sentetikOran();
const names = {
  id: 'client-1', name: 'Sentetik Taraf', displayName: 'Sentetik Taraf', companyName: 'Sentetik A.Ş.', firstName: 'Sentetik', lastName: 'Taraf',
  address: 'Sentetik Cad. 1', city: 'Ankara', district: null, region: null, postalCode: null, addresses: [],
};
/** Şahıstan şirkete dönmüş kayıt: eski TCKN ve ondan türemiş birleşik kimlik kolonda duruyor. */
const converted = { ...names, type: 'COMPANY', tckn: TCKN, vkn: VKN, identityNo: TCKN };
const convertedWithoutVkn = { ...converted, vkn: null };
const person = { ...names, type: 'PERSON', tckn: TCKN, vkn: null, identityNo: TCKN };

function prismaFor(client: Record<string, unknown>) {
  const row = {
    id: 'case-1', tenantId: 't1', type: 'GENERAL_EXECUTION', subType: null, caseInstruments: [], proceedingType: 'GENERAL_EXECUTION', fileNumber: '2026/1', uyapBirimKodu: 'SENTETIK-001', principalAmount: 0, interestRate: 0,
    createdAt: new Date('2026-01-01'), startDate: new Date('2026-01-01'), client, caseClients: [{ client }],
    debtors: [{ debtor: { id: 'd1', type: 'COMPANY', name: 'Sentetik Borçlu', companyName: 'Sentetik Borçlu', identityNo: null, addresses: null, debtorAddresses: [] } }],
    lawyers: [], formType: null, executionOffice: null, collections: [], claims: [],
    dues: [{ id: 'due-1', type: 'EXPENSE', amount: 777.43, currency: 'TRY', accruesInterest: false }], // 69-A: alacaksız dosyadan belge çıkmaz
    claimItems: [{ id: 'ci-1', itemType: 'EXPENSE', amount: 777.43, demandedAmount: 777.43, currency: 'TRY', status: 'ACTIVE', interestAccrualStatus: 'NO_INTEREST' }],
    notes: null,
  };
  const none = { findFirst: jest.fn(async () => null) };
  const prisma = {
    case: { findFirst: jest.fn(async () => row) }, claimItem: { findMany: jest.fn(async () => []) }, collection: none,
    caseInstrument: { ...none, findMany: async () => [] }, caseLease: none, caseJudgment: { ...none, findMany: async () => [] }, caseCollateral: none,
    user: { findFirst: jest.fn(async () => ({ id: ACTOR, role: 'USER', isActive: true })) },
    client: { findFirst: jest.fn(async () => ({ id: 'client-1' })) }, auditLog: { create: jest.fn(async () => ({})) },
    $transaction: jest.fn(async (work: any) => work(prisma)),
  } as any;
  return prisma;
}

const documentIdentity = async (client: any) =>
  (await new DocumentService(prismaFor(client), new TemplateService()).prepareDocumentData('case-1', 't1', { actorUserId: ACTOR, document: 'ODEME_EMRI', format: 'PDF' })).creditor.identityNo;
const templateIdentity = async (client: any) =>
  (await new DocumentTemplateService(prismaFor(client)).prepareVariablesFromCase('case-1', 't1', { actorUserId: ACTOR, document: 'SABLON', format: 'TEXT' })).creditor?.identityNo;
const exportIdentity = (client: any) =>
  (new UyapCaseMapperService({} as any) as any).mapClientToTaraf(client, 'ALACAKLI').kisi.kimlikNo;
// Takip talebi / UYAP karşılaştırması bu testin konusu değil: dosyada faiz istenmeyen tek masraf kalemi var, iki tarafta da istenen
// faiz yok. Aynı nesne hem oran kaynağı hem karşılaştırma servisi yerine verilir.
const noInterest = {
  ...rates,
  getTakipTalebiInterestClaim: async () => ({ demanded: false, type: 'YASAL', rate: null, startDate: null, currency: 'TRY', principal: 0 }),
  settleTakipUyap: async () => ({ farklar: [], engel: null }),
} as any;
const exportWarnings = async (client: any) =>
  (await new UyapExportService(prismaFor(client), undefined, noInterest, noInterest).validateCaseForExport('case-1', 't1')).warnings.filter(w => w.startsWith('Müvekkil'));
const legacyXml = (client: any) => new UyapXmlService(prismaFor(client), undefined, noInterest, noInterest).buildInternalCheckXml('case-1', 't1', { actorUserId: ACTOR }).then(({ xml }) => xml); // uç dosya vermez; iç doğrulama verisi
const gateAccepts = async (client: any) => {
  const gate = new ValidationGateService(prismaFor(client)) as any;
  const field = { path: 'case.clients[0].identity', rule: 'identity_valid', severity: 'ERROR', message: '' };
  return gate.validateField(field, await gate.getCaseData('case-1', 't1')).valid;
};

describe('K-EK-20 — şirkete dönmüş müvekkil: çıktılar VKN gösterir', () => {
  it('[1] belge verisi ve belge şablonu VKN taşır; eski TCKN basılmaz', async () => {
    expect(await documentIdentity(converted)).toBe(VKN);
    expect(await templateIdentity(converted)).toBe(VKN);
  });

  it('[2] UYAP dışa aktarma ve yerel UYAP XML VKN taşır; eski TCKN geçmez', async () => {
    expect(exportIdentity(converted)).toBe(VKN);
    const xml = await legacyXml(converted);
    expect(xml).toContain(VKN);
    expect(xml).not.toContain(TCKN);
  });

  it('[3] VKN girilmemişse kimlik BOŞ kalır; dışa aktarma eksik kimliği bildirir, kapı kuralı geçmez', async () => {
    expect(await documentIdentity(convertedWithoutVkn)).toBeUndefined();
    expect(await templateIdentity(convertedWithoutVkn)).toBeUndefined();
    expect(exportIdentity(convertedWithoutVkn)).toBe('');
    expect(await legacyXml(convertedWithoutVkn)).not.toContain(TCKN);
    expect(await exportWarnings(convertedWithoutVkn)).toEqual([expect.stringContaining('Kimlik numarası eksik')]);
    expect(await gateAccepts(convertedWithoutVkn)).toBe(false);
  });

  it('[4] kimliği tam kayıtta dışa aktarma uyarısı yok ve kapının kimlik kuralı geçer', async () => {
    for (const client of [converted, person]) {
      expect(await exportWarnings(client)).toEqual([]);
      expect(await gateAccepts(client)).toBe(true);
    }
  });
});

describe('Şahıs müvekkilin çıktısı', () => {
  it('[5] TCKN her çıktıda aynen kalır', async () => {
    expect([await documentIdentity(person), await templateIdentity(person), exportIdentity(person)]).toEqual([TCKN, TCKN, TCKN]);
  });

  it('[6] yerel UYAP XML güncel türü (PERSON) de gerçek kişi yazar: kurum değil, TCKN + ad + soyad', async () => {
    for (const type of ['PERSON', 'INDIVIDUAL']) {
      const taraf = (new UyapXmlService({} as any) as any).clientToTaraf({ ...person, type }, '21');
      expect(taraf).toMatchObject({ kisiKurumTipi: '1', kisi: { tcKimlikNo: TCKN, ad: 'Sentetik', soyad: 'Taraf' }, kurum: undefined });
    }
    expect((new UyapXmlService({} as any) as any).clientToTaraf(converted, '21')).toMatchObject({ kisiKurumTipi: '2', kisi: undefined, kurum: { vergiNo: VKN } });
  });
});
