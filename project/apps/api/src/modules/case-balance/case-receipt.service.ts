import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { limited } from '../../common/f03-boundary';
import { readOnlyRefusal } from '../../common/f03-read.guard';
import { runtimeStoragePaths } from '../../common/storage/runtime-storage-paths';
import { readableUploadedFileName } from '../../common/uploaded-file-name';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { sharedCaseAdvanceRefusal } from '../client-settlement/shared-case-advance';
import { loadCaseOwnership, type CaseOwnership } from '../client-statement/client-statement-case-ownership';
import { EXPENSE_VIEW_ALL_KEY, expenseCaseLinkWhere } from '../expense-request/expense-view-scope';
import { POA_UPLOAD_ALLOWED_MIME_TYPES, POA_UPLOAD_MAX_BYTES } from '../poa/poa.service';
import { assertClientFinanceVisible, CLIENT_FINANCE_SCOPE_DENIED, financeClientIds, isClientFinanceHidden, isClientFinanceScopeEnabled } from '../work-scope-permission/client-finance-scope';
import { WorkScopePermissionService } from '../work-scope-permission/work-scope-permission.service';
import { advanceClientName, clientSelectionRequired, correctableClient, isAdvanceActor, requireLinkedClient } from './balance-ledger-owner';
import { CASE_RECEIPT_WHERE, caseReceiptMetadata, type CaseReceiptData, isReceiptReferenced, lockCaseReceipts, readCaseReceipt } from './case-receipt';

