/**
 * Resmî oranın adaydan onaya yolu (owner kararı S3-B, S29; 31.12.2026).
 *
 * - Aday üç yoldan hazırlanır: elle giriş, depodaki doğrulanmış tarihçe, otomatik resmî kaynak denetimi. Hiçbiri yürürlüğe girmez.
 * - Yalnız büronun mali yetki sahibi (tek kişi; second-finance-approver.ts) hazırlar, belge ekler, onaylar ve reddeder; yönetici
 *   rolü yetmez. Kaynak belgesi ve gerekçe olmadan onay verilemez.
 * - Her tür ayrı onaylanır: birinin eksikliği ötekini bekletmez.
 * - Onaylanan oran `rate_schedule`a yeni satır yazar. Asgari giderim tutarı oran değildir; onaylı adayın kendisi yürürlükteki sürümdür.
 *
 * `officeId` büro kimliğidir (`Office.id`).
 */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type RateProposal } from '@prisma/client';
import { createHash } from 'node:crypto';
import { turkeyToday } from '../../../common/turkey-calendar';
import { PrismaService } from '../../../prisma/prisma.service';
import { financeManagerId, lockFinanceAuthorityInTx } from '../../work-scope-permission/second-finance-approver';
import { assertVerified, RateScheduleService, RateWriteRefusedError } from '../rate-schedule.service';
import type { InterestTypeCode } from '../types/domain.types';
import {
  manualCandidate, MINIMUM_RECOVERY_KIND, minimumRecoveryCandidates, officialValueName, PROPOSAL_ORIGIN, PROPOSAL_STATUS, RateCandidateError, rateCandidate,
  type ManualRateEntry, type OfficialValueCandidate, type OfficialValueKind,
} from './rate-candidates';
import type { RateSourceType } from './rate-entry.entity';
import { RATE_ROW_SELECT, readUsableRates, toStoredRateRow } from './rate-schedule-reader';
import { diffRateTable } from './rate-table-diff';
import { REPOSITORY_OBSERVATIONS, trDay, verifiedRateCatalog, type RateObservations, type VerifiedRateType } from './verified-rate-catalog';

export const RATE_OWNER_REQUIRED = {
  code: 'RATE_OWNER_REQUIRED',
  message: 'Resmî oranları yalnız büronun mali yetki sahibi hazırlar ve onaylar; yönetici olmak yetmez.',
} as const;
export const MAX_RATE_DOCUMENT_BYTES = 10 * 1024 * 1024;

type Tx = Prisma.TransactionClient;
type Actor = { id: string; tenantId: string };
export interface PrepareContext {
  origin: (typeof PROPOSAL_ORIGIN)[keyof typeof PROPOSAL_ORIGIN];
  /** Kullanıcı kimliği ya da işlem adı. */
  preparedBy: string;
  reason: string;
  documentId?: string | null;
  /** Otomatik okunan resmî yanıt; yalnız yeni aday yazılırsa saklanır ve adaya bağlanır. */
  document?: SourceDocumentInput;
}

export interface SourceDocumentInput {
  fileName: string;
  mimeType: string;
  content: Buffer;
  addedBy: string;
  sourceUrl?: string;
}

const isoDay = (date: Date): string => date.toISOString().slice(0, 10);
const refuse = (code: string, message: string) => new ConflictException({ code, message });

