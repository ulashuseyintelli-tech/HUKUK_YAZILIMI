import { randomUUID } from 'node:crypto';
import { Currency, Prisma, PrismaClient } from '@prisma/client';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';
import { accruing, INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';

/**
 * F07 R03 PR-1 — ödeme / iptal / mahsup / iade "tek kalan" testlerinin ortak sentetik dünyası (tek kullanımlık PostgreSQL).
 *
 * Bütün kayıtlar sentetiktir ve rastgele bir büro kimliği altında kurulur; `cleanup` yalnız o büroları siler.
 * Kurulan düzen:
 *  - yönetici: ADMIN hesabı + PARTNER avukat kartı (mahsup ve dağıtım kaydı yetkisi için gereken kapasite),
 *  - müvekkil + dosya + alacaklı ilişkisi + avans hesabı (dünyanın para biriminde; varsayılan TRY),
 *  - müvekkile ödenecek tutar (kayda geçmiş dağıtımın `CLIENT_PAYABLE` satırı) — gerçek mahsup komutunun kaynağı,
 *  - 1.000,00 tutarında masraf talebi (dünyanın para biriminde; varsayılan TRY; dağıtım için onaylı).
 * Kimseye mali izin YAZILMAZ (yönetici dahil; owner kararı 27.12.2026, soru 17-B / 51-B): test gereken kişiye `grantWorldFinance`, iki kişi
 * isteyen işleme `appointWorldFinanceAuthority` ile açıkça izin verir.
 * Mahsup satırları testlerde GERÇEK `ClientOffsetService` ile yazılır; iade uygulaması ya gerçek
 * `DispositionPostingService.post` ile (bkz. `seedApprovedReimbursement`) ya da ölçülen katman ödeme / iptal komutu
 * olduğunda doğrudan satırla (bkz. `seedPostedReimbursement`) kurulur.
 */
export const D = (value: string | number) => new Prisma.Decimal(value);

export interface RemainingWorld {
  tenantId: string;
  foreignTenantId: string;
  adminId: string;
  foreignAdminId: string;
  clientId: string;
  caseId: string;
  caseClientId: string;
  expenseRequestId: string;
  suffix: string;
  /** Dünyanın para birimi (dosya, avans hesabı, masraf talebi, tahsilat ve dağıtım). Verilmezse TRY. */
  currency?: Currency;
}

/** Dünyanın para birimi; eski çağıranlar için varsayılan TRY. */
const currencyOf = (w: Pick<RemainingWorld, 'currency'>): Currency => w.currency ?? 'TRY';

export async function createRemainingWorld(
  db: PrismaClient,
  options: { total?: string | number; status?: string; payable?: string | number; currency?: Currency } = {},
): Promise<RemainingWorld> {
  const currency: Currency = options.currency ?? 'TRY';
  const suffix = randomUUID().slice(0, 12);
  const tenantId = `f07p1-${suffix}`;
  const foreignTenantId = `${tenantId}-foreign`;
  await db.tenant.createMany({ data: [tenantId, foreignTenantId].map((id) => ({ id, slug: id, name: 'Synthetic F07 PR-1' })) });
  const mkUser = async (tenant: string, key: string, role: 'ADMIN' | 'USER' | 'VIEWER' = 'ADMIN') =>
    (await db.user.create({ data: { tenantId: tenant, email: `${key}-${suffix}@example.test`, name: 'Synthetic', surname: key, role } })).id;
  const adminId = await mkUser(tenantId, 'admin');
  const foreignAdminId = await mkUser(foreignTenantId, 'foreign');
  // Onay kararı iki tarafın da kimliği kanıtlı kişi olmasını ister (B03-b); numaralar üretilmiştir.
  await db.lawyer.create({ data: { tenantId, name: 'Synthetic', surname: 'Partner', lawyerRank: 'PARTNER', userId: adminId, tckn: '10000000146' } });
  const clientId = (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Client' } })).id;
  const caseId = (await db.case.create({ data: { tenantId, type: 'GENERAL_EXECUTION', fileNumber: `F07P1-${suffix}`, clientId, currency } })).id;
  const caseClientId = (await db.caseClient.create({ data: { caseId, clientId, role: 'ALACAKLI' } })).id;
  await db.caseBalance.create({ data: { tenantId, caseId, balance: 0, currency } });
  const expenseRequestId = (await db.expenseRequest.create({
    data: {
      tenantId, caseId, clientId, createdById: adminId, totalAmount: D(options.total ?? 1000), paidTotal: D(0), currency,
      status: (options.status ?? 'SENT') as never, expenseApprovalStatus: 'APPROVED',
    },
  })).id;
  const world: RemainingWorld = { tenantId, foreignTenantId, adminId, foreignAdminId, clientId, caseId, caseClientId, expenseRequestId, suffix, currency };
  // YR-4b: tahsilatın anapara / faiz ayrımı doğrulanamayan dosyada ekstre üretilmez; bu dünyanın dosyası kayıtlı faizsizdir.
  await seedClaimItem(db, world, 'ATTORNEY_FEE', Number(options.payable ?? 5000), INTEREST_FREE);
  await seedPostedDisposition(db, world, [{ type: 'CLIENT_PAYABLE', amount: options.payable ?? 5000 }]);
  return world;
}

/**
 * Para birimi başına ekstre, anaparası olmayan / faizsiz dosyanın faizini ölçemediği için durur (`E2_INTEREST_NOT_PROVEN`). Dünyanın dosyasını faizli
 * anaparaya çevirir; faiz tahsilat gününde başlar, dolayısıyla tahsilatın faiz payı sıfırdır.
 */
export async function chargeInterestFromCollection(db: PrismaClient, w: RemainingWorld, day: string): Promise<void> {
  await db.claimItem.deleteMany({ where: { tenantId: w.tenantId, caseId: w.caseId } });
  await db.collection.updateMany({ where: { tenantId: w.tenantId, caseId: w.caseId }, data: { date: new Date(`${day}T09:00:00Z`) } });
  await db.ledgerEntry.updateMany({ where: { tenantId: w.tenantId, caseId: w.caseId }, data: { entryDate: new Date(`${day}T09:00:00Z`) } });
  await seedClaimItem(db, w, 'PRINCIPAL', 10_000, accruing(day));
}

/** Aynı büroda ek hesap (rol verilen; kart / ilişki çağıran tarafından kurulur). */
export async function createWorldUser(db: PrismaClient, w: RemainingWorld, key: string, role: 'ADMIN' | 'USER' | 'VIEWER' = 'USER'): Promise<string> {
  return (await db.user.create({ data: { tenantId: w.tenantId, email: `${key}-${w.suffix}@example.test`, name: 'Synthetic', surname: key, role } })).id;
}

/** Adı verilen kişilere YALNIZ bu dünyanın müvekkilinin mali bilgisini görme izni. */
export async function grantWorldFinance(db: PrismaClient, w: RemainingWorld, ...userIds: string[]): Promise<void> {
  if (!userIds.length) throw new Error('Mali izin testi: kullanıcı verilmedi.');
  for (const userId of userIds) await grantClientFinance(db, w.tenantId, userId, w.clientId);
}

/**
 * İki kişi isteyen mali işlem için hak sahipleri: yönetici mali yetki sahibi, `secondUserId` ikinci mali yetkili olur; verilmezse kartı ve TCKN'si
 * olan ayrı bir ortak hesap açılır. İkinci yetkilinin kimliğini döner. Görme izni VERMEZ.
 */
export async function appointWorldFinanceAuthority(db: PrismaClient, w: RemainingWorld, secondUserId?: string): Promise<string> {
  const second = secondUserId ?? await createWorldPartner(db, w, 'ikinci-mali');
  await appointFinanceManager(db, w.tenantId, w.adminId);
  await appointSecondFinanceApprover(db, w.tenantId, second);
  return second;
}

type LineSeed = { type: 'CLIENT_PAYABLE' | 'FIRM_EXPENSE_REIMBURSEMENT' | 'CLIENT_EXPENSE_REIMBURSEMENT'; amount: string | number };

async function seedCollection(db: PrismaClient, w: RemainingWorld, amount: Prisma.Decimal): Promise<string> {
  const { id } = await db.collection.create({
    data: {
      tenantId: w.tenantId, caseId: w.caseId, idempotencyKey: `f07p1-col-${randomUUID()}`, amount, currency: currencyOf(w), type: 'TAHSILAT',
      channel: 'BANKA', sourceType: 'MANUAL', status: 'CONFIRMED', confirmedAt: new Date(), date: new Date(), createdById: w.adminId,
    } as never,
  });
  // Soru 50-A: mahsup kaydı olmayan tahsilat ekstreyi ve hesabı durdurur
  await db.ledgerEntry.create({ data: { tenantId: w.tenantId, caseId: w.caseId, collectionId: id, entryType: 'PAYMENT', status: 'CONFIRMED', amount, currency: currencyOf(w), entryDate: new Date() } });
  return id;
}

/** Kayda geçmiş (POSTED) dağıtım + satırları; satır kimliklerini verilen sırayla döner. */
export async function seedPostedDisposition(db: PrismaClient, w: RemainingWorld, lines: LineSeed[]): Promise<{ dispositionId: string; lineIds: string[] }> {
  const total = lines.reduce((sum, line) => sum.plus(line.amount), D(0));
  const collectionId = await seedCollection(db, w, total);
  const dispositionId = (await db.collectionDisposition.create({
    data: {
      tenantId: w.tenantId, caseId: w.caseId, collectionId, caseClientId: w.caseClientId, beneficiaryScope: 'SINGLE_CASE_CLIENT',
      status: 'POSTED', totalAmount: total, currency: currencyOf(w), createdById: w.adminId, postedById: w.adminId, postedAt: new Date(),
    } as never,
  })).id;
  const lineIds: string[] = [];
  for (const line of lines) {
    lineIds.push((await db.collectionDispositionLine.create({
      data: {
        dispositionId, type: line.type, amount: D(line.amount),
        ...(line.type === 'CLIENT_PAYABLE' ? { caseClientId: w.caseClientId } : { expenseRequestId: w.expenseRequestId }),
      } as never,
    })).id);
  }
  return { dispositionId, lineIds };
}

/**
 * Kayda geçmiş iade uygulaması (APPLY) — doğrudan satır. Ölçülen katman ödeme / iptal komutudur; gerçek `post` yarış
 * testinde ayrıca çalıştırılır. Dönen `reverse()` aynı satırın tam tutarlı ters kaydını (REVERSAL) yazar.
 */
export async function seedPostedReimbursement(db: PrismaClient, w: RemainingWorld, amount: string | number) {
  const { dispositionId, lineIds } = await seedPostedDisposition(db, w, [{ type: 'FIRM_EXPENSE_REIMBURSEMENT', amount }]);
  const base = {
    tenantId: w.tenantId, caseId: w.caseId, expenseRequestId: w.expenseRequestId, collectionDispositionId: dispositionId,
    collectionDispositionLineId: lineIds[0], amount: D(amount), currency: currencyOf(w), reimbursementScope: 'FIRM_FRONTED' as const, createdById: w.adminId,
  };
  const application = await db.collectionDispositionExpenseApplication.create({ data: { ...base, kind: 'APPLY' } });
  return {
    applicationId: application.id,
    reverse: () => db.collectionDispositionExpenseApplication.create({
      data: { ...base, kind: 'REVERSAL', reversesApplicationId: application.id, reason: 'Synthetic full reversal fixture' },
    }),
  };
}

/** Ortak (PARTNER) kartı olan ikinci hesap: dağıtım onayında talep edenden FARKLI karar veren kişi. */
export async function createWorldPartner(db: PrismaClient, w: RemainingWorld, key: string): Promise<string> {
  const userId = await createWorldUser(db, w, key);
  await db.lawyer.create({ data: { tenantId: w.tenantId, name: 'Synthetic', surname: key, lawyerRank: 'PARTNER', userId, tckn: '20000000046' } });
  return userId;
}

/** Bekletilen (HELD_PENDING_DISTRIBUTION) dağıtım + gerçek `DispositionPostingService.recommend` çağrısının satırları. */
export async function seedHeldReimbursement(db: PrismaClient, w: RemainingWorld, amount: string | number) {
  const collectionId = await seedCollection(db, w, D(amount));
  const dispositionId = (await db.collectionDisposition.create({
    data: {
      tenantId: w.tenantId, caseId: w.caseId, collectionId, beneficiaryScope: 'SINGLE_CASE_CLIENT', caseClientId: w.caseClientId,
      status: 'HELD_PENDING_DISTRIBUTION', totalAmount: D(amount), currency: currencyOf(w), createdById: w.adminId,
    } as never,
  })).id;
  const lines = [{ type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: String(amount), expenseRequestId: w.expenseRequestId, caseClientId: w.caseClientId }];
  return { dispositionId, lines };
}

/**
 * Onaylanmış, henüz kayda geçmemiş (DISTRIBUTION_APPROVED) masraf iadesi dağıtımı — gerçek `post` çağrısının girdisi.
 * `advance` verilirse iadeden ÖNCE yazılan ikinci bir satır taşır: dosyanın avansına giden pay (OFFSET_CLIENT_ADVANCE).
 */
export async function seedApprovedReimbursement(db: PrismaClient, w: RemainingWorld, amount: string | number, advance: string | number = 0): Promise<string> {
  const total = D(amount).plus(advance);
  const collectionId = await seedCollection(db, w, total);
  const approval = await db.officeApprovalRequest.create({
    data: {
      tenantId: w.tenantId, actionCode: 'COLLECTION_DISPOSITION_POST', targetType: 'COLLECTION_DISPOSITION', targetRef: 'pending',
      requesterUserId: w.adminId, approverUserId: w.adminId, status: 'APPROVED', decidedAt: new Date(), savedIntent: {},
      payloadHash: `f07p1-${randomUUID()}`,
    } as never,
  });
  return (await db.collectionDisposition.create({
    data: {
      tenantId: w.tenantId, caseId: w.caseId, collectionId, beneficiaryScope: 'SINGLE_CASE_CLIENT', caseClientId: w.caseClientId,
      status: 'DISTRIBUTION_APPROVED', totalAmount: total, currency: currencyOf(w), approvalRequestId: approval.id, approvedById: w.adminId,
      lines: { create: [
        ...(D(advance).gt(0) ? [{ type: 'OFFSET_CLIENT_ADVANCE', amount: D(advance) }] : []),
        { type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: D(amount), expenseRequestId: w.expenseRequestId, caseClientId: w.caseClientId },
      ] },
    } as never,
  })).id;
}

export function offsetDto(w: RemainingWorld, amount: string | number, key: string) {
  return {
    clientId: w.clientId, currency: currencyOf(w), payableCaseId: w.caseId, payableCaseClientId: w.caseClientId,
    expenseCaseId: w.caseId, expenseRequestId: w.expenseRequestId, amount: String(amount), idempotencyKey: `${key}-${w.suffix}`,
  };
}

/** Büronun mali izleri (yan etki ölçümü). Yevmiye fişleri türüne göre ayrılır; mahsup ve iade fişleri ödeme fişi sayılmaz. */
export async function remainingFootprint(db: PrismaClient, w: RemainingWorld) {
  const tenantId = w.tenantId;
  const [request, payments, ledger, balance, journals, audits, offsets, applications, tasks] = await Promise.all([
    db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } }),
    db.expensePayment.findMany({ where: { expenseRequestId: w.expenseRequestId }, orderBy: { id: 'asc' } }),
    db.balanceLedger.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    db.caseBalance.findUniqueOrThrow({ where: { caseId: w.caseId } }),
    db.accountingJournalEntry.findMany({ where: { tenantId }, select: { id: true, entryType: true }, orderBy: { id: 'asc' } }),
    db.expenseAuditLog.findMany({ where: { expenseRequestId: w.expenseRequestId }, orderBy: { id: 'asc' } }),
    db.clientOffset.findMany({ where: { tenantId }, select: { id: true, kind: true, amount: true }, orderBy: { id: 'asc' } }),
    db.collectionDispositionExpenseApplication.findMany({ where: { tenantId }, select: { id: true, kind: true, amount: true }, orderBy: { id: 'asc' } }),
    db.task.findMany({ where: { tenantId }, select: { id: true, status: true, resolutionType: true }, orderBy: { id: 'asc' } }),
  ]);
  return {
    status: request.status,
    paidTotal: request.paidTotal.toFixed(2),
    responseNotes: request.responseNotes,
    payments: payments.map((p) => p.amount.toFixed(2)),
    ledger: ledger.map((l) => `${l.type}:${new Prisma.Decimal(l.amount).toFixed(2)}`),
    balance: new Prisma.Decimal(balance.balance).toFixed(2),
    paymentJournals: journals.filter((j) => j.entryType === 'EXPENSE_PAYMENT_RECORDED').length,
    journals: journals.length,
    audits: audits.map((a) => a.action),
    offsets: offsets.map((o) => `${o.kind}:${o.amount.toFixed(2)}`),
    applications: applications.map((a) => `${a.kind}:${a.amount.toFixed(2)}`),
    tasks: tasks.map((t) => `${t.status}:${t.resolutionType ?? ''}`),
  };
}

