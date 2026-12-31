import { readFileSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as request from 'supertest';
import { f03TestRole } from '../../../common/__tests__/f03-test-role';
import { BALANCE_LEDGER_OWNER_ACTION_CODE, BALANCE_LEDGER_OWNER_TARGET_TYPE } from '../../office-approval/ledger-correction-approval';

/**
 * Soru 17 (B) + 48 (B) kabul dünyası: gerçek AppModule + HTTP + PostgreSQL; bütün kayıtlar sentetiktir.
 *
 * Üç dosya: `KA` yalnız A müvekkilinin, `KB` yalnız B'nin, `KAB` ikisinin ortak dosyası. A'nın bütün tutarları tam liradır, B'ninkiler
 * kuruşludur (…,37 gibi). Bu yüzden B'nin tutarı, B'yi içeren HERHANGİ bir toplam ve bundan çıkarılmış fark da kuruşlu görünür: sızıntı
 * tek tek toplam sayılmadan bulunur. B'nin serbest metinleri `SIZINTI` sözcüğünü, A'nınkiler `GORUNUR` sözcüğünü taşır.
 */
export type Person = { userId: string; lawyerId: string; token: string };
/** Anahtarlar burada yazılıdır: kaynak modül, kısıtlı profil bayrağı `start()` içinde konmadan yüklenmemelidir (bayrak yüklenirken okunur). */
const CLIENT_FINANCE_MANAGE_KEY = 'office.client_finance.manage';
const SECOND_FINANCE_APPROVER_KEY = 'office.finance.second_approver';
export const FINANCE_KEY = (clientId: string) => `office.client_finance.view:${clientId}`;
const D = (value: number) => new Prisma.Decimal(value);
const B_WORD = 'SIZINTI';
export const A_WORD = 'GORUNUR';

/** Kuruşlu, bin liradan büyük tutar: B'nin tutarı ya da B'yi içeren toplam / fark. */
const B_AMOUNTS = /(?<![\d.,])(?:\d{4,}|\d{1,3}(?:[.,]\d{3})+)[.,](?!0{1,2}(?!\d))\d{1,2}(?!\d)/g;
const OFFICIAL_TARIFF_AMOUNTS = ['2025', '2026'].flatMap((year) =>
  (readFileSync(join(__dirname, `../../../config/tariffs/${year}.yaml`), 'utf8').match(/(?<=(?:amount|fixed|rate): *)\d+(?:\.\d+)?/g) ?? []).map(Number));

export class ClientFinanceWorld {
  readonly suffix = randomUUID().slice(0, 8);
  readonly tenantId = `mali-izin-${this.suffix}`;
  app!: INestApplication;
  server: any;
  a!: string; b!: string;
  ka!: string; kb!: string; kab!: string; kaa!: string;
  admin!: Person; partner!: Person; second!: Person;
  /** B'nin mali kayıtlarının kimlikleri: kimlik de varlığı açar. */
  readonly secretIds = new Map<string, string>();
  /** Yol parametresine denenecek öteki kimlikler. */
  readonly ids = new Map<string, string>();
  private restricted?: PrismaClient;
  private f03?: ReturnType<typeof f03TestRole>;
  private readonly connect = Socket.prototype.connect;

  constructor(readonly db: PrismaClient, private readonly url: string, readonly limited: boolean) {}

  async start() {
    const { db } = this;
    // Uçların tümü taranır: hiçbiri yerel makinenin dışına çıkamaz.
    const connect = this.connect;
    Socket.prototype.connect = function guarded(this: Socket, ...args: any[]) {
      const first = Array.isArray(args[0]) ? args[0][0] : args[0];
      const host = typeof first === 'object' ? first?.host : typeof args[1] === 'string' ? args[1] : undefined;
      if (host && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
        process.nextTick(() => this.destroy(new Error('Test ağı kapalı')));
        return this;
      }
      return (connect as any).apply(this, args);
    } as never;
    process.env.HUKUK_INTERACTIVE_ONLY = '1';
    process.env.JWT_SECRET = randomUUID() + randomUUID();
    process.env.DATABASE_URL = this.url;
    if (this.limited) {
      await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS f03_guard CASCADE');
      this.f03 = f03TestRole(db, this.url);
      await this.f03.create();
      await this.f03.install();
      await this.f03.grantPending();
      process.env.HUKUK_F03_LIMITED_WRITES = '1';
      process.env.DATABASE_URL = this.f03.url;
      this.restricted = new PrismaClient({ datasources: { db: { url: this.f03.url } } });
    }
    const { AppModule } = await import('../../../app.module');
    const { PrismaService } = await import('../../../prisma/prisma.service');
    Logger.overrideLogger(false);
    let builder = Test.createTestingModule({ imports: [AppModule] });
    if (this.restricted) builder = builder.overrideProvider(PrismaService).useValue(this.restricted);
    this.app = (await builder.compile()).createNestApplication({ logger: false });
    this.app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    this.app.setGlobalPrefix('api');
    await this.app.listen(0, '127.0.0.1');
    this.server = this.app.getHttpServer();
    await db.tenant.create({ data: { id: this.tenantId, slug: this.tenantId, name: 'Sentetik mali izin bürosu' } });
    const password = randomUUID();
    this.admin = await this.person('yonetici', 'ADMIN', 'PARTNER', '10000000146', password);
    this.partner = await this.person('ortak', 'USER', 'PARTNER', '20000000046', password);
    this.second = await this.person('ikinci', 'USER', 'PARTNER', '30000000014', password);
    await this.seed();
  }

  async stop() {
    const { db, tenantId } = this;
    try {
      await this.app?.close();
      await this.restricted?.$disconnect();
      // Sentetik büro: bağlı satırların tümü kiracıyla birlikte, tetikleyici sırası aranmadan silinir.
      const tables = await db.$queryRaw<{ table_name: string }[]>`SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'tenantId' ORDER BY table_name`;
      await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
        for (const { table_name } of tables) await tx.$executeRawUnsafe(`DELETE FROM public."${table_name}" WHERE "tenantId" = $1`, tenantId);
        await tx.$executeRawUnsafe(`DELETE FROM public."Tenant" WHERE id = $1`, tenantId);
        // Büro sütunu olmayan bağlı satırlar (ödeme, kalem, karar kaydı…): üst kaydı silinen gider; zincir bitene kadar yinelenir.
        const links = await tx.$queryRaw<{ child: string; col: string; parent: string; key: string }[]>`
          SELECT c.relname AS child, a.attname AS col, p.relname AS parent, k.attname AS key
          FROM pg_constraint f JOIN pg_class c ON c.oid = f.conrelid JOIN pg_class p ON p.oid = f.confrelid
          JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = f.conkey[1] JOIN pg_attribute k ON k.attrelid = p.oid AND k.attnum = f.confkey[1]
          WHERE f.contype = 'f' AND f.connamespace = 'public'::regnamespace AND cardinality(f.conkey) = 1 AND f.confdeltype <> 'n'
            AND NOT EXISTS (SELECT 1 FROM pg_attribute t WHERE t.attrelid = c.oid AND t.attname = 'tenantId' AND NOT t.attisdropped)
          ORDER BY 1, 2`;
        for (let removed = 1; removed > 0;) {
          removed = 0;
          for (const { child, col, parent, key } of links) removed += await tx.$executeRawUnsafe(
            `DELETE FROM public."${child}" c WHERE c."${col}" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public."${parent}" p WHERE p."${key}" = c."${col}")`);
        }
      });
    } finally {
      Socket.prototype.connect = this.connect;
      await this.f03?.drop();
    }
  }

  async person(name: string, role: 'ADMIN' | 'USER', lawyerRank: 'PARTNER' | 'LAWYER', tckn: string, password: string = randomUUID()): Promise<Person> {
    const email = `${name}-${this.suffix}@example.test`;
    const user = await this.db.user.create({ data: { tenantId: this.tenantId, email, name: 'Sentetik', surname: name, role, passwordHash: await bcrypt.hash(password, 4) } });
    const card = await this.db.lawyer.create({ data: { tenantId: this.tenantId, userId: user.id, name: 'Sentetik', surname: name, email, lawyerRank, tckn } });
    const login = await request(this.server).post('/api/auth/login').send({ email, password, tenantSlug: this.tenantId });
    expect(login.status).toBe(201);
    return { userId: user.id, lawyerId: card.id, token: login.body.token };
  }

  /** Bir müvekkilin bir dosyadaki bütün mali izleri. `secret` = B (kuruşlu tutar, SIZINTI metni, kimlikler gizli). */
  private async finance(caseId: string, clientId: string, caseClientId: string, tag: string, secret: boolean) {
    const { db, tenantId } = this;
    const cents = secret ? 0.37 : 0;
    const word = secret ? B_WORD : A_WORD;
    const keep = (name: string, id: string) => { this.ids.set(`${name}:${tag}`, id); if (secret) this.secretIds.set(`${name}:${tag}`, id); return id; };
    const actor = this.admin.userId;
    const expense = keep('expense', (await db.expenseRequest.create({
      data: {
        tenantId, caseId, clientId, createdById: actor, totalAmount: D(7100 + cents), paidTotal: D(2100 + cents), status: 'SENT', sentAt: new Date(),
        dueDate: new Date(Date.now() - 86_400_000), notes: `${word} masraf notu`,
        requestItems: { create: [{ itemCode: 'TEBLIGAT_GIDERI', label: `${word} kalemi`, suggestedAmount: D(7100 + cents), finalAmount: D(7100 + cents) }] },
        payments: { create: [{ amount: D(2100 + cents), paymentDate: new Date(), method: 'CASH', notes: `${word} ödemesi` }] },
        auditLogs: { create: [{ action: 'CREATED', details: { totalAmount: 7100 + cents }, userId: actor }] },
      } as never,
    })).id);
    const pending = keep('pendingExpense', (await db.expenseRequest.create({
      data: { tenantId, caseId, clientId, createdById: actor, totalAmount: D(1500 + cents), status: 'PENDING', expenseApprovalStatus: 'PENDING_APPROVAL' } as never,
    })).id);
    keep('approval', (await db.officeApprovalRequest.create({
      data: {
        tenantId, actionCode: 'EXPENSE_REQUEST_CREATE_MANUAL', targetType: 'ExpenseRequest', targetRef: pending, requesterUserId: this.second.userId,
        savedIntent: { caseId, clientId, totalAmount: 1500 + cents, note: `${word} niyet` }, payloadHash: `h-${tag}-${this.suffix}`, reason: `${word} gerekçe`,
      },
    })).id);
    const balance = await db.caseBalance.upsert({
      where: { caseId }, create: { tenantId, caseId, balance: D(3300 + cents) }, update: { balance: { increment: D(3300 + cents) } },
    });
    const ledger = keep('ledger', (await db.balanceLedger.create({
      data: { tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount: D(3300 + cents), source: 'manual', description: `${word} elle avans`, createdById: actor },
    })).id);
    await db.balanceLedgerOwner.create({ data: { tenantId, balanceLedgerId: ledger, clientId, basis: 'SELECTED', createdById: actor } });
    const collection = (await db.collection.create({
      data: {
        tenantId, caseId, idempotencyKey: `c-${tag}-${this.suffix}`, amount: D(9000), type: 'TAHSILAT', channel: 'BANKA', sourceType: 'MANUAL',
        status: 'CONFIRMED', confirmedAt: new Date(), date: new Date(), createdById: actor,
      } as never,
    })).id;
    // Ürünün yazdığı her tahsilatın mahsup kaydı vardır; olmayanı belgeyi herkese durdurur (soru 50-A)
    await db.ledgerEntry.create({ data: { tenantId, caseId, collectionId: collection, entryType: 'PAYMENT', status: 'CONFIRMED', amount: D(9000), currency: 'TRY', entryDate: new Date() } });
    const disposition = keep('disposition', (await db.collectionDisposition.create({
      data: {
        tenantId, caseId, collectionId: collection, caseClientId, beneficiaryScope: 'SINGLE_CASE_CLIENT', status: 'POSTED', totalAmount: D(9000),
        createdById: actor, postedById: actor, postedAt: new Date(), manualReversalRequiredAt: new Date(), manualReversalReason: `${word} dağıtımı`,
        lines: { create: [{ type: 'CLIENT_PAYABLE', amount: D(6600 + cents), caseClientId }, { type: 'CONTRACTUAL_FEE_WITHHELD', amount: D(2400 - cents) }] },
      } as never,
    })).id);
    const payout = keep('payout', (await db.clientPayout.create({
      data: { tenantId, caseId, caseClientId, amount: D(1200 + cents), idempotencyKey: `p-${tag}-${this.suffix}`, paidById: actor, note: `${word} ödeme` },
    })).id);
    keep('manualReversal', (await db.clientPayoutManualReversal.create({
      data: { tenantId, caseId, caseClientId, amount: D(1200 + cents), dedupeKey: `m-${tag}-${this.suffix}`, clientPayoutId: payout, note: `${word} ters kayıt` },
    })).id);
    keep('fee', (await db.caseFeeAgreement.create({
      data: { tenantId, caseClientId, feeType: 'FLAT_AMOUNT', flatAmount: D(5400 + cents), status: 'ACTIVE', note: `${word} ücret` },
    })).id);
    const statement = (suffix: string, statementCase: string | null) => db.clientStatement.create({
      data: {
        tenantId, caseId: statementCase, clientId, periodStart: new Date('2026-11-01'), periodEnd: new Date('2026-11-30T23:59:59Z'), openingBalance: D(0),
        closingBalance: D(4700 + cents), generatedById: actor, note: `${word} ekstre ${suffix}`,
        lines: { create: [{ lineDate: new Date('2026-11-05'), lineType: 'ADVANCE_CREDIT', credit: D(4700 + cents), runningBalance: D(4700 + cents), caseId, caseClientId, note: `${word} satır` }] },
      } as never,
    });
    keep('statement', (await statement('dosya', caseId)).id);
    keep('clientStatement', (await statement('genel', null)).id);
    keep('offset', (await db.clientOffset.create({
      data: {
        tenantId, clientId, amount: D(1100 + cents), kind: 'APPLY', payableCaseId: caseId, payableCaseClientId: caseClientId, expenseCaseId: caseId,
        expenseRequestId: expense, idempotencyKey: `o-${tag}-${this.suffix}`, createdById: actor, reason: `${word} mahsup`,
      },
    })).id);
    keep('clientApproval', (await db.clientApprovalRequest.create({
      data: { tenantId, caseId, clientId, subjectType: 'EXPENSE_REQUEST', subjectId: expense, subjectLabel: `${word} onayı`, title: `${word} ${7100 + cents}`, requestedById: actor },
    })).id);
    keep('block', (await db.expenseBlockReason.create({
      data: { tenantId, caseId, expenseRequestId: expense, blockedActionCode: 'BANK_QUERY', reasonCode: 'PAYMENT_NOT_RECEIVED', note: `${word} engel`, createdById: actor },
    })).id);
    for (const type of ['MASRAF_ISTEK', 'MASRAF_GERCEKLESEN', 'PAYMENT_INFO', 'STATEMENT_READY']) {
      keep(`notification-${type}`, (await db.clientNotification.create({
        data: { tenantId, clientId, caseId, channel: 'EMAIL', type, subject: `${word} ${7100 + cents} TL`, body: `${word} ${7100 + cents} TL`, status: 'FAILED', errorMessage: `${word} hata`, sentById: actor },
      })).id);
    }
    // Serbest metinli bildirim: kaydı görünür kalabilir, metni görünmez.
    await db.clientNotification.create({ data: { tenantId, clientId, caseId, channel: 'EMAIL', type: 'DIGER', subject: `${word} ${7100 + cents}`, body: `${word} ${7100 + cents}`, status: 'SENT', sentAt: new Date(), sentById: actor } });
    for (const [entryType, sourceType, sourceId] of [['EXPENSE_REQUEST_RECORDED', 'EXPENSE_REQUEST', expense], ['CLIENT_PAYOUT_RECORDED', 'CLIENT_PAYOUT', payout]] as const) {
      keep(`journal-${entryType}`, (await db.accountingJournalEntry.create({
        data: {
          tenantId, caseId, entryType, sourceType, sourceId, sourceAction: 'RECORD', idempotencyKey: `j-${entryType}-${tag}-${this.suffix}`, postedById: actor,
          lines: { create: [
            { tenantId, lineNo: 1, accountCode: 'CLIENT_PAYABLE', direction: 'DEBIT', amount: D(1200 + cents), caseId, clientId, caseClientId },
            { tenantId, lineNo: 2, accountCode: 'CASH_CLEARING', direction: 'CREDIT', amount: D(1200 + cents), caseId, clientId, caseClientId },
          ] },
        },
      })).id);
    }
    // 8-A dekontu: yalnız kaydı kurulur; dosyası diskte yoktur (içerik ucu burada ölçülmez).
    const receipt = keep('receipt', (await db.caseDocument.create({
      data: { caseId, documentType: 'OTHER', title: `${word} dekontu`, mimeType: 'application/pdf', metadata: { kind: 'OFFICE_RECEIPT', clientId, uploadedById: actor, fileName: `${word}.pdf`, sha256: tag } },
    })).id);
    await db.auditLog.createMany({ data: [
      { tenantId, userId: actor, action: 'CASE_RECEIPT_UPLOADED', entityType: 'CaseDocument', entityId: receipt, description: 'Dosyaya dekont yüklendi', metadata: { caseId, clientId } },
      { tenantId, userId: actor, action: 'CREATE', entityType: 'ClientOffset', entityId: this.ids.get(`offset:${tag}`)!, description: `${word} mahsup (${1100 + cents} TRY)`, metadata: { amount: String(1100 + cents), clientId } },
      { tenantId, userId: actor, action: 'CREATE', entityType: 'ClientPayout', entityId: payout, description: `${word} ödeme (${1200 + cents} TRY)`, metadata: { amount: String(1200 + cents) } },
      { tenantId, userId: actor, action: 'CREATE', entityType: 'OFFICE_APPROVAL', entityId: this.ids.get(`approval:${tag}`)!, description: `${word} onay`, metadata: { targetType: 'ExpenseRequest', targetRef: pending } },
    ] as never });
    // Görev satırı iş takibi için görünür kalır; kimliği gizli sayılmaz, metni ve masrafla ilgisi gizlenir.
    this.ids.set(`task:${tag}`, (await db.task.create({
      data: { tenantId, caseId, clientId, createdById: actor, title: `Masraf takibi - ${word}`, description: `${7100 + cents} TL masraf talebi müvekkile gönderildi`, dedupeKey: `EXPENSE_OVERDUE:${expense}` } as never,
    })).id);
    const disclosure = keep('disclosure', (await db.clientFinancialDisclosure.create({ data: { tenantId, caseId, caseClientId, collectionDispositionId: disposition } })).id);
    keep('disclosureVersion', (await db.clientFinancialDisclosureVersion.create({
      data: {
        tenantId, disclosureId: disclosure, version: 1, status: 'PUBLISHED', publishedAt: new Date(), sourceCollectionId: collection, sourceCollectionAmount: D(9000),
        sourceCollectionDate: new Date(), dispositionTotalAmount: D(9000), dispositionPostedAt: new Date(), totalCollected: D(9000), clientNetAmount: D(6600 + cents),
        snapshotHash: `ozet-${tag}`, sourceFingerprint: `iz-${tag}`, sendIdempotencyKey: `d-${tag}-${this.suffix}`, notificationContent: `${word} ${6600 + cents}`, correctionReason: `${word} gerekçe`,
      },
    })).id);
  }

  private async seed() {
    const { db, tenantId } = this;
    const client = async (lastName: string) => (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName, displayName: `Sentetik ${lastName}` } })).id;
    this.a = await client('Birinci');
    this.b = await client('Ikinci');
    const file = async (tag: string, clients: string[]) => {
      const id = (await db.case.create({ data: { tenantId, fileNumber: `${tag}-${this.suffix}`, type: 'GENERAL_EXECUTION', clientId: clients[0], createdById: this.admin.userId } as never })).id;
      for (const who of [this.admin, this.partner, this.second]) await db.caseLawyer.create({ data: { caseId: id, lawyerId: who.lawyerId } });
      const links: string[] = [];
      for (const [i, clientId] of clients.entries()) links.push((await db.caseClient.create({ data: { caseId: id, clientId, role: i ? 'ORTAK_ALACAKLI' : 'ALACAKLI' } })).id);
      return { id, links };
    };
    const ka = await file('KA', [this.a]);
    const kb = await file('KB', [this.b]);
    const kab = await file('KAB', [this.a, this.b]);
    // KAB'ın alacak hesabı ikizi: iki tahsilatı var, ikisi de A'nın.
    const kaa = await file('KAA', [this.a]);
    [this.ka, this.kb, this.kab, this.kaa] = [ka.id, kb.id, kab.id, kaa.id];
    await this.finance(ka.id, this.a, ka.links[0], 'KA', false);
    await this.finance(kaa.id, this.a, kaa.links[0], 'KAA-1', false);
    await this.finance(kaa.id, this.a, kaa.links[0], 'KAA-2', false);
    await this.finance(kb.id, this.b, kb.links[0], 'KB', true);
    await this.finance(kab.id, this.a, kab.links[0], 'KAB-A', false);
    await this.finance(kab.id, this.b, kab.links[1], 'KAB-B', true);
    this.ids.set('caseClient:KA', ka.links[0]).set('caseClient:KB', kb.links[0]).set('caseClient:KAB-B', kab.links[1]);
    this.ids.set('user', this.partner.userId).set('lawyer', this.partner.lawyerId);
  }

  /**
   * 31.12.2026 kararlarıyla gelen mali kayıtlar (teminat, büronun üstlendiği eksik, sahipsiz gider ve aktarımı, dövizli ödeme karşılığı, elle fiş)
   * iki müvekkilin kendi dosyasında. Bakiye ve hesap sonuçlarını sayan testler etkilenmesin diye yalnız isteyen test kurar.
   */
  async seedLateFinanceRecords() {
    const { db, tenantId } = this;
    const [actor, other] = [this.admin.userId, this.second.userId];
    for (const [caseId, clientId, tag, secret] of [[this.ka, this.a, 'KA', false], [this.kb, this.b, 'KB', true]] as const) {
      const cents = secret ? 0.37 : 0;
      const word = secret ? B_WORD : A_WORD;
      const caseClientId = this.ids.get(`caseClient:${tag}`)!;
      const keep = (name: string, id: string) => { this.ids.set(`${name}:${tag}`, id); if (secret) this.secretIds.set(`${name}:${tag}`, id); return id; };
      const paper = { reason: `${word} gerekçe`, documentRef: `${word}-evrak`, createdById: actor, approvedById: other };
      keep('securityDeposit', (await db.caseSecurityDeposit.create({
        data: { tenantId, caseId, basis: 'STAY_OF_EXECUTION', form: 'CASH', amount: D(4100 + cents), currency: 'TRY', depositedAt: new Date('2026-11-02'), depositorName: `${word} yatıran`, heldBy: `${word} daire`, notes: `${word} not`, createdById: actor } as never,
      })).id);
      keep('officeLoss', (await db.officeLoss.create({
        data: { tenantId, caseId, amount: D(1300 + cents), currency: 'TRY', differenceBefore: D(-1300 - cents), approvalRequestId: `zarar-${tag}-${this.suffix}`, ...paper },
      })).id);
      const expense = keep('unownedExpense', (await db.unownedExpense.create({
        data: { tenantId, caseId, amount: D(1700 + cents), currency: 'TRY', expenseDate: new Date('2026-11-03'), description: `${word} gider`, approvalRequestId: `gider-${tag}-${this.suffix}`, ...paper },
      })).id);
      keep('unownedExpenseTransfer', (await db.unownedExpenseTransfer.create({ data: { tenantId, unownedExpenseId: expense, target: 'OFFICE', approvalRequestId: `aktarim-${tag}-${this.suffix}`, ...paper } })).id);
      // Yalnız iptal edilmiş tahsilat yeniden kaydedilir
      const replaced = await db.collection.create({
        data: {
          tenantId, caseId, idempotencyKey: `fx-iptal-${tag}-${this.suffix}`, amount: D(1900 + cents), currency: 'USD', type: 'TAHSILAT', channel: 'BANKA', sourceType: 'MANUAL', status: 'CANCELLED',
          date: new Date('2026-11-04'), createdById: actor, cancelledAt: new Date(), cancelReason: 'Sentetik iptal',
        } as never,
      });
      const collection = keep('fxCollection', (await db.collection.create({
        data: {
          tenantId, caseId, idempotencyKey: `fx-${tag}-${this.suffix}`, amount: D(1900 + cents), currency: 'USD', type: 'TAHSILAT', channel: 'BANKA', sourceType: 'MANUAL', status: 'CONFIRMED',
          confirmedAt: new Date(), date: new Date('2026-11-04'), createdById: actor, replacesCollectionId: replaced.id, reentryReason: `${word} yeniden giriş`,
        } as never,
      })).id);
      const entry = await db.ledgerEntry.create({ data: { tenantId, caseId, collectionId: collection, entryType: 'PAYMENT', status: 'CONFIRMED', amount: D(1900 + cents), currency: 'USD', entryDate: new Date('2026-11-04') } });
      keep('fxConversion', (await db.collectionFxConversion.create({
        data: {
          tenantId, caseId, collectionId: collection, ledgerEntryId: entry.id, paymentDate: new Date('2026-11-04'), paymentAmount: D(1900 + cents), paymentCurrency: 'USD', debtCurrency: 'TRY', debtAmount: D(3800 + 2 * cents),
          rateType: 'DOVIZ_SATIS', rate: D(2), rateDate: new Date('2026-11-04'), rateSource: `${word} kur kaynağı`, rateBasis: `${word} dayanak`, allocatedAmount: D(3800 + 2 * cents), remainderAmount: D(0), createdById: actor,
        },
      })).id);
      keep('manualJournal', (await db.accountingJournalEntry.create({
        data: {
          tenantId, caseId, entryType: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT', sourceType: 'ACCOUNTING_JOURNAL_ENTRY', sourceId: `elle-${tag}-${this.suffix}`, sourceAction: 'manual-adjustment', idempotencyKey: `elle-${tag}-${this.suffix}`,
          postedById: actor, metadata: { reason: `${word} elle fiş`, evidenceCaseId: caseId },
          lines: { create: (['DEBIT', 'CREDIT'] as const).map((direction, i) => ({ tenantId, lineNo: i + 1, accountCode: i ? 'CASH_CLEARING' : 'CLIENT_PAYABLE', direction, amount: D(1600 + cents), caseId, clientId, caseClientId })) },
        } as never,
      })).id);
    }
  }

  /** Ekibi olmayan, masraf talebi hiç açılmamış, yalnız elle avans girilmiş A dosyası ve o avansın düzeltme talebi. */
  async advanceOnlyCase() {
    const { db, tenantId } = this;
    const caseId = (await db.case.create({ data: { tenantId, fileNumber: `KM-${this.suffix}`, type: 'GENERAL_EXECUTION', clientId: this.a } as never })).id;
    await db.caseClient.create({ data: { caseId, clientId: this.a, role: 'ALACAKLI' } });
    const balance = await db.caseBalance.create({ data: { tenantId, caseId, balance: D(812.43) } });
    const ledger = await db.balanceLedger.create({ data: { tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount: D(812.43), source: 'manual', description: 'Elle avans', createdById: this.admin.userId } });
    const approvalId = (await db.officeApprovalRequest.create({
      data: {
        tenantId, actionCode: BALANCE_LEDGER_OWNER_ACTION_CODE, targetType: BALANCE_LEDGER_OWNER_TARGET_TYPE, targetRef: ledger.id, requesterUserId: this.second.userId,
        savedIntent: { version: 1, caseId, amount: '812.43' }, payloadHash: `h-km-${this.suffix}`, reason: 'Sentetik düzeltme',
      },
    })).id;
    return { caseId, approvalId };
  }

  allow(who: Person, clientId: string) {
    return this.db.permissionGrant.create({ data: { tenantId: this.tenantId, subjectUserId: who.userId, permissionKey: FINANCE_KEY(clientId), scope: 'GLOBAL', effect: 'ALLOW', grantedByUserId: this.admin.userId } });
  }
  /** Kurulum adımının karşılığı (soru 51-B): mali yetki sahibi ve isteğe bağlı ikinci mali yetkili. Hiçbir uç ilk satırı yazamaz. */
  async appoint(manager: Person = this.admin, second?: Person) {
    const row = (subjectUserId: string, permissionKey: string) => ({ tenantId: this.tenantId, subjectUserId, permissionKey, scope: 'GLOBAL' as const, effect: 'ALLOW' as const, grantedByUserId: manager.userId });
    await this.db.permissionGrant.createMany({ data: [
      row(manager.userId, CLIENT_FINANCE_MANAGE_KEY), ...(second ? [row(second.userId, SECOND_FINANCE_APPROVER_KEY)] : []),
    ] });
  }
  revokeAll() { return this.db.permissionGrant.deleteMany({ where: { tenantId: this.tenantId } }); }

  get(who: Person, path: string) { return request(this.server).get(`/api${path}`).set('Authorization', `Bearer ${who.token}`); }
  post(who: Person, path: string, body: object) { return request(this.server).post(`/api${path}`).set('Authorization', `Bearer ${who.token}`).send(body); }

  /** Yanıttaki sızıntı: B'nin serbest metni ya da mali kaydının kimliği. İstekte zaten yazılan kimlik sayılmaz. */
  leak(url: string, text: string): string | null {
    if (text.includes(B_WORD)) return 'metin';
    // Hata günlüğü, taramanın kendi istek adreslerini (kimlikleriyle) saklar.
    if (url.startsWith('/error-logs')) return null;
    for (const [name, id] of this.secretIds) if (!url.includes(id) && text.includes(id)) return `kimlik ${name}`;
    return null;
  }

  /** Uygulamanın bütün GET rotaları (Express yönlendiricisinden: yeni rota kendiliğinden girer). */
  getRoutes(): string[] {
    const express = this.app.getHttpAdapter().getInstance();
    const stack = (express._router ?? express.router).stack as Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
    return [...new Set(stack.flatMap((layer) => (layer.route?.methods.get ? [layer.route.path] : [])))].filter((path) => path.startsWith('/api')).sort();
  }

  /**
   * Rotanın denenecek adresleri: parametre adına göre dosya / müvekkil, belirsizse B'nin KB dosyasındaki bütün kayıt kimlikleri; ayrıca
   * dosya / müvekkil süzgeçli hâli. Belirsiz parametre birden çoksa ikincisi ve sonrası yalnız dosya, müvekkil ve masraf kimliğini alır.
   */
  urls(route: string): string[] {
    const cases = [this.kb, this.kab];
    const clients = [this.b];
    const own = [...this.ids].filter(([key]) => key.endsWith(':KB')).map(([, id]) => id);
    const all = [...cases, ...clients, ...own];
    const few = [this.kb, this.b, this.ids.get('expense:KB')!];
    let unknown = 0;
    const choices = (name: string) => /^case(Id)?$/i.test(name) ? cases : /^clientId$/i.test(name) ? clients
      : /caseClient/i.test(name) ? [this.ids.get('caseClient:KB')!, this.ids.get('caseClient:KAB-B')!]
      : /currency/i.test(name) ? ['TRY'] : /user|person/i.test(name) ? [this.partner.userId] : unknown++ ? few : all;
    let urls = [route];
    for (const [, name] of route.matchAll(/:(\w+)/g)) {
      const values = choices(name);
      urls = urls.flatMap((url) => values.map((value) => url.replace(`:${name}`, value)));
    }
    const bare = urls.map((url) => url.replace(/^\/api/, ''));
    return route.includes(':') ? bare : [...bare, ...cases.map((id) => `${bare[0]}?caseId=${id}`), ...clients.map((id) => `${bare[0]}?clientId=${id}`)];
  }

  /** Bütün GET rotalarını dener. `leaks`: rota → bulunan sızıntılar. */
  async sweep(who: Person, forbidden?: RegExp) {
    const leaks = new Map<string, Set<string>>();
    const binary = new Set<string>();
    const failed = new Map<string, string>();
    let requests = 0;
    const queue = this.getRoutes().flatMap((route) => this.urls(route).map((url) => ({ route, url })));
    const next = async (): Promise<void> => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const { route, url } = job;
        requests += 1;
        const res = await this.get(who, url).buffer(true).timeout(20_000).catch((error: Error) => ({ status: 599, headers: {} as Record<string, string>, text: error.message }));
        if (res.status >= 500) failed.set(route, `${res.status} ${(res.text ?? '').slice(0, 160)}`);
        const type = String(res.headers['content-type'] ?? '');
        if (res.status < 300 && type && !/json|text|html|csv/.test(type)) binary.add(route);
        const text = res.text ?? '';
        let found = this.leak(url, text) ?? (forbidden?.test(text) ? `metin ${forbidden}` : null);
        const amounts = new Set(text.match(B_AMOUNTS));
        if (!found && amounts.size) {
          // Alacak hesabı (faiz, harç) da kuruşlu olabilir: aynı tutar yalnız A'nın dosyasında da çıkıyorsa B'nin mali verisi değildir.
          const twin = url.replace(this.kb, this.ka).replace(this.kab, this.kaa);
          const same = twin === url ? '' : ((await this.get(who, twin).buffer(true)).text ?? '');
          // Resmî tarife müvekkil verisi değildir: yalnız tarife uçlarında ve yalnız depodaki tarifede aynen yazan tutar sayılmaz.
          const official = url.startsWith('/tariffs/') ? OFFICIAL_TARIFF_AMOUNTS : [];
          const own = [...amounts].filter((amount) => !same.includes(amount) && !official.includes(Number(amount)));
          if (own.length) found = `tutar ${own[0]}`;
        }
        if (found) leaks.set(route, (leaks.get(route) ?? new Set()).add(found));
      }
    };
    await Promise.all(Array.from({ length: 6 }, next));
    return { leaks, binary, failed, requests };
  }
}
