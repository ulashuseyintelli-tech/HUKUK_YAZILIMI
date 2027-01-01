/**
 * Aynı anda (ya da aynı günle) yazılmış satırların listedeki sırası PostgreSQL'in satır yerine bağlıydı: herhangi bir güncelleme listeyi
 * karıştırıyordu. Burada satırlar kimlik sırasına aykırı eklenir, ölçüden sonra biri güncellenip yeri değiştirilir; liste hep aynı gelmelidir.
 * Ölçülen listeler: dosya grupları, borçlu paneli, tahsilatlar, tahsilat geçmişi raporu, dosya ayrıntısındaki alacak kalemleri, dekont
 * müvekkilleri, UYAP doğrulama uyarıları, UYAP iç yapısı, UYAP takip talebi eşleyicisi; dosya geçmişi, durum geçmişi, notlar, risk
 * raporları, kambiyo evrakı ve dosya / risk raporları.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { Prisma, PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientFinanceWorld } from '../../work-scope-permission/__tests__/client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Liste sırası testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
/** Ekleme sırası: ne artan ne azalan. */
const INSERTED = [3, 1, 5, 2, 4];
const SORTED = [1, 2, 3, 4, 5];
const AT = new Date('2026-03-02T09:00:00.000Z');
const D = (value: number) => new Prisma.Decimal(value);