/** Yalnız bu dünyanın bürolarını siler (bağımlı satırlar önce). */
export async function cleanupRemainingWorld(db: PrismaClient, w: RemainingWorld): Promise<void> {
  const tenantId = w.tenantId;
  const quiet = (work: Promise<unknown>) => work.catch(() => undefined);
  await quiet(db.collectionDispositionExpenseApplication.deleteMany({ where: { tenantId } }));
  await quiet(db.clientOffset.deleteMany({ where: { tenantId } }));
  await quiet(db.expensePaymentReversal.deleteMany({ where: { tenantId } }));
  await quiet(db.accountingJournalLine.deleteMany({ where: { tenantId } }));
  await quiet(db.accountingJournalEntry.deleteMany({ where: { tenantId } }));
  await quiet(db.balanceLedger.deleteMany({ where: { tenantId } }));
  await quiet(db.collectionDispositionLine.deleteMany({ where: { disposition: { tenantId } } }));
  await quiet(db.collectionDisposition.deleteMany({ where: { tenantId } }));
  await quiet(db.officeApprovalRequest.deleteMany({ where: { tenantId } }));
  await quiet(db.ledgerEntry.deleteMany({ where: { tenantId } }));
  await quiet(db.collection.deleteMany({ where: { tenantId } }));
  await quiet(db.expenseRequest.deleteMany({ where: { tenantId } }));
  await quiet(db.caseBalance.deleteMany({ where: { tenantId } }));
  await quiet(db.claimItem.deleteMany({ where: { tenantId } }));
  await db.taskHistoryEvent.deleteMany({ where: { tenantId } });
  await quiet(db.task.deleteMany({ where: { tenantId } }));
  await quiet(db.auditLog.deleteMany({ where: { tenantId } }));
  await quiet(db.permissionGrant.deleteMany({ where: { tenantId } }));
  await quiet(db.case.deleteMany({ where: { tenantId } }));
  await quiet(db.client.deleteMany({ where: { tenantId } }));
  await quiet(db.lawyer.deleteMany({ where: { tenantId } }));
  await quiet(db.user.deleteMany({ where: { tenantId: { in: [tenantId, w.foreignTenantId] } } }));
  await quiet(db.tenant.deleteMany({ where: { id: { in: [tenantId, w.foreignTenantId] } } }));
}