const BUCKET = 'CASE_DOCUMENTS';
/** Tür → uzantı ve dosyanın ilk baytları. Beyan edilen tür tek başına kabul edilmez. */
const TYPES: Record<string, { extension: string; head: Buffer }> = {
  'application/pdf': { extension: '.pdf', head: Buffer.from('%PDF-') },
  'image/jpeg': { extension: '.jpg', head: Buffer.from([0xff, 0xd8, 0xff]) },
  'image/png': { extension: '.png', head: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
};
export const CASE_RECEIPT_MAX_BYTES = POA_UPLOAD_MAX_BYTES;
const TEXT_LIMIT = 200;

const LIMITED_NOTICE =
  'Bu kurulumda dosyaya dekont yüklenemez ve kayıtlı dekontlar gösterilemez. Bu bölümün açılması ayrı bir yayın kararı ister; dekontu bu sırada büronun kendi evrak düzeninde saklayın.';

/** Her zaman aynı cümle: gizli dekont olup olmadığını söylemez (soru 17-B). */
const FINANCE_NOTICE = 'Yalnız mali bilgilerini görme izniniz olan müvekkillerin dekontları gösterilir. Bu izni büronun mali yetki sahibi kişi kartından müvekkil bazında verir.';

const refused = (code: string, message: string) => new BadRequestException({ code, message });
/** Denetim ve yön değiştirme karakterleri ile yol ayraçları ekrana da yazılmaz; ad yalnız gösterilir, yol olmaz. */
const plainText = (value: string) => value.replace(/[\p{Cc}\p{Cf}\\/]/gu, '').replace(/\s+/g, ' ').trim().slice(0, TEXT_LIMIT).trim();
const digest = (content: Buffer) => createHash('sha256').update(content).digest('hex');

function requireReceiptFile(file: Express.Multer.File | undefined): { mimeType: string; extension: string } {
  if (!file) throw new BadRequestException('Dosya seçilmedi. Dekont yüklenmedi.');
  if (!(POA_UPLOAD_ALLOWED_MIME_TYPES as readonly string[]).includes(file.mimetype)) {
    throw new BadRequestException('Dekont yalnız PDF, JPG ya da PNG dosyası olabilir. Dekont yüklenmedi.');
  }
  if (file.size > CASE_RECEIPT_MAX_BYTES) throw new BadRequestException('Dosya 10 MB sınırını aşıyor. Dekont yüklenmedi.');
  const mimeType = file.mimetype === 'image/jpg' ? 'image/jpeg' : file.mimetype;
  const { extension, head } = TYPES[mimeType];
  if (!file.buffer.subarray(0, head.length).equals(head)) {
    throw new BadRequestException('Dosyanın içeriği türüyle uyuşmuyor ya da dosya boş. Dekont yüklenmedi.');
  }
  return { mimeType, extension };
}

type Access = {
  readonly ownership: CaseOwnership;
  readonly financeActor: boolean;
  /** Kişi bu müvekkilin mali bilgisini görebilir mi (soru 17-B)? */
  readonly sees: (clientId: string) => boolean;
  /** Dekontun kendisi görülür mü? Geçersiz işaretli dekontun gerçek sahibi belirsizdir: yalnız dosyanın bütün müvekkillerine izinli mali yetkili görür. */
  readonly shows: (receipt: CaseReceiptData) => boolean;
};
type Scope = { readonly tenantId: string; readonly caseId: string; readonly userId: string };

/**
 * Büronun dosyaya dekont yüklediği tek yol (owner kararı 27.12.2026, soru 8-A). Dekont dosya evrakıdır: para kaydı, bildirim ya da onay
 * talebi doğurmaz; avans sahibi belirleme / düzeltme ve ödeme düzeltmesinde dayanak seçilebilir (`listAdvanceEvidence`).
 * Değiştirme ve silme yolu YOKTUR; yanlış dekont yalnız gerekçeyle geçersiz işaretlenir (soru 63-A), onaya bağlanmışsa o da yapılamaz.
 */
@Injectable()
export class CaseReceiptService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly permissions: WorkScopePermissionService,
  ) {}

  /**
   * Dekont mali belgedir: dosyaya bağlı olmak ya da büro geneli masraf görüntüleme izni gerekir. Hesap rolü ve büro konumu tek başına
   * yetmez; görünüm bayrakları kapalıyken de aranır. Ayrıca müvekkil bazlı mali görme izni (soru 17-B) aranır: istenen müvekkilin, müvekkil
   * istenmemişse dosyadaki müvekkillerden en az birinin. İzinsiz müvekkilin dosyaya bağlı olup olmadığı yanıttan ayırt edilmez.
   */
  private async access(db: Prisma.TransactionClient, { tenantId, caseId, userId }: Scope, clientId?: string): Promise<Access> {
    const balance = await db.caseBalance.findFirst({ where: { tenantId, caseId }, select: { id: true } });
    const ownership = await loadCaseOwnership(db, { tenantId, caseId, caseBalanceId: balance?.id ?? null });
    if (!ownership) throw new NotFoundException('Dosya bulunamadı');
    const allowed = (await this.permissions.resolve(db, tenantId, userId, EXPENSE_VIEW_ALL_KEY)) === 'ALLOW'
      || !!(await db.case.findFirst({ where: { id: caseId, AND: [expenseCaseLinkWhere(tenantId, userId)] }, select: { id: true } }));
    if (!allowed) {
      throw new ForbiddenException({
        code: 'RECEIPT_ACCESS_DENIED',
        message: 'Dekontlar mali belgedir. Görmek ve yüklemek için bu dosyaya atanmış olmanız ya da büro yöneticinizin size masraf görüntüleme izni vermesi gerekir.',
      });
    }
    if (clientId) await assertClientFinanceVisible(db, tenantId, userId, { clientIds: [clientId] });
    const financeIds = await financeClientIds(db, tenantId, userId);
    const sees = (id: string) => !financeIds || financeIds.includes(id);
    if (ownership.namedClientIds.size > 0 && ![...ownership.namedClientIds].some(sees)) throw new ForbiddenException(CLIENT_FINANCE_SCOPE_DENIED);
    const financeActor = await isAdvanceActor(db, tenantId, userId);
    const seesInvalid = financeActor && !(await isClientFinanceHidden(db, tenantId, userId, { cases: { id: caseId } }));
    return { ownership, financeActor, sees, shows: (receipt) => sees(receipt.clientId) && (!receipt.invalid || seesInvalid) };
  }

  /**
   * Seçilen müvekkilin dekontları. Müvekkil verilmezse bütün dekontlar yalnız mali yazım yetkilisine (PARTNER / MANAGER) gelir; öteki
   * kişi ortak dosyada nedenini, tek müvekkilli dosyada o müvekkilin dekontlarını alır. Mali izni olmayan müvekkil hiçbir yanıtta yer almaz. Dosyadan ayrılmış müvekkilin dekontu kalanınkine karışmaz.
   * Caller: CaseReceiptController.list → GET /cases/:caseId/receipts.
   */
  async list(scope: Scope, clientId?: string) {
    if (limited) return { canUpload: false, canInvalidate: false, notice: LIMITED_NOTICE, selectionRequired: false, canSeeAll: false, clients: [], receipts: [] };
    const { ownership, financeActor, sees, shows } = await this.access(this.prisma, scope, clientId);
    const selectionRequired = clientSelectionRequired(ownership);
    let only = clientId ? this.selectable(ownership, financeActor, clientId) : undefined;
    if (!only && !financeActor) {
      if (selectionRequired) throw sharedCaseAdvanceRefusal();
      [only] = ownership.linkedClientIds;
      if (only && !sees(only)) throw new ForbiddenException(CLIENT_FINANCE_SCOPE_DENIED);
    }
    const all = (await this.receipts(scope)).filter((row) => shows(row.receipt));
    const visible = financeActor && !only ? all : all.filter((row) => row.receipt.clientId === only);
    const selectable = financeActor ? [...new Set([...ownership.linkedClientIds, ...ownership.namedClientIds])].filter(sees) : only ? [only] : [];
    // Müvekkil belirtildiyse yanıtta ötekilerin adı ve kimliği yer almaz; başka dekont istenebildiğini yalnız `canSeeAll` söyler.
    const clientIds = only ? [only] : selectable;
    const names = new Map((await this.prisma.client.findMany({
      where: { tenantId: scope.tenantId, id: { in: [...clientIds, ...visible.map((row) => row.receipt.clientId)] } },
      select: { id: true, displayName: true, companyName: true, name: true, firstName: true, lastName: true },
    })).map((client) => [client.id, advanceClientName(client)]));
    const uploaders = new Map((await this.prisma.user.findMany({
      where: { tenantId: scope.tenantId, id: { in: visible.flatMap(({ receipt }) => [receipt.uploadedById, ...(receipt.invalid ? [receipt.invalid.byId] : [])]) } }, select: { id: true, name: true, surname: true },
    })).map((user) => [user.id, `${user.name} ${user.surname}`.trim()]));
    return {
      canUpload: ownership.linkedClientIds.size > 0,
      /** Yanlış dekontu geçersiz işaretleyebilir (yalnız mali yazım yetkilisi). */
      canInvalidate: financeActor,
      ...(ownership.linkedClientIds.size > 0 ? (only || !isClientFinanceScopeEnabled() ? {} : { notice: FINANCE_NOTICE }) : { notice: 'Bu dosyaya bağlı müvekkil bulunmuyor; dekontun kime ait olduğu belirlenemediği için yüklenemez.' }),
      selectionRequired,
      /** Bütün müvekkillerin dekontları istenebilir (yalnız mali yazım yetkilisi). */
      canSeeAll: financeActor && (selectable.length > 1 || all.some((row) => !ownership.linkedClientIds.has(row.receipt.clientId))),
      clients: clientIds.map((id) => ({ id, name: names.get(id) ?? 'Adsız müvekkil', detached: !ownership.linkedClientIds.has(id) })),
      receipts: visible.map(({ receipt, id, title, fileSize, mimeType, createdAt }) => ({
        id, title, fileName: receipt.fileName, fileSize, mimeType, createdAt, clientId: receipt.clientId,
        clientName: names.get(receipt.clientId) ?? 'Adsız müvekkil', uploadedBy: uploaders.get(receipt.uploadedById) ?? 'Bilinmeyen kullanıcı',
        ...(receipt.invalid ? { invalid: { reason: receipt.invalid.reason, by: uploaders.get(receipt.invalid.byId) ?? 'Bilinmeyen kullanıcı', at: receipt.invalid.at } } : {}),
      })),
    };
  }

  /**
   * Dosya + müvekkil başına aynı içerik tek kayıttır; istekler dosya kilidinde sıraya girer. Evrak kaydı ve denetim satırı aynı işlemdedir,
   * işlem düşerse yazılan dosya kaldırılır. Caller: CaseReceiptController.upload → POST /cases/:caseId/receipts.
   */
  async upload(scope: Scope, file: Express.Multer.File | undefined, input: { clientId?: string; title?: string }) {
    if (limited) throw readOnlyRefusal();
    const { tenantId, caseId, userId } = scope;
    await this.access(this.prisma, scope, input.clientId); // yetkisiz kişi dosya denetiminin sonucunu da öğrenmez
    const { mimeType, extension } = requireReceiptFile(file);
    const { buffer, size, originalname } = file!;
    const sha256 = digest(buffer);
    const fileName = plainText(readableUploadedFileName(originalname)) || `dekont${extension}`;
    const title = plainText(input.title ?? '') || fileName;
    let written: string | undefined;
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockCaseReceipts(tx, tenantId, caseId);
        const access = await this.access(tx, scope, input.clientId);
        const clientId = this.uploadClient(access, input.clientId);
        const same = (await this.receipts(scope, tx)).find((row) => !row.receipt.invalid && row.receipt.clientId === clientId && row.receipt.sha256 === sha256);
        if (same) {
          return { status: 'ALREADY_UPLOADED' as const, receiptId: same.id, clientId, message: `Bu dosya bu müvekkil için daha önce yüklenmiş ("${same.title}"); ikinci kez kaydedilmedi.` };
        }
        const storedName = `dekont_${randomUUID()}${extension}`;
        const target = runtimeStoragePaths().filePath(BUCKET, storedName, tenantId);
        written = target;
        await writeFile(target, buffer, { flag: 'wx' });
        const created = await tx.caseDocument.create({
          data: {
            caseId, documentType: 'OTHER', title, filePath: storedName, fileSize: size, mimeType,
            metadata: caseReceiptMetadata({ clientId, uploadedById: userId, fileName, sha256 }),
          },
          select: { id: true },
        });
        await this.audit.logInTransaction(tx, {
          tenantId, userId, action: 'CASE_RECEIPT_UPLOADED', entityType: 'CaseDocument', entityId: created.id,
          description: 'Dosyaya dekont yüklendi', metadata: { caseId, clientId, fileSize: size, mimeType, sha256 },
        });
        return { status: 'UPLOADED' as const, receiptId: created.id, clientId, message: 'Dekont yüklendi. Para kaydı oluşturulmadı; dekont, avans düzeltmelerinde dayanak olarak seçilebilir.' };
      });
    } catch (error) {
      if (written) await rm(written, { force: true });
      throw error;
    }
  }

  /**
   * Dekontun içeriği. Yok, başka dosyanın, başka büronun, görülemeyen müvekkilin ya da diskte değişmiş: hepsi aynı 404.
   * Caller: CaseReceiptController.content → GET /cases/:caseId/receipts/:receiptId/content.
   */
  async content(scope: Scope, receiptId: string): Promise<{ content: Buffer; mimeType: string; fileName: string }> {
    if (limited) throw readOnlyRefusal();
    const { ownership, financeActor, shows } = await this.access(this.prisma, scope);
    const [row] = await this.receipts(scope, this.prisma, receiptId);
    const type = row && TYPES[row.mimeType ?? ''];
    if (row?.filePath && type && shows(row.receipt) && (financeActor || ownership.linkedClientIds.has(row.receipt.clientId))) {
      const storage = runtimeStoragePaths();
      try {
        const content = await readFile(storage.assertContained(BUCKET, join(storage.resolveBucketDir(BUCKET, scope.tenantId), row.filePath), scope.tenantId));
        if (digest(content) === row.receipt.sha256) return { content, mimeType: row.mimeType!, fileName: `dekont${type.extension}` };
      } catch {
        // iç yol yanıta ve günlüğe yazılmaz
      }
    }
    throw new NotFoundException('Dekont bulunamadı');
  }

  /**
   * Yanlış yüklenen dekontu gerekçeyle geçersiz işaretler (owner kararı 27.12.2026, soru 63-A). Dosya, müvekkil ve yükleme bilgisi aynı
   * kalır; yeni işlemde dayanak seçilemez, işaret kaldırılamaz. Yaşayan bir onaya bağlı dekont işaretlenemez. Görülemeyen dekont yok
   * gibidir (404). Gerekçe denetim satırına yazılmaz: başka müvekkili anabilir. Caller: CaseReceiptController.invalidate.
   */
  async invalidate(scope: Scope, receiptId: string, reasonText: string) {
    if (limited) throw readOnlyRefusal();
    const { tenantId, caseId, userId } = scope;
    const reason = reasonText.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
    return this.prisma.$transaction(async (tx) => {
      await lockCaseReceipts(tx, tenantId, caseId);
      const { financeActor, sees, shows } = await this.access(tx, scope);
      if (!financeActor) {
        throw new ForbiddenException({ code: 'RECEIPT_INVALIDATE_DENIED', message: 'Dekontu yalnız mali kayıt yetkisi olan kişi geçersiz işaretleyebilir. Yanlış dekontu ona bildirin.' });
      }
      const row = (await tx.caseDocument.findFirst({ where: { id: receiptId, caseId, case: { tenantId }, ...CASE_RECEIPT_WHERE }, select: { metadata: true } }));
      const receipt = readCaseReceipt(row?.metadata);
      if (!receipt || !sees(receipt.clientId) || (receipt.invalid && !shows(receipt))) throw new NotFoundException('Dekont bulunamadı');
      if (receipt.invalid) return { status: 'ALREADY_INVALID' as const, receiptId, message: 'Dekont daha önce geçersiz işaretlenmiş; ilk gerekçe korunuyor.' };
      if (!reason) throw refused('RECEIPT_REASON_REQUIRED', 'Dekontun neden geçersiz olduğunu yazın. Dekont işaretlenmedi.');
      if (await isReceiptReferenced(tx, tenantId, caseId, receiptId)) {
        throw new ConflictException({
          code: 'RECEIPT_IN_USE',
          message: 'Bu dekont bir onay talebinin ya da kaydın dayanağı; geçersiz işaretlenemez. Talep bekliyorsa önce onu geri çekin ya da reddettirin; onaylanmış kayıt yanlışsa düzeltme talebi açın.',
        });
      }
      const at = new Date().toISOString();
      await tx.caseDocument.update({ where: { id: receiptId }, data: { metadata: { ...(row!.metadata as Prisma.JsonObject), invalid: { reason, byId: userId, at } } }, select: { id: true } });
      await this.audit.logInTransaction(tx, {
        tenantId, userId, action: 'CASE_RECEIPT_INVALIDATED', entityType: 'CaseDocument', entityId: receiptId,
        description: 'Dekont geçersiz işaretlendi', metadata: { caseId, clientId: receipt.clientId, sha256: receipt.sha256 },
      });
      return { status: 'INVALIDATED' as const, receiptId, message: 'Dekont geçersiz işaretlendi. Belge saklanıyor; yeni işlemde kullanılamaz. Doğru müvekkilin dekontunu ayrıca yükleyin.' };
    });
  }

  private async receipts({ tenantId, caseId }: Scope, db: Prisma.TransactionClient = this.prisma, id?: string) {
    const rows = await db.caseDocument.findMany({
      where: { ...(id === undefined ? {} : { id }), caseId, case: { tenantId }, ...CASE_RECEIPT_WHERE },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: { id: true, title: true, filePath: true, fileSize: true, mimeType: true, createdAt: true, metadata: true },
    });
    return rows.flatMap(({ metadata, ...row }) => {
      const receipt = readCaseReceipt(metadata);
      return receipt ? [{ ...row, receipt }] : [];
    });
  }

  /** Mali yazım yetkilisi, dosyadan ayrılmış müvekkili de seçebilir (belgeli düzeltmeyle aynı kural); öteki kişi yalnız bağlı müvekkili. */
  private selectable(ownership: CaseOwnership, financeActor: boolean, clientId: unknown): string {
    return financeActor ? correctableClient(ownership, clientId).clientId : requireLinkedClient(ownership, clientId);
  }

  private uploadClient({ ownership, financeActor, sees }: Access, clientId: string | undefined): string {
    if (clientId) return this.selectable(ownership, financeActor, clientId);
    if (clientSelectionRequired(ownership)) {
      throw refused('RECEIPT_CLIENT_REQUIRED', 'Dekontun hangi müvekkile ait olduğunu seçin. Dekont yüklenmedi.');
    }
    const [sole] = ownership.linkedClientIds;
    if (!sole) throw refused('RECEIPT_CLIENT_MISSING', 'Bu dosyaya bağlı müvekkil bulunmuyor; dekontun kime ait olduğu belirlenemedi. Dekont yüklenmedi.');
    if (!sees(sole)) throw new ForbiddenException(CLIENT_FINANCE_SCOPE_DENIED);
    return sole;
  }
}