dbDescribe('Aynı anda yazılmış satırlar sabit sırayla listelenir (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  let caseId: string;
  /** UYAP iç yapısı için tahsilatsız ikiz: mahsup edilmemiş tahsilat takip talebi karşılaştırmasını durdurur. */
  let twinId: string;
  const id = (kind: string, n: number) => `${kind}-${n}-${w.suffix}`;
  const ids = (kind: string, order = SORTED) => order.map((n) => id(kind, n));
  const order = (text: string, kind: string) => [...text.matchAll(new RegExp(`${kind} No(\\d)`, 'g'))].map((m) => Number(m[1])).filter((n, i, all) => all.indexOf(n) === i);
  const get = async (path: string) => {
    const res = await w.get(w.admin, path);
    expect([path, res.status]).toEqual([path, 200]);
    return res.body.data ?? res.body;
  };

  const file = async (tag: 'A' | 'B') => {
    const { tenantId } = w;
    const office = await db.executionOffice.create({ data: { tenantId, name: `Sentetik ${tag} İcra`, city: 'Ankara' } });
    const caseId = (await db.case.create({ data: {
      tenantId, createdById: w.admin.userId, fileNumber: `${tag}-${w.suffix}`, type: 'GENERAL_EXECUTION', status: 'ACTIVE', executionOfficeId: office.id,
      principalAmount: D(777.43).mul(INSERTED.length), currency: 'TRY', caseDate: AT, startDate: AT,
    } as never })).id;
    for (const n of INSERTED) {
      const client = (await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: `Muvekkil No${n}`, name: `Muvekkil No${n}`, displayName: `Muvekkil No${n}` } as never })).id;
      await w.allow(w.admin, client); // mali kayıtları görme izni
      await db.caseClient.create({ data: { id: id(tag + 'mv', n), caseId, clientId: client, createdAt: AT, role: 'ALACAKLI' } });
      const debtor = (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: `Borclu No${n}`, companyName: `Borclu No${n}`, mersisNo: `Borclu No${n}` } as never })).id;
      await db.caseDebtor.create({ data: { id: id(tag + 'bo', n), caseId, debtorId: debtor, createdAt: AT } });
      const lawyer = (await db.lawyer.create({ data: { tenantId, name: `Vekil No${n}`, surname: 'Sentetik' } as never })).id;
      await db.caseLawyer.create({ data: { id: id(tag + 'av', n), caseId, lawyerId: lawyer, createdAt: AT } });
      const group = (await db.groupDefinition.create({ data: { tenantId, name: `Grup ${n}` } })).id;
      await db.caseGroup.create({ data: { id: id(tag + 'gr', n), caseId, groupId: group, assignedAt: AT } });
      if (tag === 'A') await db.collection.create({ data: {
        id: id('th', n), tenantId, caseId, amount: D(n), currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', date: AT, idempotencyKey: id('th', n), status: 'CONFIRMED',
      } as never });
      await db.claimItem.create({ data: {
        id: id(tag + 'al', n), tenantId, caseId, createdAt: AT, itemType: 'PRINCIPAL', originalAmount: D(777.43), demandedAmount: D(777.43), amount: D(777.43), currency: 'TRY',
        dueDate: AT, description: `Alacak No${n}`, interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik karar', noInterestConfirmedById: w.second.userId, noInterestConfirmedAt: AT,
      } as never });
    }
    await db.caseLawyer.create({ data: { caseId, lawyerId: w.admin.lawyerId } });
    return caseId;
  };

  beforeAll(async () => {
    await w.start();
    caseId = await file('A');
    twinId = await file('B');
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  /** Ölçü iki kez alınır: eklendiği hâliyle ve satırların yeri güncellemeyle değiştirildikten sonra. */
  const stable = async (table: string, read: () => Promise<unknown>, expected: unknown, column = 'caseId') => {
    expect(await read()).toEqual(expected);
    for (const n of [1, 4]) await db.$executeRawUnsafe(`UPDATE "${table}" SET "${column}" = "${column}" WHERE id LIKE $1`, `%-${n}-${w.suffix}`);
    expect(await read()).toEqual(expected);
  };
  const rowIds = (rows: { id: string }[]) => rows.map((row) => row.id).filter((value) => value.endsWith(w.suffix));

  it('dosya ayrıntısındaki gruplar', () => stable('CaseGroup', async () => rowIds((await get(`/cases/${caseId}`)).groups), ids('Agr')));

  it.each(['/cases/:id/debtors', '/cases/:id/debtors/notifications'])('borçlu paneli: %s', (path) =>
    stable('CaseDebtor', async () => rowIds(await get(path.replace(':id', caseId))), ids('Abo')));

  // Yeni gün üstte; aynı günde kimliği büyük olan (sonra yazılan) üstte
  it.each(['/cases/:id/collections', '/collections/case/:id'])('aynı günlü tahsilatlar: %s', (path) =>
    stable('Collection', async () => rowIds(await get(path.replace(':id', caseId))), ids('th', [...SORTED].reverse())));

  it('dosya ayrıntısındaki tahsilatlar', () =>
    stable('Collection', async () => rowIds((await get(`/cases/${caseId}`)).collections), ids('th', [...SORTED].reverse())));

  it('tahsilat geçmişi raporu', () =>
    stable('Collection', async () => rowIds((await get(`/reports/collection-history?caseId=${caseId}`)).collections), ids('th', [...SORTED].reverse())));

  it('dosya ayrıntısındaki alacak kalemleri', () =>
    stable('ClaimItem', async () => rowIds((await get(`/cases/${caseId}`)).claimItems), ids('Aal')));

  it('dekont listesindeki müvekkiller', () =>
    stable('CaseClient', async () => (await get(`/cases/${caseId}/receipts`)).clients.map((row: { name: string }) => row.name), SORTED.map((n) => `Muvekkil No${n}`)));

  it('UYAP doğrulama uyarıları', () => stable('CaseDebtor', async () => {
    const { warnings } = await get(`/uyap-export/validate/${caseId}`);
    return [order(warnings.join('\n'), 'Muvekkil'), order(warnings.join('\n'), 'Borclu')];
  }, [SORTED, SORTED]));

  it('UYAP aktarım listesinde dosyanın ilk müvekkili', () => stable('CaseClient', async () =>
    (await get('/uyap-export/exportable')).cases.find((row: { id: string }) => row.id === caseId).clientName, 'Muvekkil No1'));

  it('UYAP iç yapısı: müvekkil, borçlu, vekil ve alacak sırası', async () => {
    const { UyapXmlService } = await import('../../uyap/uyap-xml.service');
    const service = w.app.get(UyapXmlService, { strict: false });
    await stable('ClaimItem', async () => {
      const { xml } = await service.buildInternalCheckXml(twinId, w.tenantId, { actorUserId: w.admin.userId });
      return ['Muvekkil', 'Borclu', 'Vekil', 'Alacak'].map((kind) => order(xml, kind));
    }, [SORTED, SORTED, SORTED, SORTED]);
  });

  it.each(['CaseClient', 'CaseDebtor', 'CaseLawyer', 'ClaimItem'])('UYAP takip talebi eşleyicisi: %s', async (table) => {
    const { UyapCaseMapperService } = await import('../../uyap-export/uyap-case-mapper.service');
    const mapper = w.app.get(UyapCaseMapperService, { strict: false }) as unknown as { readExportableCase(caseId: string, tenantId: string): Promise<{ caseData: Record<string, { id: string }[]> }> };
    const [field, kind] = { CaseClient: ['caseClients', 'Bmv'], CaseDebtor: ['debtors', 'Bbo'], CaseLawyer: ['lawyers', 'Bav'], ClaimItem: ['claimItems', 'Bal'] }[table]!;
    await stable(table, async () => rowIds((await mapper.readExportableCase(twinId, w.tenantId)).caseData[field]), ids(kind));
  });

  it('UYAP takip talebi eşleyicisi: vade satırları', async () => {
    const { UyapCaseMapperService } = await import('../../uyap-export/uyap-case-mapper.service');
    const mapper = w.app.get(UyapCaseMapperService, { strict: false }) as unknown as { readExportableCase(caseId: string, tenantId: string): Promise<{ caseData: { dues: { id: string }[] } }> };
    for (const n of INSERTED) await db.due.create({ data: { id: id('vd', n), caseId: twinId, type: 'PRINCIPAL', amount: D(777.43), dueDate: AT, createdAt: AT } as never });
    await stable('Due', async () => rowIds((await mapper.readExportableCase(twinId, w.tenantId)).caseData.dues), ids('vd'));
  });

  describe('geçmiş ve raporlar', () => {
    const REVERSED = [...SORTED].reverse();
    const last = (kind: string) => id(kind, 5);
    beforeAll(async () => {
      const allowed = (await db.caseClient.findUniqueOrThrow({ where: { id: id('Amv', 1) } })).clientId;
      for (const n of INSERTED) {
        await db.caseLifecycle.create({ data: { id: id('gc', n), caseId, stage: 'INITIAL', action: 'NOTE_ADDED', description: `Not No${n}`, createdAt: AT } as never });
        await db.caseStatusHistory.create({ data: { id: id('dg', n), caseId, toStatus: 'DERDEST', createdAt: AT } });
        await db.riskReport.create({ data: { id: id('rr', n), caseId, overallScore: 40 + n, createdAt: AT } });
        await db.caseInstrument.create({ data: { id: id('ke', n), tenantId: w.tenantId, caseId, instrumentType: 'CEK', serialNo: `EV${n}`, issueDate: AT, amount: D(n), currency: 'TRY', createdAt: AT } as never });
        await db.lookupRisk.create({ data: { id: id('rs', n), tenantId: w.tenantId, code: `RS${n}`, name: `Risk No${n}`, sortOrder: 0 } });
        await db.case.create({ data: {
          id: id('ds', n), tenantId: w.tenantId, createdById: w.admin.userId, fileNumber: `DS${n}-${w.suffix}`, type: 'GENERAL_EXECUTION', status: 'ACTIVE',
          caseStatus: 'DERDEST', riskScore: 91, principalAmount: D(n), currency: 'TRY', caseDate: AT, startDate: AT, createdAt: AT,
        } as never });
        // Yüksek risk listesi yalnız mali kayıtları görülebilen dosyaları taşır
        await db.caseClient.create({ data: { caseId: id('ds', n), clientId: allowed, role: 'ALACAKLI' } });
      }
      await db.$executeRawUnsafe(`UPDATE "Case" SET "updatedAt" = $1 WHERE id LIKE $2`, AT, `ds-%-${w.suffix}`);
    });
    const only = (kind: string, rows: { id: string }[]) => rowIds(rows).filter((value) => value.startsWith(`${kind}-`));
    const detail = (field: string) => async () => rowIds((await get(`/cases/${caseId}`))[field]);

    it('dosya ayrıntısı: işlem geçmişi', () => stable('CaseLifecycle', detail('lifecycleEvents'), ids('gc', REVERSED)));
    it('dosya ayrıntısı: durum geçmişi', () => stable('CaseStatusHistory', detail('statusHistory'), ids('dg', REVERSED)));
    it('dosya ayrıntısı: son risk raporu', () => stable('RiskReport', detail('riskReports'), [last('rr')]));
    it('dosya ayrıntısı: kambiyo evrakı', () => stable('CaseInstrument', detail('instruments'), ids('ke', REVERSED)));
    it('dosya notları', () => stable('CaseLifecycle', async () => only('gc', await get(`/cases/${caseId}/notes`)), ids('gc', REVERSED)));
    it('dosya zaman çizelgesi', () => stable('CaseLifecycle', async () => only('gc', await get(`/cases/${caseId}/timeline`)), ids('gc', REVERSED)));
    it('durum geçmişi ucu', () => stable('CaseStatusHistory', async () => rowIds(await get(`/case-status/${caseId}/history`)), ids('dg', REVERSED)));
    it('risk raporu: son ve geçmiş', () => stable('RiskReport', async () => [(await get(`/risk/case/${caseId}/latest`)).id, rowIds(await get(`/risk/case/${caseId}/history`))], [last('rr'), ids('rr', REVERSED)]));

    const cases = (rows: { id: string }[]) => only('ds', rows);
    it('yüksek riskli dosyalar', () => stable('Case', async () => cases(await get('/risk/high-risk?limit=50')), ids('ds'), 'fileNumber'));
    it('durum etiketi raporu', () => stable('Case', async () =>
      cases((await get('/reports/durum-etiketi')).flatMap((group: { cases: { id: string }[] }) => group.cases)), ids('ds', REVERSED), 'fileNumber'));
    it('özetli dosya listesi raporu', () => stable('Case', async () => cases(await get('/reports/cases-with-summary')), ids('ds', REVERSED), 'fileNumber'));
    it('dosya listesi', () => stable('Case', async () => cases(await get('/cases?limit=100')), ids('ds', REVERSED), 'fileNumber'));
    it('risk özeti: aynı sıra numaralı risk sınıfları', () => stable('LookupRisk', async () =>
      order(JSON.stringify(await get('/reports/risk-summary')), 'Risk'), SORTED, 'code'));
  });
});