/** Biçimi belli rastgele değerler: ISO zaman, UUID, bu dünyanın `f07p1-c29d777e-892` eki (UUID'nin ilk 12 karakteri), sha256 özeti, cuid. */
const RANDOM_VALUE = new RegExp([
  String.raw`\d{4}-\d\d-\d\dT[\d:.]+Z`,
  '(?<![0-9a-f])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-f])',
  '(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{3}(?![0-9a-f])',
  '(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])',
  '(?<![0-9a-z])c[0-9a-z]{24}(?![0-9a-z])',
].join('|'), 'gi');

/** Rastgele değerler çıkarılmış yanıt metni. Tek başına gizlilik kanıtı değildir: `amountTraces` kullanılır. */
const withoutRandomValues = (body: unknown): string => JSON.stringify(body).replace(RANDOM_VALUE, '*');

/**
 * Yanıtta gizli tutarın izi (owner kararı 27.12.2026, satır 88). Kuruşlu tutar YANITIN BÜTÜN METNİNDE aranır; kimlik, özet ve saat dahil hiçbir
 * yer dışarıda kalmaz, kuruşlu yazım da rastgele değerle çakışmaz. Ek olarak tam kısım (777, 1777 içinde de) rastgele değerler çıkarılmış
 * metinde aranır. `amount` iki ondalıklı yazılır: '777.43'. Dönen liste boş olmalıdır.
 */
export function amountTraces(body: unknown, amount: string): string[] {
  const [whole, cents] = amount.split('.');
  if (!whole || !/^\d\d$/.test(cents ?? '')) throw new Error('amountTraces: tutar iki ondalıklı yazılır');
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, '.');
  const [text, stripped] = [JSON.stringify(body) ?? '', withoutRandomValues(body) ?? ''];
  return [
    ...[`${whole}.${cents}`, `${whole},${cents}`, `${grouped},${cents}`].filter((form) => text.includes(form)),
    ...[whole, grouped].filter((form) => stripped.includes(form)),
  ];
}
