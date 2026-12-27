/**
 * CLIENT-ARC-07-OFFICIAL-CONSUMER-ADAPTER-I07 — template-engine alacaklı adresi retarget'ı.
 *
 * `getCaseData()`'nın `creditors[]` projeksiyonu artık ORTAK `resolveClientAddress()` kullanır.
 * Borçlu (debtor) adres yolu (`selectedAddress`/`debtorAddresses`) DOKUNULMADI — kapsam dışı.
 */
import { TemplateEngineService } from '../template-engine.service';

// Soru 6-A: bu dosyanın konusu faiz oranı değildir; oran doğrulanmış sayılır. Kapalı durum: interest-rate-unverified spec'i.
jest.mock('../verified-interest-rate', () => ({ verifiedInterestRate: async () => 24 }));

describe('ARC-07 I07 — TemplateEngineService.getCaseData creditors[] adres retarget', () => {
  function buildService(caseClients: any[]) {
    const prisma: any = {
      case: {
        findFirst: jest.fn(async () => ({
          fileNumber: '2026/1',
          startDate: new Date('2026-01-01'),
          type: 'GENERAL_EXECUTION',
          subCategory: 'GENEL',
          executionPath: 'HACIZ',
          hasCollateral: false,
          currency: 'TRY',
          principalAmount: 0,
          executionOffice: null,
          caseClients,
          lawyers: [],
          debtors: [
            {
              role: 'ASIL_BORCLU',
              selectedAddress: null,
              debtor: { type: 'INDIVIDUAL', name: 'Aktif Borclu', debtorAddresses: [] },
            },
          ],
          dues: [],
          claimItems: [],
        })),
      },
    };
    return new TemplateEngineService(prisma);
  }

  it('[1] yapısal BİRİNCİL ClientAddress VARSA creditors[].address ONDAN üretilir', async () => {
    const svc = buildService([
      {
        client: {
          type: 'INDIVIDUAL',
          displayName: 'Ada Müvekkil',
          tckn: '12345678901',
          vkn: null,
          address: 'Legacy Cadde',
          city: 'LegacyŞehir',
          district: 'LegacyİlçE',
          addresses: [{ street: 'Yapısal Cadde', city: 'İstanbul', district: 'Kadıköy', isPrimary: true }],
        },
      },
    ]);
    const data: any = await (svc as any).getCaseData('case-1', 'tenant-1');
    expect(data.creditors[0]).toMatchObject({
      address: 'Yapısal Cadde, Kadıköy/İstanbul',
      city: 'İstanbul',
      district: 'Kadıköy',
    });
  });

  it('[2] yapısal satır YOKSA legacy flat kolona AÇIKÇA düşer (davranış korunur)', async () => {
    const svc = buildService([
      {
        client: {
          type: 'INDIVIDUAL',
          displayName: 'Ada Müvekkil',
          tckn: '12345678901',
          vkn: null,
          address: 'Legacy Cadde',
          city: 'İstanbul',
          district: 'Kadıköy',
          addresses: [],
        },
      },
    ]);
    const data: any = await (svc as any).getCaseData('case-1', 'tenant-1');
    expect(data.creditors[0]).toMatchObject({ address: 'Legacy Cadde, Kadıköy/İstanbul', city: 'İstanbul', district: 'Kadıköy' });
  });

  it('[3] `addresses` HİÇ verilmemişse (I01 öncesi çağıran şekli) legacy\'e düşer', async () => {
    const svc = buildService([
      { client: { type: 'INDIVIDUAL', displayName: 'Ada', address: 'Cadde', city: 'İstanbul', district: null } },
    ]);
    const data: any = await (svc as any).getCaseData('case-1', 'tenant-1');
    expect(data.creditors[0].address).toBe('Cadde, İstanbul');
  });

  it('[4] hiçbir kaynak yoksa address/city/district undefined döner (çökme YOK)', async () => {
    const svc = buildService([
      { client: { type: 'INDIVIDUAL', displayName: 'Ada', address: null, city: null, district: null, addresses: [] } },
    ]);
    const data: any = await (svc as any).getCaseData('case-1', 'tenant-1');
    expect(data.creditors[0].address).toBeUndefined();
    expect(data.creditors[0].city).toBeUndefined();
    expect(data.creditors[0].district).toBeUndefined();
  });

  it('[5] çok alacaklı — HER biri KENDİ resolver sonucunu alır (çapraz sızma yok)', async () => {
    const svc = buildService([
      {
        client: {
          type: 'INDIVIDUAL',
          displayName: 'Ada',
          address: 'A Cadde',
          city: 'Ankara',
          addresses: [],
        },
      },
      {
        client: {
          type: 'INDIVIDUAL',
          displayName: 'Beste',
          address: 'Legacy B',
          city: 'LegacyB',
          addresses: [{ street: 'B Cadde', city: 'İzmir', isPrimary: true }],
        },
      },
    ]);
    const data: any = await (svc as any).getCaseData('case-1', 'tenant-1');
    expect(data.creditors[0].address).toBe('A Cadde, Ankara');
    expect(data.creditors[1].address).toBe('B Cadde, İzmir');
  });

  it('[6] borçlu adres yolu (selectedAddress/debtorAddresses) DEĞİŞMEDİ — kapsam dışı regresyon yok', async () => {
    const prisma: any = {
      case: {
        findFirst: jest.fn(async () => ({
          fileNumber: '2026/1',
          startDate: new Date('2026-01-01'),
          type: 'GENERAL_EXECUTION',
          subCategory: 'GENEL',
          executionPath: 'HACIZ',
          hasCollateral: false,
          currency: 'TRY',
          principalAmount: 0,
          executionOffice: null,
          caseClients: [],
          lawyers: [],
          debtors: [
            {
              role: 'ASIL_BORCLU',
              selectedAddress: { street: 'Seçili Sokak', city: 'Bursa', district: 'Osmangazi' },
              debtor: { type: 'INDIVIDUAL', name: 'Borçlu', debtorAddresses: [] },
            },
          ],
          dues: [],
          claimItems: [],
        })),
      },
    };
    const svc = new TemplateEngineService(prisma);
    const data: any = await (svc as any).getCaseData('case-1', 'tenant-1');
    expect(data.debtors[0].address).toBe('Seçili Sokak');
  });
});