/** Yalnız içeriği tanınan dosya kaynak belgesi olur; uzantıya ve istemcinin bildirdiği türe bakılmaz. */
function documentType(content: Buffer): string | null {
  if (content.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (content.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  return null;
}

@Injectable()
export class RateProposalService {
  constructor(private readonly prisma: PrismaService, private readonly rateSchedule: RateScheduleService) {}

  /** Mali yetki sahibinin bürosu; değilse 403. */
  private async ownerOffice(actor: Actor): Promise<string> {
    if ((await financeManagerId(this.prisma, actor.tenantId)) !== actor.id) throw new ForbiddenException(RATE_OWNER_REQUIRED);
    const office = await this.prisma.office.findUnique({ where: { tenantId: actor.tenantId }, select: { id: true } });
    if (!office) throw new NotFoundException('Büro kaydı bulunamadı. Büro kaydı için sistem yöneticinize başvurun.');
    return office.id;
  }

  /**
   * Bekleyen adaylar ve son kararlar.
   *
   * <remarks>Çağrıldığı yer: GET /interest-rates/proposals.</remarks>
   */
  async list(actor: Actor) {
    const officeId = await this.ownerOffice(actor);
    const include = { sourceDocument: { select: { id: true, fileName: true, sha256: true } } } as const;
    const pending = await this.prisma.rateProposal.findMany({
      where: { tenantId: officeId, status: PROPOSAL_STATUS.PENDING }, orderBy: [{ kind: 'asc' }, { validFrom: 'asc' }], include,
    });
    const decided = await this.prisma.rateProposal.findMany({
      where: { tenantId: officeId, status: { in: [PROPOSAL_STATUS.APPROVED, PROPOSAL_STATUS.REJECTED, PROPOSAL_STATUS.VOID, PROPOSAL_STATUS.SUPERSEDED] } },
      orderBy: { decidedAt: 'desc' }, take: 50, include,
    });
    const previousIds = pending.flatMap((row) => row.previousVersionId ?? []);
    const previous = new Map<string, string>([
      ...(await this.prisma.rateSchedule.findMany({ where: { tenantId: officeId, id: { in: previousIds } }, select: { id: true, validFrom: true, validTo: true, annualRate: true } }))
        .map((row): [string, string] => [row.id, describeValue(row)]),
      ...(await this.prisma.rateProposal.findMany({ where: { tenantId: officeId, id: { in: previousIds } }, select: { id: true, validFrom: true, validTo: true, annualRate: true, amount: true } }))
        .map((row): [string, string] => [row.id, describeValue(row)]),
    ]);
    const people = await this.names([...pending, ...decided].flatMap((row) => [row.preparedBy, row.decidedById]));
    const view = (row: (typeof pending)[number]) => ({
      id: row.id, kind: row.kind, name: officialValueName(row.kind), validFrom: isoDay(row.validFrom), validTo: isoDay(row.validTo),
      annualRate: row.annualRate === null ? null : Number(row.annualRate), amount: row.amount === null ? null : Number(row.amount),
      source: row.sourceRef, sourceUrl: row.sourceUrl, gazetteDate: row.gazetteDate ? isoDay(row.gazetteDate) : null, gazetteNumber: row.gazetteNumber,
      verifiedAt: isoDay(row.verifiedAt), calculationMethod: row.calculationMethod, origin: row.origin, document: row.sourceDocument,
      previousVersion: row.previousVersionId ? previous.get(row.previousVersionId) ?? null : null,
      preparedBy: people.get(row.preparedBy) ?? 'Otomatik işlem', preparedReason: row.preparedReason, preparedAt: row.createdAt.toISOString(),
      status: row.status, decidedBy: row.decidedById ? people.get(row.decidedById) ?? 'Otomatik işlem' : null,
      decidedAt: row.decidedAt?.toISOString() ?? null, decisionReason: row.decisionReason,
    });
    return { pending: pending.map(view), decided: decided.map(view), automaticCheck: isOfficialRateCheckEnabled() };
  }

  /** Kullanıcı kimliği → ad soyad. Çağrıldığı yerler: list(); RateListController. */
  async names(ids: ReadonlyArray<string | null>): Promise<Map<string, string>> {
    const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(ids.filter((id): id is string => !!id))] } }, select: { id: true, name: true, surname: true } });
    return new Map(users.map((user) => [user.id, `${user.name} ${user.surname}`.trim()]));
  }

  /** <remarks>Çağrıldığı yer: POST /interest-rates/proposals.</remarks> */
  async prepareManual(actor: Actor, entry: ManualRateEntry & { reason: string; documentId: string }): Promise<{ prepared: number }> {
    const officeId = await this.ownerOffice(actor);
    const { reason, documentId, ...values } = entry;
    await this.assertDocument(officeId, documentId);
    try {
      const stored = values.kind === MINIMUM_RECOVERY_KIND ? [] : await readUsableRates(this.prisma, officeId, values.kind);
      const candidate = manualCandidate(values, turkeyToday(), stored);
      const same = stored.find((row) => row.validFrom <= candidate.validFrom && row.validTo! >= candidate.validTo && row.annualRate === candidate.annualRate);
      if (same) throw new RateCandidateError(`Bu dönem zaten aynı oranla kayıtlı (${trDay(same.validFrom)} – ${trDay(same.validTo!)}).`);
      return { prepared: await this.prepare(officeId, [candidate], { origin: PROPOSAL_ORIGIN.MANUAL, preparedBy: actor.id, reason, documentId }) };
    } catch (error) {
      if (error instanceof RateCandidateError || error instanceof RateWriteRefusedError) throw new BadRequestException({ code: 'RATE_CANDIDATE_INVALID', message: error.message });
      throw error;
    }
  }

  /**
   * Depodaki doğrulanmış tarihçeden, büroda eksik ya da farklı olan dönemlerin adayları.
   *
   * <remarks>Çağrıldığı yer: POST /interest-rates/proposals/catalog.</remarks>
   */
  async prepareCatalog(actor: Actor, kind: OfficialValueKind): Promise<{ prepared: number }> {
    const officeId = await this.ownerOffice(actor);
    return { prepared: await this.prepareFromObservations(officeId, kind, REPOSITORY_OBSERVATIONS, { origin: PROPOSAL_ORIGIN.CATALOG, preparedBy: actor.id, reason: 'Yazılımdaki doğrulanmış resmî tarihçe' }) };
  }

  /** <remarks>Çağrıldığı yerler: prepareCatalog(); scripts/seed-interest-rates.ts --aday-hazirla.</remarks> */
  async prepareFromObservations(officeId: string, kind: OfficialValueKind, observations: RateObservations, context: PrepareContext): Promise<number> {
    if (kind === MINIMUM_RECOVERY_KIND) return this.prepare(officeId, minimumRecoveryCandidates(observations), context);
    const stored = (await this.prisma.rateSchedule.findMany({ where: { tenantId: officeId, interestType: kind }, orderBy: { validFrom: 'asc' }, select: RATE_ROW_SELECT })).map(toStoredRateRow);
    const diff = diffRateTable(stored, verifiedRateCatalog(kind as VerifiedRateType, observations));
    return this.prepare(officeId, [...diff.additions, ...diff.corrections].map(rateCandidate), context);
  }

  /**
   * Adayları yazar. Aynı dönemin bekleyen eski adayı geçersizleşir; otomatik denetim yalnız kendi eski adayını geçersiz kılar, kişinin
   * hazırladığına dokunmaz (ikisi yan yana görünür, yalnız biri onaylanabilir). Aynı değerli bekleyen aday, yürürlükteki aynı tutar ve
   * (elle giriş dışında) reddedilmiş aynı değer yeniden yazılmaz.
   *
   * <remarks>Çağrıldığı yerler: prepareManual(); prepareFromObservations(); RateSyncService (resmî kaynak denetimi).</remarks>
   *
   * @returns yazılan aday sayısı
   */
  async prepare(officeId: string, candidates: readonly OfficialValueCandidate[], context: PrepareContext): Promise<number> {
    if (candidates.length === 0) return 0;
    const reason = context.reason?.trim();
    if (!reason) throw new RateWriteRefusedError('RATE_INVALID', 'Aday hazırlanmadı: gerekçe gerekir.');
    for (const candidate of candidates) assertVerified({ ...candidate, annualRate: candidate.annualRate ?? 0.01 }); // tutar satırında oran yoktur
    return this.prisma.$transaction(async (tx) => {
      let written = 0;
      let documentId = context.documentId ?? null;
      const manual = context.origin === PROPOSAL_ORIGIN.MANUAL;
      for (const kind of [...new Set(candidates.map((candidate) => candidate.kind))].sort()) {
        await this.lockKind(tx, officeId, kind);
        const earlier = await tx.rateProposal.findMany({ where: { tenantId: officeId, kind }, orderBy: { createdAt: 'asc' } });
        const rates = kind === MINIMUM_RECOVERY_KIND ? [] : (await tx.rateSchedule.findMany({
          where: { tenantId: officeId, interestType: kind }, orderBy: { validFrom: 'asc' }, select: RATE_ROW_SELECT,
        })).map(toStoredRateRow).filter((row) => row.status === null || row.status === 'DOGRULANDI');
        for (const candidate of candidates.filter((item) => item.kind === kind)) {
          const overlapping = earlier.filter((row) => isoDay(row.validFrom) <= candidate.validTo && isoDay(row.validTo) >= candidate.validFrom);
          const same = overlapping.filter((row) => sameValue(row, candidate));
          const skip = same.some((row) => (row.status === PROPOSAL_STATUS.PENDING && (!manual || row.sourceDocumentId === documentId))
            || (row.status === PROPOSAL_STATUS.REJECTED && !manual)
            || (row.status === PROPOSAL_STATUS.APPROVED && kind === MINIMUM_RECOVERY_KIND));
          if (skip) continue;
          const pending = overlapping.filter((row) => row.status === PROPOSAL_STATUS.PENDING && (context.origin !== PROPOSAL_ORIGIN.CHECK || row.origin === PROPOSAL_ORIGIN.CHECK));
          if (pending.length > 0) {
            await tx.rateProposal.updateMany({
              where: { id: { in: pending.map((row) => row.id) } },
              data: { status: PROPOSAL_STATUS.VOID, decidedById: context.preparedBy, decidedAt: new Date(), decisionReason: 'Aynı dönem için yeni aday hazırlandı' },
            });
          }
          const previous = kind === MINIMUM_RECOVERY_KIND
            ? overlapping.find((row) => row.status === PROPOSAL_STATUS.APPROVED)?.id
            : rates.find((row) => row.validFrom <= candidate.validTo && (!row.validTo || row.validTo >= candidate.validFrom))?.id;
          if (!documentId && context.document) documentId = (await this.storeDocument(tx, officeId, context.document)).id;
          await tx.rateProposal.create({
            data: {
              tenantId: officeId, kind, validFrom: new Date(candidate.validFrom), validTo: new Date(candidate.validTo), annualRate: candidate.annualRate, amount: candidate.amount,
              source: candidate.source, sourceRef: candidate.sourceRef, sourceUrl: candidate.sourceUrl,
              gazetteDate: candidate.gazetteDate ? new Date(candidate.gazetteDate) : null, gazetteNumber: candidate.gazetteNumber ?? null,
              verifiedAt: new Date(candidate.verifiedAt), verificationMethod: candidate.verificationMethod, calculationMethod: candidate.calculationMethod,
              sourceDocumentId: documentId, previousVersionId: previous ?? null, origin: context.origin, preparedBy: context.preparedBy, preparedReason: reason,
            },
          });
          written += 1;
        }
      }
      return written;
    });
  }

  /** <remarks>Çağrıldığı yer: POST /interest-rates/documents.</remarks> */
  async addDocument(actor: Actor, file: { originalname?: string; buffer?: Buffer } | undefined): Promise<{ id: string; fileName: string; sha256: string }> {
    const officeId = await this.ownerOffice(actor);
    if (!file?.buffer?.length) throw new BadRequestException('Kaynak belgesini seçin.');
    const mimeType = documentType(file.buffer);
    if (!mimeType) throw new BadRequestException('Kaynak belgesi PDF, PNG ya da JPEG olmalıdır.');
    return this.storeDocument(this.prisma, officeId, { fileName: file.originalname ?? 'belge', mimeType, content: file.buffer, addedBy: actor.id });
  }

  /**
   * Belgeyi özetiyle saklar; aynı içerik bir kez saklanır.
   *
   * <remarks>Çağrıldığı yerler: addDocument(); prepare() (otomatik okunan resmî sayfa).</remarks>
   */
  private async storeDocument(db: Pick<Tx, 'rateSourceDocument'>, officeId: string, document: SourceDocumentInput) {
    const sha256 = createHash('sha256').update(document.content).digest('hex');
    const fileName = document.fileName.replace(/[^\p{L}\p{N} ._()-]/gu, '_').slice(0, 200) || 'belge';
    await db.rateSourceDocument.createMany({
      data: [{ tenantId: officeId, fileName, mimeType: document.mimeType, sha256, sizeBytes: document.content.length, content: document.content, sourceUrl: document.sourceUrl ?? null, addedBy: document.addedBy }],
      skipDuplicates: true,
    });
    return db.rateSourceDocument.findUniqueOrThrow({ where: { tenantId_sha256: { tenantId: officeId, sha256 } }, select: { id: true, fileName: true, sha256: true } });
  }

  private async assertDocument(officeId: string, documentId: string): Promise<void> {
    if (!(await this.prisma.rateSourceDocument.findFirst({ where: { id: documentId, tenantId: officeId }, select: { id: true } }))) {
      throw new BadRequestException('Kaynak belgesi bulunamadı. Belgeyi yeniden yükleyin.');
    }
  }

  /** <remarks>Çağrıldığı yer: POST /interest-rates/proposals/attach-document.</remarks> */
  async attachDocument(actor: Actor, ids: readonly string[], documentId: string): Promise<{ updated: number }> {
    const officeId = await this.ownerOffice(actor);
    await this.assertDocument(officeId, documentId);
    return this.prisma.$transaction(async (tx) => {
      const rows = await this.pendingForDecision(tx, actor, officeId, ids);
      await tx.rateProposal.updateMany({ where: { id: { in: rows.map((row) => row.id) } }, data: { sourceDocumentId: documentId } });
      return { updated: rows.length };
    });
  }

  /**
   * Adayları yürürlüğe koyar. Kaynak belgesi olmayan tek aday bile varsa hiçbiri onaylanmaz.
   *
   * <remarks>Çağrıldığı yer: POST /interest-rates/proposals/approve.</remarks>
   */
  async approve(actor: Actor, ids: readonly string[], reason: string): Promise<{ approved: number }> {
    const officeId = await this.ownerOffice(actor);
    const why = requiredReason(reason);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const rows = await this.pendingForDecision(tx, actor, officeId, ids);
        const missing = rows.filter((row) => !row.sourceDocumentId);
        if (missing.length > 0) throw refuse('RATE_DOCUMENT_REQUIRED', `Onay verilmedi: ${missing.length} adayın kaynak belgesi yok. Önce resmî belgeyi ekleyin.`);
        const decision = { decidedById: actor.id, decidedAt: new Date(), decisionReason: why };
        // Önce eski tutarın yerine geçilir, sonra karar yazılır, en son oran satırı: veritabanı satırı yalnız onaylı adaydan kabul eder
        if (rows[0].kind === MINIMUM_RECOVERY_KIND) await this.supersedeAmounts(tx, rows);
        await tx.rateProposal.updateMany({ where: { id: { in: rows.map((row) => row.id) } }, data: { status: PROPOSAL_STATUS.APPROVED, ...decision } });
        if (rows[0].kind !== MINIMUM_RECOVERY_KIND) {
          await this.rateSchedule.applyApproved(tx, rows.map((row) => ({
            interestType: row.kind as InterestTypeCode, validFrom: isoDay(row.validFrom), validTo: isoDay(row.validTo), annualRate: Number(row.annualRate),
            source: row.source as RateSourceType, sourceRef: row.sourceRef, sourceUrl: row.sourceUrl,
            ...(row.gazetteDate ? { gazetteDate: isoDay(row.gazetteDate) } : {}), ...(row.gazetteNumber ? { gazetteNumber: row.gazetteNumber } : {}),
            verifiedAt: isoDay(row.verifiedAt), verificationMethod: row.verificationMethod, calculationMethod: row.calculationMethod,
            sourceDocumentId: row.sourceDocumentId, proposalId: row.id, preparedAt: row.createdAt,
          })), officeId, { actor: actor.id, approvedById: actor.id, reason: why });
        }
        return { approved: rows.length };
      });
    } catch (error) {
      if (error instanceof RateWriteRefusedError) throw refuse(error.reason, error.message);
      throw error;
    }
  }

  /** <remarks>Çağrıldığı yer: POST /interest-rates/proposals/reject.</remarks> */
  async reject(actor: Actor, ids: readonly string[], reason: string): Promise<{ rejected: number }> {
    const officeId = await this.ownerOffice(actor);
    const why = requiredReason(reason);
    return this.prisma.$transaction(async (tx) => {
      const rows = await this.pendingForDecision(tx, actor, officeId, ids);
      await tx.rateProposal.updateMany({
        where: { id: { in: rows.map((row) => row.id) } }, data: { status: PROPOSAL_STATUS.REJECTED, decidedById: actor.id, decidedAt: new Date(), decisionReason: why },
      });
      return { rejected: rows.length };
    });
  }

  /** Karar kilidi: yetki değişikliği ve eşzamanlı ikinci karar bekler; yetki ve adayların durumu kilit altında yeniden okunur. */
  private async pendingForDecision(tx: Tx, actor: Actor, officeId: string, ids: readonly string[]): Promise<RateProposal[]> {
    await lockFinanceAuthorityInTx(tx, actor.tenantId, 'USE');
    if ((await financeManagerId(tx, actor.tenantId)) !== actor.id) throw new ForbiddenException(RATE_OWNER_REQUIRED);
    const unique = [...new Set(ids)];
    const where = { id: { in: unique }, tenantId: officeId };
    const kinds = [...new Set((await tx.rateProposal.findMany({ where, select: { kind: true } })).map((row) => row.kind))];
    if (kinds.length === 0) throw new NotFoundException('Oran adayı bulunamadı.');
    if (kinds.length > 1) throw new BadRequestException('Her oran türü ayrı karara bağlanır; tek türün adaylarını seçin.');
    await this.lockKind(tx, officeId, kinds[0]);
    const rows = await tx.rateProposal.findMany({ where: { ...where, status: PROPOSAL_STATUS.PENDING }, orderBy: { validFrom: 'asc' } });
    if (rows.length !== unique.length) throw refuse('RATE_PROPOSAL_CHANGED', 'Adaylardan en az biri artık karar beklemiyor. Listeyi yenileyip yeniden seçin.');
    return rows;
  }

  /**
   * `rows` başlangıç gününe göre sıralıdır. Birlikte seçilen tutarlar da birbiriyle çakışamaz; oranlarda aynı denetim RateScheduleService.write()'tadır.
   *
   * <remarks>Çağrıldığı yer: RateProposalService.approve()</remarks>
   */
  private async supersedeAmounts(tx: Tx, rows: readonly RateProposal[]): Promise<void> {
    const clash = rows.find((row, i) => rows.slice(0, i).some((earlier) => earlier.validTo >= row.validFrom));
    if (clash) {
      throw refuse('RATE_OVERLAP', `Onay verilmedi: ${trDay(isoDay(clash.validFrom))} – ${trDay(isoDay(clash.validTo))} dönemi için birden çok tutar seçildi. Aynı dönemde yalnız birini onaylayın, ötekini reddedin.`);
    }
    for (const row of rows) {
      const active = await tx.rateProposal.findMany({
        where: { tenantId: row.tenantId, kind: row.kind, status: PROPOSAL_STATUS.APPROVED, validFrom: { lte: row.validTo }, validTo: { gte: row.validFrom } },
      });
      if (active.some((old) => old.id !== row.previousVersionId)) {
        throw refuse('RATE_CHANGED', 'Tutar yürürlüğe girmedi: dönem, aday hazırlandıktan sonra değişti. Adayı reddedip yeniden hazırlayın.');
      }
      if (active.length > 0) {
        await tx.rateProposal.updateMany({ where: { id: { in: active.map((old) => old.id) } }, data: { status: PROPOSAL_STATUS.SUPERSEDED, supersededById: row.id } });
      }
    }
  }

  private async lockKind(tx: Tx, officeId: string, kind: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`rate-proposal:${officeId}:${kind}`}, 0))`;
  }
}

/** Resmî kaynak denetimi yalnız açıkça açılırsa çalışır. */
export const isOfficialRateCheckEnabled = (): boolean => process.env.OFFICIAL_RATE_CHECK_ENABLED === 'true';

function requiredReason(reason: string): string {
  const text = reason?.trim();
  if (!text) throw new BadRequestException('Gerekçe yazın.');
  return text;
}

/** Satır, adayın bütün dönemini aynı değerle kapsıyor mu? */
const sameValue = (row: RateProposal, candidate: OfficialValueCandidate): boolean =>
  isoDay(row.validFrom) <= candidate.validFrom && isoDay(row.validTo) >= candidate.validTo
  && (row.annualRate === null ? null : Number(row.annualRate)) === candidate.annualRate && (row.amount === null ? null : Number(row.amount)) === candidate.amount;

const trNumber = (value: number): string => value.toFixed(2).replace('.', ',');
const describeValue = (row: { validFrom: Date; validTo: Date | null; annualRate: Prisma.Decimal | null; amount?: Prisma.Decimal | null }): string =>
  `${trDay(isoDay(row.validFrom))} – ${row.validTo ? trDay(isoDay(row.validTo)) : 'bitişi yok'}, ${row.amount ? `${trNumber(Number(row.amount))} TL` : `%${trNumber(Number(row.annualRate) * 100)}`}`;