/**
 * FINAL-R01 B15-6a — `getCaseData()` kayıtlı vergi dairesini (Client.taxOffice / Debtor.taxOffice) taşır.
 *
 * Kusur: eşleme `taxOffice` alanını hiç taşımıyordu; kayıt dolu olsa bile resmî çıktı ilçeyi basıyordu.
 * Vergi dairesi BOŞKEN alan taşınmaz (anahtar yok): üretim kaydı veri parmak izi aynen kalır. Çıktıdaki ilçe yedeği
 * F08 EK-4 kararıyla kalktı (bkz. template-engine-creditor-address-once-f08.spec.ts). Veri sentetiktir.
 */
describe('FINAL-R01 B15-6a — TemplateEngineService.getCaseData kayıtlı vergi dairesi', () => {
  const SYNTHETIC_VKN = '1234567890';

  function buildCompanyService(clientTaxOffice: unknown, debtorTaxOffice: unknown) {
    const prisma: any = {
      case: {
        findFirst: jest.fn(async () => ({
          fileNumber: '2026/1',
          startDate: new Date('2026-01-01'),
          type: 'GENERAL_EXECUTION',
          subCategory: 'GENEL',
          executionPath: 'HACIZ',
          hasCollateral: false,
          currency: 'TRY',
          principalAmount: 0,
          executionOffice: null,
          caseClients: [
            {
              client: {
                type: 'COMPANY',
                displayName: 'Sentetik Ticaret A.Ş.',
                vkn: SYNTHETIC_VKN,
                taxOffice: clientTaxOffice,
                address: 'Deneme Sok. No:1',
                city: 'Örnekil',
                district: 'Örnekilçe',
                addresses: [],
              },
            },
          ],
          lawyers: [],
          debtors: [
            {
              role: 'ASIL_BORCLU',
              selectedAddress: null,
              debtor: {
                type: 'COMPANY',
                name: 'Sentetik Borçlu Ltd.',
                vkn: SYNTHETIC_VKN,
                taxOffice: debtorTaxOffice,
                debtorAddresses: [{ street: 'Borçlu Sok. No:3', city: 'Borçluil', district: 'Borçluilçe', isPrimary: true }],
              },
            },
          ],
          dues: [],
          claimItems: [],
        })),
      },
    };
    return new TemplateEngineService(prisma);
  }

  it('[7] vergi dairesi DOLU: alacaklı ve borçlu eşlemesi kayıtlı değeri taşır; ilçe ayrı alanda kalır', async () => {
    const data: any = await (buildCompanyService('Sentetikvergi', 'Borçluvergi') as any).getCaseData('case-1', 'tenant-1');
    // Y-60 (owner 16-A): belgeyi isteyen verilmeden okunan veri alacaklı numarasını maskeli taşır.
    expect(data.creditors[0]).toMatchObject({ taxNo: '123****90', taxOffice: 'Sentetikvergi', district: 'Örnekilçe' });
    expect(data.debtors[0]).toMatchObject({ taxNo: SYNTHETIC_VKN, taxOffice: 'Borçluvergi', district: 'Borçluilçe' });
  });

  it('[8] baş / son boşluk kırpılır (çıktıya boşluklu ad gitmez)', async () => {
    const data: any = await (buildCompanyService('  Sentetikvergi ', '\tBorçluvergi\n') as any).getCaseData('case-1', 'tenant-1');
    expect(data.creditors[0].taxOffice).toBe('Sentetikvergi');
    expect(data.debtors[0].taxOffice).toBe('Borçluvergi');
  });

  it.each([[null], [undefined], [''], ['   ']])(
    '[9] karşı örnek — vergi dairesi BOŞ (%p): alan taşınmaz, serileştirilmiş veri aynı kalır (çıktıda ilçe yedeği yoktur: F08 EK-4)',
    async (empty) => {
      const data: any = await (buildCompanyService(empty, empty) as any).getCaseData('case-1', 'tenant-1');
      // Serileştirilmiş biçim üretim kaydı veri parmak izinin girdisidir: anahtar YOK = parmak izi değişmez.
      const creditor = JSON.parse(JSON.stringify(data.creditors[0]));
      const debtor = JSON.parse(JSON.stringify(data.debtors[0]));
      expect(Object.keys(creditor)).not.toContain('taxOffice');
      expect(Object.keys(debtor)).not.toContain('taxOffice');
      expect(creditor).toMatchObject({ taxNo: '123****90', district: 'Örnekilçe' });
      expect(debtor).toMatchObject({ taxNo: SYNTHETIC_VKN, district: 'Borçluilçe' });
    },
  );
});
