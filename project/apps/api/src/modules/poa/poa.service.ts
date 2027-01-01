import type { Prisma } from '@prisma/client';
import { assertClientObjectScope, clientCaseObjectScope, clientObjectScope } from '../client/client-object-scope';
import { assertOwnedObjectClientScope } from '../client/client-owned-object-scope';
import { decideClientWorkspaceCommand, CLIENT_MUTATION_REASON } from '../client/client-mutation-policy';
import { Injectable, Logger, NotFoundException, BadRequestException, ForbiddenException, ConflictException } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { PoaStatus, PoaScopeType } from "@prisma/client";
import * as fs from "fs";
import * as path from "path";
import { createHash, randomUUID } from "node:crypto";
import { withSystemCreation } from "../task/task-history";
import { AuditService } from "../audit/audit.service";
import { OfficeApprovalService } from "../office-approval/office-approval.service";
import { RuntimeStoragePaths, runtimeStoragePaths } from "../../common/storage/runtime-storage-paths";
import type { AuditActor } from "@/modules/client/client.service";
import {
  CLIENT_WORKSPACE_COMMAND,
  runAuthorizedClientWorkspaceCommand,
  type ClientWorkspaceCommandActor,
} from "../client/client-workspace-command-authority";
import { CLIENT_REACTIVATION_UNAVAILABLE } from "../client-notification/inactive-client";
import { dayInput } from "../../common/calendar-day.validator";

export const POA_UPLOAD_ALLOWED_MIME_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/jpg"] as const;
export const POA_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

const POA_DISMISSAL_ACTION = "POA_DISMISSAL_RECEIVED";
const POA_DISMISSAL_DECISION_ACTION = "POA_DISMISSAL_DECIDED";
const POA_DISMISSAL_REASON_MIN = 10;
const POA_FILE_EXTENSION: Record<string, string> = { "application/pdf": ".pdf", "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/png": ".png" };

/** Azil belgesiyle birlikte girilen bilgiler (R06 / S31); hepsi isteğe bağlıdır. `noticeDate`: YYYY-AA-GG. */
export interface PoaDismissalInput {
  notaryName?: string;
  noticeDate?: string;
  journalNo?: string;
  /** Azil bildirimini gönderen kişi (owner kararı 27.12.2026, soru 31). */
  sender?: string;
}

/** Avukatın mükerrer adayı hakkındaki kararı: ayrı kayıt ya da `duplicateOfId` kaydının mükerreri. */
export interface PoaDismissalDecisionInput {
  decision?: string;
  duplicateOfId?: string;
  reason?: string;
}

/** İncelemeye alınan azil belgesi kaydı (`AuditLog.metadata`). Sunucu dosya adı dışarı verilmez. */
interface PoaDismissalRecord {
  sha256: string;
  storedFile: string;
  mimeType: string;
  fileSize: number;
  notaryName: string | null;
  noticeDate: string | null;
  journalNo: string | null;
  /** 27.12.2026 öncesinde alınan belgelerde bu alan yoktur. */
  sender?: string | null;
  taskId: string;
}

/** Avukat kararı kaydı (`AuditLog.metadata`); karar değişirse yeni satır eklenir, eskisi kalır. */
interface PoaDismissalDecision {
  recordId: string;
  decision: "SEPARATE" | "DUPLICATE";
  duplicateOfId: string | null;
  reason: string;
}

const optionalText = (value: unknown, label: string): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > 200) throw new BadRequestException(`${label} geçersiz`);
  return value.trim() || null;
};

function parsePoaDismissalInput(input: PoaDismissalInput | undefined) {
  const noticeDate = optionalText(input?.noticeDate, "Azil tarihi");
  if (noticeDate) {
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(noticeDate) ? new Date(`${noticeDate}T00:00:00Z`) : null;
    if (!parsed || isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== noticeDate) throw new BadRequestException("Azil tarihi geçersiz");
  }
  return { notaryName: optionalText(input?.notaryName, "Noter adı"), noticeDate, journalNo: optionalText(input?.journalNo, "Yevmiye no"),
    sender: optionalText(input?.sender, "Gönderen") };
}

/**
 * Mükerrer ADAYI mı (owner kararı 27.12.2026, soru 31): aynı vekâletnamede dosyanın kendisi aynı ya da tarih + gönderen ikisi de
 * dolu ve eşit ya da noter + tarih + yevmiye üçü de dolu ve eşit. Boş alanla eşitlik kurulmaz. Sonuç yalnız uyarıdır: belge her
 * durumda kaydedilir ve incelemeye alınır; mükerrer olup olmadığını avukat belirler.
 */
function isDismissalCandidate(a: PoaDismissalFacts, b: PoaDismissalFacts): boolean {
  if (a.sha256 === b.sha256) return true;
  if (!a.noticeDate || a.noticeDate !== b.noticeDate) return false;
  const key = (value?: string | null) => (value ?? "").replace(/\s+/g, "").toLocaleUpperCase("tr-TR");
  const same = (left?: string | null, right?: string | null) => !!key(left) && key(left) === key(right);
  if (same(a.sender, b.sender)) return true;
  return same(a.journalNo, b.journalNo) && !!normalizeNotaryName(a.notaryName) && normalizeNotaryName(a.notaryName) === normalizeNotaryName(b.notaryName);
}
type PoaDismissalFacts = Pick<PoaDismissalRecord, "sha256" | "notaryName" | "noticeDate" | "journalNo" | "sender">;

/** D-5: legacy `POST /poa/:id/upload` yaniti — sunucu dosya yolu YOK. */
export interface LegacyPoaUploadResult {
  success: true;
  hasFile: true;
  fileSize: number | null;
  mimeType: string | null;
}

export interface ClientWorkspacePoaUploadResult {
  clientId: string;
  poaId: string;
  hasFile: true;
  fileSize: number | null;
  mimeType: string | null;
}

export function validatePoaUploadFile(file: Express.Multer.File | undefined): asserts file is Express.Multer.File {
  if (!file) {
    throw new BadRequestException("Dosya yuklenmedi");
  }

  if (!POA_UPLOAD_ALLOWED_MIME_TYPES.includes(file.mimetype as any)) {
    throw new BadRequestException("Sadece PDF ve goruntu dosyalari (JPG, PNG) yuklenebilir");
  }

  if (file.size > POA_UPLOAD_MAX_BYTES) {
    throw new BadRequestException("Dosya boyutu 10MB'dan buyuk olamaz");
  }
}

// ── PR-2: POA semantik idempotency saf yardımcıları ──
// Dedupe anahtarı: clientId + normalizedNotaryName + dateIssued (aktif). poaNumber/yevmiyeNo
// OCR-gürültülü → anahtar DEĞİL. documentHash bu PR dışında.

/**
 * Noter adını EŞLEŞTİRME için normalize eder (PR-2b hardening). Yalnız karşılaştırma anahtarı;
 * saklanan değer DEĞİŞMEZ. OCR varyanslarını yutar: diakritik folding + noktalama temizliği +
 * tek boşluk + uppercase. "BÜLENT OVEN" = "BÜLENT ÖVEN" = "BÜLENT ÖVEN." = "bülent  öven" → "BULENT OVEN".
 */
export function normalizeNotaryName(name?: string | null): string {
  return (name || "")
    .replace(/ı/g, "i").replace(/İ/g, "i") // TR noktasız/noktalı i (NFD tam çözmez)
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "") // birlesik aksanlari sok: s g u o c
    .replace(/[^a-zA-Z0-9\s]/g, " ") // noktalama → boşluk
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

/** İki vekalet tarihinin AYNI GÜN olup olmadığı (saat/zaman dilimi yok say). */
export function sameIssueDay(a?: Date | string | null, b?: Date | string | null): boolean {
  if (!a || !b) return false;
  const da = new Date(a);
  const db = new Date(b);
  if (isNaN(da.getTime()) || isNaN(db.getTime())) return false;
  return da.toISOString().slice(0, 10) === db.toISOString().slice(0, 10);
}

/** Mevcut kayıttaki BOŞ alanları yeni taramadan gelen değerle doldurur; DOLU alanları EZMEZ. */
export function buildPoaEnrichment(existing: any, dto: any): Record<string, any> {
  const fields = ["notaryCity", "journalNo", "poaNumber", "validUntil", "scopeDescription"];
  const out: Record<string, any> = {};
  for (const f of fields) {
    const cur = existing?.[f];
    const empty = cur === null || cur === undefined || (typeof cur === "string" && cur.trim() === "");
    const incoming = dto?.[f];
    const hasIncoming = incoming !== null && incoming !== undefined && incoming !== "";
    if (empty && hasIncoming) out[f] = incoming;
  }
  return out;
}

export interface CreatePoaDto {
  clientId: string;
  notaryName?: string;
  notaryCity?: string;
  journalNo?: string;
  poaNumber?: string;
  dateIssued?: Date;
  isLimited?: boolean;
  validUntil?: Date;
  scopeType?: PoaScopeType;
  scopeDescription?: string;
  canCollect?: boolean;
  canWaive?: boolean;
  canSettle?: boolean;
  canRelease?: boolean;
  lawyerIds?: string[];
}

/**
 * D-4 (owner GO 2026-09-06): update ile YAZILABILIR alanlar acikca sinirlidir. `status`/`isActive`
 * (lifecycle — yalniz revoke yolu), `clientId` (sahiplik) ve dosya alanlari (yalniz upload/deleteFile)
 * bu tipte YOKTUR; runtime'da `projectPoaWritableInput` gonderilirse 400 ile REDDEDER.
 */
export type UpdatePoaDto = Partial<Omit<CreatePoaDto, 'clientId'>>;

export interface PoaScopeAssessment {
  scopeStatus: 'NOT_EVALUATED';
  scopeMessage: string;
}

export const POA_SCOPE_NOT_EVALUATED: PoaScopeAssessment = {
  scopeStatus: 'NOT_EVALUATED',
  scopeMessage: 'İşlem/dosya kapsamı doğrulanmadı. Gönderim yetkisi ayrıca denetlenir.',
};

/** İşlem içi / dışı ortak okuma-yazma istemcisi (F08 R03 PR-7). */
type PoaDb = Prisma.TransactionClient | PrismaService;

/**
 * F08 R03 PR-7 (§3.16) — dış okuma projeksiyonu: iç dosya yolu (`filePath`) yanıtta bulunmaz;
 * yerine yalnız dosyanın VAR olduğunu söyleyen `hasFile` döner. Diğer iş alanları (dosya boyutu
 * ve türü dahil) aynen kalır. Model A alanlarına dokunmaz. Saf işlevdir.
 *
 * @remarks Çağrıldığı yerler: PoaService'in aktör-yüzlü okumaları (findByClientForActor,
 * findOneForActor, getExpiringPoasForActor), create() / update() dönüşü, presentPoaValidation().
 */
export function presentPoaRead<T extends { filePath?: string | null }>(
  row: T,
): Omit<T, 'filePath'> & { hasFile: boolean } {
  const { filePath, ...rest } = row;
  return { ...rest, hasFile: typeof filePath === 'string' && filePath.length > 0 };
}

/** Geçerlilik yanıtındaki `poa` satırına aynı projeksiyonu uygular; diğer alanlar değişmez. */
export function presentPoaValidation<T extends { poa?: any }>(result: T): T {
  return result?.poa ? { ...result, poa: presentPoaRead(result.poa) } : result;
}

/** Var olmayan ve kapsam dışındaki vekâletin ortak 404 metni (K-EK-09). */
const POA_NOT_FOUND = "Vekalet bulunamadı";

export interface PoaValidationResult extends PoaScopeAssessment {
  isValid: boolean;
  poa?: any;
  message?: string;
  daysRemaining?: number;
}

// ── D-4 (owner GO 2026-09-06): POA yazma yuzeyi — alan allowlist'leri (mass-assignment KAPALI) ──
/** OK-01: dosya alanlari yalniz yetkili upload/deleteFile yolundan degisir. */
export const POA_CREATE_WRITABLE_FIELDS: readonly string[] = [
  'clientId', 'notaryName', 'notaryCity', 'journalNo', 'poaNumber', 'dateIssued', 'isLimited', 'validUntil',
  'scopeType', 'scopeDescription', 'canCollect', 'canWaive', 'canSettle', 'canRelease',
  'lawyerIds',
];
/** UPDATE ile yazilabilir alanlar: lifecycle, sahiplik ve dosya alanlari HARIC. */
export const POA_UPDATE_WRITABLE_FIELDS: readonly string[] = [
  'notaryName', 'notaryCity', 'journalNo', 'poaNumber', 'dateIssued', 'isLimited', 'validUntil',
  'scopeType', 'scopeDescription', 'canCollect', 'canWaive', 'canSettle', 'canRelease', 'lawyerIds',
];
/** Her iki islemde de gonderilmesi REDDEDILEN alanlar (sessizce dusurulmez): lifecycle/sahiplik yan kapidan gecemez. */
export const POA_REJECTED_FIELDS: readonly string[] = ['status', 'isActive', 'tenantId', 'id', 'createdAt', 'updatedAt', 'filePath', 'fileSize', 'mimeType'];
/** UPDATE'te ayrica reddedilen alan: sahiplik degisimi. */
export const POA_UPDATE_REJECTED_FIELDS: readonly string[] = ['clientId'];

/**
 * Ham govdeyi yazilabilir alanlara indirger. Reddedilen alanlar 400 + stabil `reasonCode` +
 * yalniz alan ADLARI (deger tasinmaz); allowlist disi diger anahtarlar dusurulur.
 */
export function projectPoaWritableInput(
  input: Record<string, unknown> | null | undefined,
  op: 'CREATE' | 'UPDATE',
): Record<string, unknown> {
  const src = (input ?? {}) as Record<string, unknown>;
  const rejectedSet = op === 'UPDATE' ? [...POA_REJECTED_FIELDS, ...POA_UPDATE_REJECTED_FIELDS] : POA_REJECTED_FIELDS;
  const offendingFields = Object.keys(src).filter((k) => src[k] !== undefined && rejectedSet.includes(k));
  if (offendingFields.length > 0) {
    throw new BadRequestException({
      message: 'Bu alanlar bu istekle yazilamaz (lifecycle/sahiplik/dosya alanlari ayri yollardan degisir)',
      reasonCode: 'POA_FIELD_NOT_WRITABLE',
      offendingFields,
    });
  }
  const allow = op === 'UPDATE' ? POA_UPDATE_WRITABLE_FIELDS : POA_CREATE_WRITABLE_FIELDS;
  const out: Record<string, unknown> = {};
  for (const k of allow) if (src[k] !== undefined) out[k] = src[k];
  for (const [k, label] of [['dateIssued', 'Vekâletname tarihi'], ['validUntil', 'Geçerlilik bitiş tarihi']] as const) if (k in out) out[k] = dayInput(out[k] as string, label);
  return out;
}

@Injectable()
export class PoaService {
  private readonly logger = new Logger(PoaService.name);

  // P1A: OfficeApprovalService revoke capability-gate için (ClientService.assertCanManageLifecycle /
  // LawyerService.assertCanManageLawyerLifecycle ile birebir desen). AuditService @Global (AuditModule).
  private readonly storage: RuntimeStoragePaths;

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private officeApproval: OfficeApprovalService,
    storage?: RuntimeStoragePaths,
  ) {
    // DI her zaman saglar (StorageModule @Global). Dogrudan `new` ile kurulan
    // testlerde ayni cozumleme/dogrulama zinciri kullanilir — production'da
    // eksik/guvensiz kok yine HARD FAIL uretir.
    this.storage = storage ?? runtimeStoragePaths();
  }

  /**
   * D-4: C2 frozen primitive'inin bagimliliklari — elevated sinyali OFFICE'ten (`isApproverEligible`,
   * yalniz gerektiginde), audit `AuditService.log`. OFFICE eligibility hesabi KOPYALANMAZ.
   */
  private workspaceCommandDeps() {
    return {
      isApproverEligible: (userId: string, actorTenantId: string) =>
        this.officeApproval.isApproverEligible(userId, actorTenantId),
      auditLog: (input: Parameters<AuditService['log']>[0]) => this.audit.log(input),
    };
  }

  private async caseLinkPoa(db: Prisma.TransactionClient, id: string, tenantId: string, actor: ClientWorkspaceCommandActor) {
    if (!actor?.userId || actor.tenantId !== tenantId) throw new ForbiddenException({ code: 'CLIENT_READ_DENIED' });
    const currentUser = await db.user.findFirst({
      where: { id: actor.userId, tenantId, isActive: true, role: { in: ['USER', 'ADMIN'] } }, select: { role: true },
    });
    if (!currentUser || currentUser.role !== String(actor.role ?? '').trim().toUpperCase()) {
      throw new ForbiddenException({ code: 'CLIENT_READ_DENIED' });
    }
    const poa = await db.clientPowerOfAttorney.findFirst({
      where: { id, tenantId, client: { tenantId } }, select: { id: true, clientId: true, updatedAt: true },
    });
    if (!poa) throw new NotFoundException(POA_NOT_FOUND);
    await assertOwnedObjectClientScope(POA_NOT_FOUND, db, tenantId, actor.userId, poa.clientId);
    return poa;
  }

  private async canManageCaseLinks(actor: ClientWorkspaceCommandActor, tenantId: string): Promise<boolean> {
    const coarse = decideClientWorkspaceCommand({ userId: actor.userId, role: actor.role, elevatedAuthority: false });
    if (coarse.allowed) return true;
    if (coarse.reasonCode !== CLIENT_MUTATION_REASON.WORKSPACE_COMMAND_DENIED) return false;
    return decideClientWorkspaceCommand({ userId: actor.userId, role: actor.role,
      elevatedAuthority: await this.officeApproval.isApproverEligible(actor.userId!, tenantId) }).allowed;
  }

  /** Declared links only: neither a validity result nor UYAP operation authority. */
  async listCaseLinks(id: string, tenantId: string, actor: ClientWorkspaceCommandActor) {
    return this.prisma.$transaction(async (tx) => {
      const poa = await this.caseLinkPoa(tx, id, tenantId, actor);
      const scope = await clientCaseObjectScope(tx, tenantId, actor.userId);
      const links = await tx.poaCaseLink.findMany({
        where: { poaId: id, tenantId, clientId: poa.clientId, case: scope },
        select: { caseId: true, sourcePoaUpdatedAt: true, case: { select: { fileNumber: true } } },
        orderBy: { caseId: 'asc' },
      });
      return { data: links.map(link => ({ caseId: link.caseId, fileNumber: link.case.fileNumber,
        sourcePoaUpdatedAt: link.sourcePoaUpdatedAt.toISOString(),
        sourceChanged: link.sourcePoaUpdatedAt.getTime() !== poa.updatedAt.getTime() })),
        poaUpdatedAt: poa.updatedAt.toISOString(), visibility: 'AUTHORIZED_CASES_ONLY' as const,
        canManageLinks: await this.canManageCaseLinks(actor, tenantId) };
    }, { isolationLevel: 'RepeatableRead' });
  }

  async listCaseLinkCandidates(id: string, query: { page?: string; limit?: string; q?: string }, tenantId: string, actor: ClientWorkspaceCommandActor) {
    const parsePage = (raw: unknown, fallback: number, maximum: number) => {
      if (raw === undefined) return fallback;
      if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) || Number(raw) > maximum) {
        throw new BadRequestException('Geçersiz sayfalama');
      }
      return Number(raw);
    };
    const page = parsePage(query.page, 1, 100000), limit = parsePage(query.limit, 20, 100);
    if (query.q !== undefined && (typeof query.q !== 'string' || query.q.length > 120)) throw new BadRequestException('Geçersiz dosya araması');
    return this.prisma.$transaction(async (tx) => {
      const poa = await this.caseLinkPoa(tx, id, tenantId, actor);
      const scope = await clientCaseObjectScope(tx, tenantId, actor.userId);
      const where: Prisma.CaseWhereInput = { AND: [scope, { caseClients: { some: { clientId: poa.clientId } } },
        ...(query.q?.trim() ? [{ fileNumber: { contains: query.q.trim(), mode: 'insensitive' as const } }] : [])] };
      const [cases, total] = await Promise.all([
        tx.case.findMany({ where, select: { id: true, fileNumber: true }, orderBy: { id: 'asc' }, skip: (page - 1) * limit, take: limit }),
        tx.case.count({ where }),
      ]);
      return { data: cases.map(c => ({ caseId: c.id, fileNumber: c.fileNumber })),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
    }, { isolationLevel: 'RepeatableRead' });
  }

  async linkCase(id: string, caseId: string, input: { expectedPoaUpdatedAt: string }, tenantId: string, actor: ClientWorkspaceCommandActor) {
    return this.changeCaseLink(id, caseId, input, tenantId, actor, true);
  }

  async unlinkCase(id: string, caseId: string, input: { expectedPoaUpdatedAt: string }, tenantId: string, actor: ClientWorkspaceCommandActor) {
    return this.changeCaseLink(id, caseId, input, tenantId, actor, false);
  }

  private async changeCaseLink(id: string, caseId: string, input: { expectedPoaUpdatedAt: string }, tenantId: string, actor: ClientWorkspaceCommandActor, linked: boolean) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => k !== 'expectedPoaUpdatedAt') ||
      typeof input.expectedPoaUpdatedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input.expectedPoaUpdatedAt) ||
      !Number.isFinite(Date.parse(input.expectedPoaUpdatedAt)) || new Date(input.expectedPoaUpdatedAt).toISOString() !== input.expectedPoaUpdatedAt) throw new BadRequestException('POA kaynak sürümü zorunludur');
    if (typeof caseId !== 'string' || !caseId) throw new NotFoundException('Dosya bulunamadı');
    if (!actor?.userId || actor.tenantId !== tenantId) throw new ForbiddenException({ code: 'CLIENT_READ_DENIED' });
    return this.prisma.$transaction(async (tx) => {
      // Serialize only this POA's link commands and source changes, without modifying its updatedAt.
      await tx.$queryRaw`SELECT "id" FROM "ClientPowerOfAttorney" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
      const poa = await this.caseLinkPoa(tx, id, tenantId, actor);
      return runAuthorizedClientWorkspaceCommand({
        isApproverEligible: (userId, actorTenantId) => this.officeApproval.isApproverEligible(userId, actorTenantId, tx),
        auditLog: record => this.audit.logInTransaction(tx, record),
      }, actor, { tenantId, clientId: poa.clientId, commandType: CLIENT_WORKSPACE_COMMAND.POA_UPDATE }, async () => {
        await assertClientObjectScope(tx, tenantId, actor.userId, poa.clientId, caseId);
        if (new Date(input.expectedPoaUpdatedAt).getTime() !== poa.updatedAt.getTime()) {
          throw new ConflictException({ code: 'POA_SOURCE_CHANGED', message: 'Vekalet kaynağı değişti; yenileyip yeniden gözden geçirin.' });
        }
        const current = await tx.poaCaseLink.findUnique({ where: { poaId_caseId: { poaId: id, caseId } } });
        let changed = false;
        if (linked && !current) {
          await tx.poaCaseLink.create({ data: { tenantId, poaId: id, clientId: poa.clientId, caseId, sourcePoaUpdatedAt: poa.updatedAt } });
          changed = true;
        } else if (linked && current && current.sourcePoaUpdatedAt.getTime() !== poa.updatedAt.getTime()) {
          await tx.poaCaseLink.update({ where: { id: current.id }, data: { sourcePoaUpdatedAt: poa.updatedAt } });
          changed = true;
        } else if (!linked && current) {
          await tx.poaCaseLink.delete({ where: { id: current.id } });
          changed = true;
        }
        return { caseId, linked, changed, sourcePoaUpdatedAt: poa.updatedAt.toISOString() };
      }, result => ({ poaId: id, ...result, scope: 'DECLARED_CASE_LINK_ONLY' }));
    });
  }

  /**
   * Müvekkilin tüm vekaletlerini getir
   */
  /** External actor read. @remarks Called by PoaController.findByClient; raw internal readers retain their existing business authority. */
  async findByClientForActor(clientId: string, tenantId: string, actorUserId: string) {
    await assertClientObjectScope(this.prisma, tenantId, actorUserId, clientId);
    return (await this.findByClient(clientId, tenantId)).map(presentPoaRead);
  }

  /** @remarks Called by PoaController.findOne; resolves the real parent before access. Dış okuma: iç dosya yolu dönmez. */
  async findOneForActor(id: string, tenantId: string, actorUserId: string | undefined) {
    return presentPoaRead(await this.findOneRowForActor(id, tenantId, actorUserId));
  }

  /**
   * Aynı kapsam denetimi, HAM satırla (iç dosya yolu dahil) — yalnız servis içi dosya okuması içindir.
   * @remarks Çağrıldığı yerler: PoaService.findOneForActor, PoaService.getFile.
   */
  private async findOneRowForActor(id: string, tenantId: string, actorUserId: string | undefined) {
    const poa = await this.findOne(id, tenantId);
    await assertOwnedObjectClientScope(POA_NOT_FOUND, this.prisma, tenantId, actorUserId, poa.clientId);
    return poa;
  }

  /** @remarks Called by PoaController.checkValidPoa; internal validity consumers use checkValidPoa. */
  async checkValidPoaForActor(clientId: string, lawyerId: string, tenantId: string, actorUserId: string) {
    await assertClientObjectScope(this.prisma, tenantId, actorUserId, clientId);
    return presentPoaValidation(await this.checkValidPoa(clientId, lawyerId, tenantId));
  }

  /** @remarks Called by PoaController.checkValidPoaForLawyers; internal validity consumers retain the raw reader. */
  async checkValidPoaForLawyersForActor(clientId: string, lawyerIds: string[], tenantId: string, actorUserId: string) {
    await assertClientObjectScope(this.prisma, tenantId, actorUserId, clientId);
    return presentPoaValidation(await this.checkValidPoaForLawyers(clientId, lawyerIds, tenantId));
  }

  /** @remarks Called by PoaController.getExpiringPoas; the scheduled expiry path remains internal. */
  async getExpiringPoasForActor(tenantId: string, days: number, actorUserId: string) {
    const objectScope = await clientObjectScope(this.prisma, tenantId, actorUserId);
    return (await this.getExpiringPoas(tenantId, days, objectScope)).map(presentPoaRead);
  }

  async findByClient(clientId: string, tenantId: string) {
    return this.prisma.clientPowerOfAttorney.findMany({
      where: {
        clientId,
        client: { tenantId },
      },
      include: {
        lawyers: {
          include: {
            lawyer: {
              select: { id: true, name: true, surname: true, barNumber: true, barCity: true },
            },
          },
        },
      },
      orderBy: { dateIssued: "desc" },
    });
  }

  /**
   * Tek bir vekalet getir
   */
  async findOne(id: string, tenantId: string, db: PoaDb = this.prisma) {
    const poa = await db.clientPowerOfAttorney.findFirst({
      where: {
        id,
        client: { tenantId },
      },
      include: {
        client: { select: { id: true, displayName: true, type: true } },
        lawyers: {
          include: {
            lawyer: {
              select: { id: true, name: true, surname: true, barNumber: true, barCity: true },
            },
          },
        },
      },
    });

    if (!poa) {
      throw new NotFoundException(POA_NOT_FOUND);
    }

    return poa;
  }

  /**
   * Yeni vekalet oluştur
   */
  /**
   * Yeni vekalet olustur — D-4 (owner GO 2026-09-06): yetki + audit SERVIS GIRISINDE.
   *
   * Onceden yalniz JwtAuthGuard vardi: VIEWER bile vekalet olusturabiliyor, `status` varsayilani ACTIVE
   * oldugundan K9 capability bagi (canCollect/canSettle/...) yetkisiz olusturulan vekaletle etkinlesiyordu.
   * Simdi: `actor` ZORUNLU; C2 frozen primitive (`POA_CREATE`, esik ADMIN VEYA canonical elevated;
   * VIEWER/tanimsiz rol fail-closed; cross-tenant TENANT_MISMATCH) HERHANGI bir yazmadan ONCE; govde
   * `projectPoaWritableInput` ile allowlist'e indirgenir (`status`/`isActive`/`tenantId` gonderimi 400).
   * Istek basina TEK yetki karari ve TEK audit: dedup/suppress ve ic avukat baglama (`linkLawyers`)
   * ayri karar/audit URETMEZ; audit metadata `status: created | duplicate_suppressed`.
   *
   * @remarks Çağrıldığı yerler:
   * - PoaController.create() -> POST /poa
   */
  async create(dto: CreatePoaDto, tenantId: string, actor: ClientWorkspaceCommandActor) {
    const input = projectPoaWritableInput(dto as unknown as Record<string, unknown>, 'CREATE') as unknown as CreatePoaDto;
    if (!input.clientId) {
      throw new BadRequestException('clientId zorunludur');
    }
    const created = await runAuthorizedClientWorkspaceCommand(
      this.workspaceCommandDeps(),
      actor,
      { tenantId, clientId: input.clientId, commandType: CLIENT_WORKSPACE_COMMAND.POA_CREATE },
      async () => {
        await assertClientObjectScope(this.prisma, tenantId, actor?.userId, input.clientId);
        return this.createUnchecked(input, tenantId, actor?.userId);
      },
      (r: any) => ({
        poaId: r?.id ?? null,
        status: r?._suppressedDuplicate ? 'duplicate_suppressed' : 'created',
        lawyerCount: input.lawyerIds?.length ?? 0,
      }),
    );
    return presentPoaRead(created);
  }

  /**
   * Vekalet olusturma govdesi — yetki KARARI YOKTUR; yalniz `create()` (yetki verilmis) cagirir.
   * @remarks Çağrıldığı yerler: PoaService.create() (D-4 kapisindan sonra).
   */
  private async createUnchecked(dto: CreatePoaDto, tenantId: string, actorUserId: string | null | undefined) {
    // F08 R03 PR-7 (§3.16): vekâlet satırı ve avukat bağı AYNI işlemde yazılır; bağ hatası (ör.
    // bulunamayan avukat) satırı da geri alır — avukatsız yarım vekâlet kalmaz. Nesne kapsamı
    // yazımın işleminde yeniden okunur (karar ile yazım arasında kapsam değişirse yazım olmaz).
    return this.prisma.$transaction(async (tx) => {
      await assertClientObjectScope(tx, tenantId, actorUserId, dto.clientId);
      return this.createInTransaction(tx, dto, tenantId);
    });
  }

  /** @remarks Çağrıldığı yerler: PoaService.createUnchecked() (tek işlem gövdesi). */
  private async createInTransaction(tx: Prisma.TransactionClient, dto: CreatePoaDto, tenantId: string) {
    // Müvekkil kontrolü. K-EK-17: pasif müvekkile vekâlet eklenmez (mükerrer tarama dahil). Satır `FOR SHARE` ile
    // tutulur (emsal: client-approval.service assertActiveClient): eşzamanlı pasifleştirme ya bu işlemin bitmesini
    // bekler ya da burada güncel (pasif) değer okunur. Yetki ve nesne kapsamı çağıranda ÖNCE denetlenmiştir.
    await tx.$queryRaw`SELECT "id" FROM "Client" WHERE "id" = ${dto.clientId} AND "tenantId" = ${tenantId} FOR SHARE`;
    const client = await tx.client.findFirst({
      where: { id: dto.clientId, tenantId },
    });

    if (!client) {
      throw new NotFoundException("Müvekkil bulunamadı");
    }
    if (!client.isActive) {
      throw new ConflictException({
        message: `Pasif müvekkile vekalet eklenemez; önce müvekkili etkinleştirin. ${CLIENT_REACTIVATION_UNAVAILABLE}`,
        reasonCode: "POA_CLIENT_INACTIVE",
      });
    }

    // Süreli vekalet kontrolü
    if (dto.isLimited && !dto.validUntil) {
      throw new BadRequestException("Süreli vekalet için geçerlilik bitiş tarihi zorunludur");
    }

    // PR-2: SEMANTİK IDEMPOTENCY — aynı vekalet evrakı tekrar taranınca yeni kayıt AÇMA.
    // Anahtar: clientId + normalizedNotaryName + dateIssued (aktif). Anahtar eksikse (noter/tarih
    // yoksa) güvenli taraf = normal create (yanlış-merge etme). Eşleşme varsa mevcut aktif döner;
    // boş alanlar yeni taramadan zenginleşir, dolu alanlar ezilmez. (Aynı client+noter+gün gerçek
    // hayatta nadiren 2 ayrı vekalet olabilir → bu PR yalnız TARAMA kaynaklı duplicate'i bastırır;
    // kullanıcı "yine de yeni kayıt aç" override'ı ileride tasarlanabilir.)
    if (dto.notaryName && dto.dateIssued) {
      const activePoas = await tx.clientPowerOfAttorney.findMany({
        where: { clientId: dto.clientId, isActive: true },
      });
      const wantNotary = normalizeNotaryName(dto.notaryName);
      const match = activePoas.find(
        (poa) => normalizeNotaryName(poa.notaryName) === wantNotary && sameIssueDay(poa.dateIssued, dto.dateIssued),
      );
      if (match) {
        this.logger.warn(
          `[PR-2] duplicate scan suppressed → mevcut aktif vekalet döndürüldü (${match.id}); ` +
            `client=${dto.clientId}, noter="${dto.notaryName}", tarih=${dto.dateIssued}`,
        );
        const enrichment = buildPoaEnrichment(match, dto);
        if (Object.keys(enrichment).length > 0) {
          await tx.clientPowerOfAttorney.update({ where: { id: match.id }, data: enrichment });
        }
        // Fix E: suppress edilen MEVCUT POA'ya taramadan gelen lawyerIds'i idempotent +
        // tenant-güvenli reconcile et. Eskiden eklenmiyordu → reactivate edilen müvekkilde
        // aktif POA avukatsız kalıyordu ("geçerli vekalet bulunamadı"). addLawyers DEĞİŞMEDEN ayrı yol.
        await this.reconcileSuppressedLawyers(match.id, dto.lawyerIds, tenantId, tx);
        const existing = await this.findOne(match.id, tenantId, tx);
        // PR-2a: kullanıcıya "mükerrer bastırıldı" sinyali. TRANSIENT alan (persist edilmez,
        // API kontratı bozulmaz) → frontend bilgilendirici notice gösterir.
        return { ...(existing as any), _suppressedDuplicate: true };
      }
    }

    const { lawyerIds, clientId: _, ...poaData } = dto;

    // Vekalet oluştur
    const poa = await tx.clientPowerOfAttorney.create({
      data: {
        ...poaData,
        // UYAP-POA-TENANT-SAFETY-I01: tenant server-authoritative parametreden gelir; client
        // composite (id, tenantId) ile bağlanır → cross-tenant POA↔Client bağı DB'de imkânsız.
        tenant: { connect: { id: tenantId } },
        client: { connect: { id_tenantId: { id: dto.clientId, tenantId } } },
        status: PoaStatus.ACTIVE,
      },
      include: {
        lawyers: {
          include: {
            lawyer: {
              select: { id: true, name: true, surname: true, barNumber: true, barCity: true },
            },
          },
        },
      },
    });

    // Avukatları ekle
    if (lawyerIds && lawyerIds.length > 0) {
      await this.linkLawyers(poa.id, lawyerIds, tenantId, tx); // D-4: yetki+audit create()'te BIR kez; ic bag ayri karar URETMEZ
    }

    this.logger.log(`Yeni vekalet oluşturuldu: ${poa.id} (Müvekkil: ${client.displayName})`);

    return this.findOne(poa.id, tenantId, tx);
  }

  /**
   * Vekalet güncelle
   */
  /**
   * Vekalet guncelle — D-4: yetki + audit SERVIS GIRISINDE (`POA_UPDATE`, ADMIN VEYA elevated).
   * Yazilabilir alanlar `POA_UPDATE_WRITABLE_FIELDS` ile acikca sinirli: `status`/`isActive`
   * (lifecycle yalniz `delete()` = revoke, elevated-only), `clientId` ve dosya alanlari 400 ile
   * reddedilir → genel update daha siki lifecycle kuralini ASAMAZ. Avukat listesi degisimi ayni
   * istegin parcasidir (ayri karar/audit yok).
   *
   * @remarks Çağrıldığı yerler:
   * - PoaController.update() -> PUT /poa/:id
   */
  async update(id: string, dto: UpdatePoaDto, tenantId: string, actor: ClientWorkspaceCommandActor) {
    const input = projectPoaWritableInput(dto as unknown as Record<string, unknown>, 'UPDATE') as UpdatePoaDto;
    // Tenant-scoped okuma (yan etki YOK): audit entityId icin clientId; yok/cross-tenant → NotFound.
    const existing = await this.findOne(id, tenantId);
    // K-EK-09: kapsam yetkiden ÖNCE; yetkisiz kişi kapsam dışı vekâletin varlığını 403'ten öğrenemez.
    await assertOwnedObjectClientScope(POA_NOT_FOUND, this.prisma, tenantId, actor?.userId, existing.clientId);
    const updated = await runAuthorizedClientWorkspaceCommand(
      this.workspaceCommandDeps(),
      actor,
      { tenantId, clientId: existing.clientId, commandType: CLIENT_WORKSPACE_COMMAND.POA_UPDATE },
      () => this.updateUnchecked(id, input, tenantId, existing, actor?.userId),
      () => ({
        poaId: id,
        status: 'updated',
        fields: Object.keys(input).filter((k) => k !== 'lawyerIds'),
        lawyersReplaced: input.lawyerIds !== undefined,
      }),
    );
    return presentPoaRead(updated);
  }

  /**
   * Guncelleme govdesi — yetki KARARI YOKTUR; yalniz `update()` (yetki verilmis) cagirir.
   * @remarks Çağrıldığı yerler: PoaService.update() (D-4 kapisindan sonra).
   */
  private async updateUnchecked(id: string, dto: UpdatePoaDto, tenantId: string, existing: { validUntil?: Date | null; clientId: string }, actorUserId: string | null | undefined) {

    // Süreli vekalet kontrolü
    if (dto.isLimited && !dto.validUntil && !existing.validUntil) {
      throw new BadRequestException("Süreli vekalet için geçerlilik bitiş tarihi zorunludur");
    }

    const { lawyerIds, ...poaData } = dto;

    // F08 R03 PR-7 (§3.16): alan güncellemesi, eski bağların silinmesi ve yeni bağların yazılması
    // AYNI işlemdedir; bağ hatası (ör. bulunamayan avukat) alanları ve MEVCUT avukat bağlarını
    // olduğu gibi bırakır.
    const result = await this.prisma.$transaction(async (tx) => {
      // Aynı vekâletin güncellemeleri (yalnız avukat listesi değişse de) sıraya girer: eşzamanlı iki
      // "listeyi değiştir" isteği birleşik liste ya da iki ana vekil bırakamaz. Dosya bağı komutları
      // da aynı satır kilidini kullanır.
      await tx.$queryRaw`SELECT "id" FROM "ClientPowerOfAttorney" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
      await assertOwnedObjectClientScope(POA_NOT_FOUND, tx, tenantId, actorUserId, existing.clientId);
      await tx.clientPowerOfAttorney.update({
        where: { id },
        data: poaData,
      });

      // Avukatları güncelle
      if (lawyerIds !== undefined) {
        // Mevcut avukatları sil
        await tx.poaLawyer.deleteMany({ where: { poaId: id } });
        // Yeni avukatları ekle
        if (lawyerIds.length > 0) {
          await this.linkLawyers(id, lawyerIds, tenantId, tx); // D-4: tek karar/tek audit update()'te
        }
      }

      return this.findOne(id, tenantId, tx);
    });

    this.logger.log(`Vekalet güncellendi: ${id}`);

    return result;
  }

  /**
   * P1A (owner-locked 2026-07-02) — Vekaletname kalıcı hukuki yetki kaydı: fiziksel silme YOK.
   * ClientService.remove() / LawyerService.delete() ile BİREBİR desen (reuse, yeni altyapı YOK):
   * PARTNER veya canApproveOfficeActions=true delege avukat. PoaLawyer/PoaExpiryNotificationDelivery
   * ilişkilerine DOKUNULMAZ — status=REVOKED + isActive=false, checkValidPoa()'nın zaten okuduğu
   * aynı iki alan (böylece revoke aynı anda avukatın yetkisini de geçersiz kılar).
   */
  private async assertCanManagePoaLifecycle(userId: string | undefined, tenantId: string): Promise<void> {
    if (!userId || !(await this.officeApproval.isApproverEligible(userId, tenantId))) {
      throw new ForbiddenException(
        "Vekaleti iptal etme yetkiniz yok (PARTNER veya yetkilendirilmiş avukat gerekir)"
      );
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - PoaController.delete() → DELETE /poa/:id (userId req.user.id'den; Task P1A)
  ///
  /// Task P1A: bu artık fiziksel silme DEĞİL, status=REVOKED + isActive=false iptalidir.
  /// R06 / S31 (talimat tercihi): süresi dolmuş vekâlet, iptal yetkisi olan kişinin açık teyidi (`confirmExpired`) olmadan
  /// iptal edilmez (409); zaten iptal edilmiş kayıt değişmez ve iptal izi çoğalmaz; sonuç yine
  /// başarıdır, ikinci deneme `POA_REVOKE_REPEATED` adıyla ize yazılır (R06i S18, satır 86).
  /// </remarks>
  async delete(id: string, tenantId: string, actor?: AuditActor, options: { confirmExpired?: boolean } = {}) {
    const existing = await this.findOne(id, tenantId); // Yetki kontrolü + old snapshot
    // K-EK-09: kapsam yetkiden ÖNCE; yetkisiz kişi kapsam dışı vekâletin varlığını 403'ten öğrenemez.
    await assertOwnedObjectClientScope(POA_NOT_FOUND, this.prisma, tenantId, actor?.userId, existing.clientId);

    // P1A: iptal yetkisi — transaction'dan ÖNCE (yetkisiz aktör hiçbir yazma yapmaz).
    await this.assertCanManagePoaLifecycle(actor?.userId, tenantId);

    const revoked = existing.status === PoaStatus.REVOKED && !existing.isActive;
    const expired = existing.status === PoaStatus.EXPIRED || (existing.isLimited && !!existing.validUntil && existing.validUntil < new Date());
    if (expired && !revoked && options.confirmExpired !== true) {
      throw new ConflictException({
        code: "POA_EXPIRED_REVOKE_CONFIRMATION_REQUIRED",
        message: "Vekâletin süresi dolmuş. İptal, vekâletin durumunu değiştirir; yetkili avukatın açık teyidi gerekir. Sonradan gelen azil belgesini teyitsiz olarak incelemeye alabilirsiniz.",
      });
    }

    // P1A: revoke + audit AYNI transaction (old snapshot revoke ÖNCESİ alındı).
    return this.prisma.$transaction(async (tx) => {
      await assertOwnedObjectClientScope(POA_NOT_FOUND, tx, tenantId, actor?.userId, existing.clientId);
      const { count } = await tx.clientPowerOfAttorney.updateMany({
        where: { id, client: { tenantId }, OR: [{ status: { not: PoaStatus.REVOKED } }, { isActive: true }] },
        data: { status: PoaStatus.REVOKED, isActive: false },
      });
      if (count === 0) {
        await this.findOne(id, tenantId, tx); // kayıt yoksa 404; varsa zaten iptal edilmiştir
        await this.audit.logInTransaction(tx, { tenantId, action: "POA_REVOKE_REPEATED", entityType: "POA", entityId: id, userId: actor?.userId });
        return { success: true };
      }

      await this.audit.logInTransaction(tx, {
        tenantId,
        action: "POA_REVOKE",
        entityType: "POA",
        entityId: id,
        userId: actor?.userId,
        oldValues: existing,
        newValues: { status: PoaStatus.REVOKED, isActive: false },
        ...(expired ? { metadata: { expiredRevokeConfirmed: true } } : {}),
      });

      this.logger.log(`Vekalet iptal edildi: ${id}`);

      return { success: true };
    });
  }

  /**
   * R06 / S31 (talimat tercihi) — sonradan gelen azil belgesini İNCELEMEYE alır. Vekâletin durumuna, etkinliğine, bitiş
   * tarihine ve kendi belgesine dokunmaz; hukuki sonucu avukat belirler. Yetki, vekâlet belgesi yüklemeyle aynıdır.
   * Belge hiçbir zaman kendiliğinden atlanmaz (owner kararı 27.12.2026, soru 31): öncekine benziyorsa yalnız mükerrer ADAYI olarak
   * bildirilir (`isDismissalCandidate`) ve yine kendi kaydıyla görevini alır. Aynı vekâletin istekleri satır kilidiyle sıraya girer.
   * Kayıt = denetim satırı + inceleme görevi; ikisi aynı işlemdedir, işlem düşerse yazılan dosya da kaldırılır.
   *
   * @remarks Çağrıldığı yerler:
   * - PoaController.receiveDismissal() -> POST /poa/:id/dismissal-documents
   */
  async receiveDismissal(
    id: string, file: Express.Multer.File, input: PoaDismissalInput | undefined, tenantId: string, actor: ClientWorkspaceCommandActor,
  ): Promise<{ status: "RECEIVED"; recordId: string; taskId: string; duplicateCandidateOf: string[]; message: string }> {
    validatePoaUploadFile(file);
    await this.assertDismissalAccess(id, tenantId, actor, this.prisma);
    const details = parsePoaDismissalInput(input);
    const sha256 = createHash("sha256").update(file.buffer).digest("hex");
    let written: string | null = null;
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "ClientPowerOfAttorney" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
        const poa = await this.assertDismissalAccess(id, tenantId, actor, tx);
        const earlier = await this.dismissalRecords(id, tenantId, tx);
        const candidates = earlier.filter((row) => isDismissalCandidate({ sha256, ...details }, row.record)).map((row) => row.id);

        // Aynı dosya yeniden gelebilir: her kaydın kendi dosyası vardır, geri alınan işlem önceki kaydın dosyasını silmez.
        const uploadId = randomUUID();
        const storedFile = `azil_${id}_${uploadId}${POA_FILE_EXTENSION[file.mimetype]}`;
        const target = this.storage.filePath("POA_UPLOADS", storedFile, tenantId);
        fs.writeFileSync(target, file.buffer);
        written = target;

        const task = await tx.task.create({
          data: withSystemCreation({
            tenantId, clientId: poa.clientId, assigneeId: actor.userId, priority: "HIGH",
            title: "Azil belgesini inceleyin",
            description: "Müvekkilin vekâleti için azil belgesi geldi. Vekâletin durumu ve bitiş tarihi değiştirilmedi; belgenin sonucunu avukat belirlemelidir."
              + (candidates.length > 0 ? " Bu belge daha önce alınan bir azil belgesinin aynısı, yani mükerrer olabilir. Ayrı kayıt mı mükerrer mi olduğuna avukat, azil belgeleri listesinde gerekçesiyle karar vermelidir."
                : earlier.length > 0 ? " Bu vekâlet için daha önce de azil belgesi alınmış; aynı bildirim olup olmadığını denetleyin." : ""),
            dedupeKey: `POA_DISMISSAL:${id}:${uploadId}`,
          }, POA_DISMISSAL_ACTION),
        });
        const record: PoaDismissalRecord = { sha256, storedFile, mimeType: file.mimetype, fileSize: file.size, ...details, taskId: task.id };
        await this.audit.logInTransaction(tx, {
          tenantId, action: POA_DISMISSAL_ACTION, entityType: "POA", entityId: id, userId: actor.userId ?? undefined,
          metadata: { ...record },
        });
        const saved = (await this.dismissalRecords(id, tenantId, tx)).find((row) => row.record.taskId === task.id)!;
        return { status: "RECEIVED" as const, recordId: saved.id, taskId: task.id, duplicateCandidateOf: candidates,
          message: "Azil belgesi incelemeye alındı. Vekâletin durumu değişmedi."
            + (candidates.length > 0 ? " Belge daha önce alınan bir belgeye benziyor; ayrı kayıt mı mükerrer mi olduğuna avukat karar vermelidir." : "") };
      });
    } catch (error) {
      if (written) fs.rmSync(written, { force: true });
      throw error;
    }
  }

  /**
   * Vekâlet için incelemeye alınmış azil belgeleri; sunucudaki dosya adı ve özet dönmez.
   * @remarks Çağrıldığı yerler: PoaController.listDismissals() -> GET /poa/:id/dismissal-documents
   */
  async listDismissals(id: string, tenantId: string, actor: ClientWorkspaceCommandActor) {
    await this.findOneRowForActor(id, tenantId, actor.userId!);
    const rows = await this.dismissalRecords(id, tenantId, this.prisma);
    const decisions = await this.dismissalDecisions(id, tenantId, this.prisma);
    const canDecide = rows.length > 0 && (await this.isActiveLawyer(actor, tenantId, this.prisma)) && (await this.canManageCaseLinks(actor, tenantId));
    return rows.map(({ id: recordId, createdAt, record }, index) => {
      const decision = decisions.get(recordId);
      return {
        id: recordId, receivedAt: createdAt.toISOString(), notaryName: record.notaryName, noticeDate: record.noticeDate, journalNo: record.journalNo,
        sender: record.sender ?? null, fileName: `azil${path.extname(record.storedFile)}`,
        duplicateCandidateOf: rows.slice(0, index).filter((earlier) => isDismissalCandidate(record, earlier.record)).map((earlier) => earlier.id),
        decision: decision ? { decision: decision.decision, duplicateOfId: decision.duplicateOfId, reason: decision.reason, decidedAt: decision.decidedAt.toISOString() } : null,
        canDecide,
      };
    });
  }

  /**
   * Avukatın gerekçeli kararı (owner kararı 27.12.2026, soru 31): "ayrı kayıt" ya da "şu kaydın mükerreri". Belgeyi, görevini ve
   * vekâleti değiştirmez; hiçbir kaydı listeden düşürmez. Karar değiştirilebilir, eski karar kaydı kalır.
   * Mükerrer sayılan kayda dayanılmaz ve dayanılan kayıt mükerrer yapılmaz; böylece her bildirimin geçerli bir kaydı kalır.
   *
   * @remarks Çağrıldığı yerler: PoaController.decideDismissal() -> POST /poa/:id/dismissal-documents/:recordId/decision
   */
  async decideDismissal(id: string, recordId: string, input: PoaDismissalDecisionInput | undefined, tenantId: string, actor: ClientWorkspaceCommandActor) {
    await this.assertDismissalAccess(id, tenantId, actor, this.prisma);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ClientPowerOfAttorney" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
      await this.assertDismissalAccess(id, tenantId, actor, tx);
      if (!(await this.isActiveLawyer(actor, tenantId, tx))) {
        throw new ForbiddenException({ code: "POA_DISMISSAL_LAWYER_REQUIRED", message: "Azil belgesinin ayrı kayıt mı mükerrer mi olduğuna yalnız avukat karar verebilir." });
      }
      const rows = await this.dismissalRecords(id, tenantId, tx);
      if (!rows.some((row) => row.id === recordId)) throw new NotFoundException("Azil belgesi kaydı bulunamadı");
      const { decision, duplicateOfId } = input ?? {};
      if (decision !== "SEPARATE" && decision !== "DUPLICATE") throw new BadRequestException('"Ayrı kayıt" ya da "mükerrer" seçin.');
      const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
      if (reason.length < POA_DISMISSAL_REASON_MIN || reason.length > 1000) throw new BadRequestException(`Gerekçe en az ${POA_DISMISSAL_REASON_MIN}, en çok 1000 karakter olmalıdır.`);
      if (decision === "DUPLICATE") {
        if (duplicateOfId === recordId || !rows.some((row) => row.id === duplicateOfId)) throw new BadRequestException("Belgenin hangi kaydın mükerreri olduğunu seçin.");
        const decisions = await this.dismissalDecisions(id, tenantId, tx);
        if (decisions.get(duplicateOfId!)?.decision === "DUPLICATE") throw new ConflictException("Seçilen kayıt da mükerrer sayılmış; asıl kaydı seçin.");
        if ([...decisions.values()].some((row) => row.decision === "DUPLICATE" && row.duplicateOfId === recordId)) {
          throw new ConflictException("Başka bir belge bu kaydın mükerreri sayılmış; önce o kararı değiştirin.");
        }
      }
      const metadata: PoaDismissalDecision = { recordId, decision, duplicateOfId: decision === "DUPLICATE" ? duplicateOfId! : null, reason };
      await this.audit.logInTransaction(tx, {
        tenantId, action: POA_DISMISSAL_DECISION_ACTION, entityType: "POA", entityId: id, userId: actor.userId ?? undefined, metadata: { ...metadata },
      });
      return { success: true as const, message: decision === "DUPLICATE" ? "Belge mükerrer olarak işaretlendi; kaydı ve dosyası duruyor." : "Belge ayrı kayıt olarak işaretlendi." };
    });
  }

  private async isActiveLawyer(actor: ClientWorkspaceCommandActor, tenantId: string, db: PoaDb): Promise<boolean> {
    return !!actor.userId && !!(await db.lawyer.findFirst({ where: { tenantId, userId: actor.userId, isActive: true }, select: { id: true } }));
  }

  /** Her azil belgesi kaydının SON kararı. */
  private async dismissalDecisions(id: string, tenantId: string, db: PoaDb) {
    const rows = await db.auditLog.findMany({
      where: { tenantId, entityType: "POA", entityId: id, action: POA_DISMISSAL_DECISION_ACTION },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { createdAt: true, metadata: true },
    });
    return new Map(rows.map((row) => {
      const decision = row.metadata as unknown as PoaDismissalDecision;
      return [decision.recordId, { ...decision, decidedAt: row.createdAt }] as const;
    }));
  }

  /** @remarks Çağrıldığı yerler: PoaController.downloadDismissal() -> GET /poa/:id/dismissal-documents/:recordId/download */
  async getDismissalFile(id: string, recordId: string, tenantId: string, actorUserId: string) {
    await this.findOneRowForActor(id, tenantId, actorUserId);
    const row = (await this.dismissalRecords(id, tenantId, this.prisma)).find((candidate) => candidate.id === recordId);
    const target = row && path.join(this.storage.resolveBucketDir("POA_UPLOADS", tenantId), row.record.storedFile);
    if (!row || !target || !fs.existsSync(this.storage.assertContained("POA_UPLOADS", target, tenantId))) {
      throw new NotFoundException("Dosya bulunamadı");
    }
    return { buffer: fs.readFileSync(target), mimeType: row.record.mimeType, filename: `azil${path.extname(target)}` };
  }

  /** Kapsam (404) yetkiden (403) ÖNCE. Yetki kuralı vekâlet belgesi yüklemenin aynısıdır (ADMIN ya da onay yetkili avukat). */
  private async assertDismissalAccess(id: string, tenantId: string, actor: ClientWorkspaceCommandActor, db: PoaDb) {
    const poa = await this.findOne(id, tenantId, db);
    await assertOwnedObjectClientScope(POA_NOT_FOUND, db, tenantId, actor?.userId, poa.clientId);
    if (!actor?.userId || !(await this.canManageCaseLinks(actor, tenantId))) {
      throw new ForbiddenException({ reasonCode: CLIENT_MUTATION_REASON.WORKSPACE_COMMAND_DENIED,
        message: "Azil belgesini incelemeye alma yetkiniz yok (yönetici, ortak ya da yetkilendirilmiş avukat gerekir)." });
    }
    return poa;
  }

  private async dismissalRecords(id: string, tenantId: string, db: PoaDb) {
    const rows = await db.auditLog.findMany({
      where: { tenantId, entityType: "POA", entityId: id, action: POA_DISMISSAL_ACTION },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, createdAt: true, metadata: true },
    });
    return rows.map((row) => ({ id: row.id, createdAt: row.createdAt, record: row.metadata as unknown as PoaDismissalRecord }));
  }

  /**
   * Vekalete avukat ekle — D-4: yetki + audit SERVIS GIRISINDE (`POA_LAWYERS_ADD`).
   *
   * @remarks Çağrıldığı yerler:
   * - PoaController.addLawyers() -> POST /poa/:id/lawyers
   */
  async addLawyers(poaId: string, lawyerIds: string[], tenantId: string, actor: ClientWorkspaceCommandActor) {
    const poa = await this.findOne(poaId, tenantId); // tenant-scoped okuma; audit icin clientId
    await assertOwnedObjectClientScope(POA_NOT_FOUND, this.prisma, tenantId, actor?.userId, poa.clientId);
    return runAuthorizedClientWorkspaceCommand(
      this.workspaceCommandDeps(),
      actor,
      { tenantId, clientId: poa.clientId, commandType: CLIENT_WORKSPACE_COMMAND.POA_LAWYERS_ADD },
      () => this.linkLawyers(poaId, lawyerIds, tenantId),
      (r) => ({ poaId, status: 'lawyers_added', count: r.count }),
    );
  }

  /**
   * Avukat baglama govdesi — yetki KARARI YOKTUR (D-4: karar+audit cagiran giriste: create/update/addLawyers).
   *
   * @remarks Çağrıldığı yerler: PoaService.createUnchecked / updateUnchecked / addLawyers.
   * CBND-2 (H6): poaId tenant doğrulaması removeLawyer ile AYNI desende (findOne → Yetki
   * kontrolü). Önceden yalnız lawyerIds tenant-doğrulanıyordu; poaId doğrulanmadan poaLawyer.createMany
   * çalıştırılıyordu → cross-tenant poaId (tahmin/sızma ile ele geçirilmiş cuid) ile yabancı tenant'ın
   * vekaletine yazılabiliyordu (ilk eklenen isPrimary:true → hedef POA'nın mevcut primary'siyle çift-
   * primary bozulması + findOne include ile yabancı avukat adı/baro no görünürlüğü). İç çağıranlar
   * (create() satır ~220, update() satır ~252) zaten aynı tenant'a ait id kullanıyor — bu guard onlar
   * için no-op (fazladan bir tenant-scoped sorgu, davranış değişmez).
   */
  private async linkLawyers(poaId: string, lawyerIds: string[], tenantId: string, db: PoaDb = this.prisma) {
    await this.findOne(poaId, tenantId, db); // Yetki kontrolü (removeLawyer ile aynı desen)

    // Avukatların varlığını kontrol et
    const lawyers = await db.lawyer.findMany({
      where: { id: { in: lawyerIds }, tenantId },
    });

    if (lawyers.length !== lawyerIds.length) {
      throw new BadRequestException("Bazı avukatlar bulunamadı");
    }

    // İlk avukat primary olsun
    // UYAP-POA-TENANT-SAFETY-I01: tenantId zorunlu; composite FK POA ve Lawyer'ı aynı tenant'a kilitler.
    const data = lawyerIds.map((lawyerId, index) => ({
      tenantId,
      poaId,
      lawyerId,
      isPrimary: index === 0,
    }));

    await db.poaLawyer.createMany({ data });

    return { success: true, count: lawyerIds.length };
  }

  /**
   * PR-2 suppress yolu için avukat reconcile (Fix E). Suppress edilen MEVCUT POA'ya,
   * taramadan gelen lawyerIds'ten EKSİK olanları idempotent + tenant-güvenli ekler.
   *
   * Çağrıldığı yerler:
   * - PoaService.create() → PR-2 duplicate-suppress dalı (TEK çağıran).
   *
   * Neden: Fix B sonrası tarama akışı lawyerIds gönderiyor; eski suppress yolu bunları
   * DÜŞÜRÜYORDU → reactivate edilen müvekkilde aktif POA avukatsız kalıyordu. addLawyers
   * DEĞİŞTİRİLMEDEN ayrı, idempotent yol.
   *
   * Idempotency: mevcut PoaLawyer ile filtre + createMany skipDuplicates (@@unique[poaId,lawyerId]).
   * Multitenant: yalnız tenant'a ait avukatlar eklenir (cross-tenant/invalid FİLTRELENİR, throw YOK
   * → suppress başarı yolu patlamaz). lawyerIds boş/undefined → NO-OP.
   */
  private async reconcileSuppressedLawyers(
    poaId: string,
    lawyerIds: string[] | undefined,
    tenantId: string,
    db: PoaDb = this.prisma,
  ): Promise<void> {
    if (!lawyerIds || lawyerIds.length === 0) return; // boş → no-op

    // Mevcut bağlar (filtre + primary kararı için tek sorgu)
    const existingLinks = await db.poaLawyer.findMany({
      where: { poaId },
      select: { lawyerId: true, isPrimary: true },
    });
    const linked = new Set(existingLinks.map((l) => l.lawyerId));

    // Eksik + benzersiz adaylar
    const candidateIds = [...new Set(lawyerIds)].filter((id) => !linked.has(id));
    if (candidateIds.length === 0) return; // hepsi zaten bağlı → no-op

    // Multitenant guard: yalnız bu tenant'a ait avukatlar (cross-tenant/invalid FİLTRELENİR)
    const validLawyers = await db.lawyer.findMany({
      where: { id: { in: candidateIds }, tenantId },
      select: { id: true },
    });
    if (validLawyers.length === 0) return;

    // POA'da primary yoksa ilk eklenen primary olsun; varsa yeni primary OLMASIN
    const hasPrimaryAlready = existingLinks.some((l) => l.isPrimary);
    // UYAP-POA-TENANT-SAFETY-I01: tenantId zorunlu (validLawyers zaten tenant-scoped sorgudan gelir).
    const data = validLawyers.map((l, index) => ({
      tenantId,
      poaId,
      lawyerId: l.id,
      isPrimary: !hasPrimaryAlready && index === 0,
    }));

    await db.poaLawyer.createMany({ data, skipDuplicates: true });
    this.logger.log(
      `[Fix E] suppress reconcile → POA ${poaId}: ${data.length} avukat bağı eklendi (idempotent)`,
    );
  }

  /**
   * Vekaletten avukat cikar — D-4: yetki + audit SERVIS GIRISINDE (`POA_LAWYER_REMOVE`).
   *
   * @remarks Çağrıldığı yerler:
   * - PoaController.removeLawyer() -> DELETE /poa/:id/lawyers/:lawyerId
   */
  async removeLawyer(poaId: string, lawyerId: string, tenantId: string, actor: ClientWorkspaceCommandActor) {
    const poa = await this.findOne(poaId, tenantId); // Yetki kontrolü (tenant) + audit icin clientId
    await assertOwnedObjectClientScope(POA_NOT_FOUND, this.prisma, tenantId, actor?.userId, poa.clientId);
    return runAuthorizedClientWorkspaceCommand(
      this.workspaceCommandDeps(),
      actor,
      { tenantId, clientId: poa.clientId, commandType: CLIENT_WORKSPACE_COMMAND.POA_LAWYER_REMOVE },
      async () => {
        const { count } = await this.prisma.poaLawyer.deleteMany({ where: { poaId, lawyerId } });
        return { success: true as const, removed: count };
      },
      (r) => ({ poaId, status: 'lawyer_removed', removed: r.removed }),
    );
  }

  /**
   * Müvekkil + Avukat için geçerli vekalet kontrolü
   */
  async checkValidPoa(clientId: string, lawyerId: string, tenantId: string): Promise<PoaValidationResult> {
    const now = new Date();

    const validPoa = await this.prisma.clientPowerOfAttorney.findFirst({
      where: {
        clientId,
        client: { tenantId },
        status: PoaStatus.ACTIVE,
        isActive: true,
        lawyers: {
          some: { lawyerId },
        },
        OR: [
          { isLimited: false },
          {
            isLimited: true,
            validUntil: { gte: now },
          },
        ],
      },
      include: {
        lawyers: {
          include: {
            lawyer: {
              select: { id: true, name: true, surname: true },
            },
          },
        },
      },
    });

    if (!validPoa) {
      return {
        ...POA_SCOPE_NOT_EVALUATED,
        isValid: false,
        message: "Geçerli vekalet bulunamadı",
      };
    }

    // Kalan gün hesapla
    let daysRemaining: number | undefined;
    if (validPoa.isLimited && validPoa.validUntil) {
      const diffTime = validPoa.validUntil.getTime() - now.getTime();
      daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    }

    return {
      ...POA_SCOPE_NOT_EVALUATED,
      isValid: true,
      poa: validPoa,
      daysRemaining,
      message: daysRemaining !== undefined && daysRemaining <= 30
        ? `Vekalet ${daysRemaining} gün içinde sona erecek`
        : 'Etkin vekalet kaydı bulundu.',
    };
  }

  /**
   * Müvekkil + Birden fazla avukat için geçerli vekalet kontrolü
   * Seçili avukatlardan herhangi birine verilmiş vekalet varsa geçerli sayılır
   */
  async checkValidPoaForLawyers(clientId: string, lawyerIds: string[], tenantId: string): Promise<PoaValidationResult> {
    const now = new Date();

    // Seçili avukatlardan herhangi birine verilmiş geçerli vekalet var mı?
    const validPoa = await this.prisma.clientPowerOfAttorney.findFirst({
      where: {
        clientId,
        client: { tenantId },
        status: PoaStatus.ACTIVE,
        isActive: true,
        lawyers: {
          some: { lawyerId: { in: lawyerIds } },
        },
        OR: [
          { isLimited: false },
          {
            isLimited: true,
            validUntil: { gte: now },
          },
        ],
      },
      include: {
        lawyers: {
          include: {
            lawyer: {
              select: { id: true, name: true, surname: true },
            },
          },
        },
      },
    });

    if (!validPoa) {
      return {
        ...POA_SCOPE_NOT_EVALUATED,
        isValid: false,
        message: "Seçili avukatlardan hiçbirine verilmiş geçerli vekalet bulunamadı",
      };
    }

    // Kalan gün hesapla
    let daysRemaining: number | undefined;
    if (validPoa.isLimited && validPoa.validUntil) {
      const diffTime = validPoa.validUntil.getTime() - now.getTime();
      daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    }

    // Vekalette hangi avukatlar var
    const poaLawyerIds = validPoa.lawyers.map(l => l.lawyerId);
    const matchedLawyers = validPoa.lawyers
      .filter(l => lawyerIds.includes(l.lawyerId))
      .map(l => `${l.lawyer.name} ${l.lawyer.surname}`);

    return {
      ...POA_SCOPE_NOT_EVALUATED,
      isValid: true,
      poa: validPoa,
      daysRemaining,
      message: daysRemaining !== undefined && daysRemaining <= 30
        ? `Vekalet ${daysRemaining} gün içinde sona erecek (${matchedLawyers.join(", ")})`
        : `Etkin vekalet kaydı bulundu (${matchedLawyers.join(", ")}).`,
    };
  }

  /**
   * Süresi dolmak üzere olan vekaletleri getir
   */
  async getExpiringPoas(tenantId: string, days: number = 30, objectScope?: Prisma.ClientWhereInput) {
    const now = new Date();
    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + days);

    return this.prisma.clientPowerOfAttorney.findMany({
      where: {
        client: { tenantId, ...(objectScope ? { AND: [objectScope] } : {}) },
        isLimited: true,
        status: PoaStatus.ACTIVE,
        validUntil: {
          gte: now,
          lte: futureDate,
        },
      },
      include: {
        client: { select: { id: true, displayName: true } },
        lawyers: {
          include: {
            lawyer: {
              select: { id: true, name: true, surname: true },
            },
          },
        },
      },
      orderBy: { validUntil: "asc" },
    });
  }

  /**
   * Süresi dolan vekaletleri EXPIRED olarak işaretle (Cron job için)
   */
  async updateExpiredPoas() {
    const now = new Date();

    const result = await this.prisma.clientPowerOfAttorney.updateMany({
      where: {
        isLimited: true,
        status: PoaStatus.ACTIVE,
        validUntil: { lt: now },
      },
      data: {
        status: PoaStatus.EXPIRED,
      },
    });

    if (result.count > 0) {
      this.logger.log(`${result.count} vekalet süresi dolmuş olarak işaretlendi`);
    }

    return result;
  }

  /**
   * Vekalete dosya yükle — OWN-13 I02-R6 (owner §13/11 eşiği) SERVİS-GİRİŞ kapısı.
   *
   * Legacy rota (`POST /poa/:id/upload`) yalnız JwtAuthGuard taşıyordu: VIEWER ve
   * elevated olmayan USER vekalet dosyasını yükleyip mevcut dosyayı DEĞİŞTİREBİLİYORDU,
   * AuditLog YOKTU. Yetki artık burada, GERÇEK yan etkiden (dosya yazımı + DB update) ÖNCE:
   *  - `actor` ZORUNLU: actor geçirmeyen üretim çağrısı DERLENMEZ (OWN-13 R1 deseni),
   *  - eşik C2-B02 ile AYNI frozen primitive (`runAuthorizedClientWorkspaceCommand`,
   *    komut tipi `POA_FILE_UPLOAD`): ADMIN VEYA canonical elevated
   *    (`officeApproval.isApproverEligible`); VIEWER/tanımsız rol fail-closed; cross-tenant
   *    aktör TENANT_MISMATCH; `isApproverEligible` yalnız gerektiğinde sorgulanır,
   *  - başarılı yükleme `CLIENT_WORKSPACE_COMMAND` AuditLog üretir (poaId + status; dosya
   *    adı/yolu ve ham PII metadata'ya YAZILMAZ); yetkisiz aktörde hiçbir yazma ve audit
   *    OLUŞMAZ; persist hata verirse audit ÜRETİLMEZ.
   * Workspace rotası (`POST /clients/:clientId/poas/:poaId/file`) AYNI primitive'i
   * ClientController.uploadPoaFile içinde çalıştırır (C2-B02, sertifikalı); bu yüzden
   * `uploadFileForClientWorkspace` bu kapıdan DEĞİL doğrudan `persistPoaFile`'dan geçer —
   * istek başına tam olarak BİR yetki kararı ve BİR audit kaydı. D-5: yanıt `filePath` TAŞIMAZ
   * (`LegacyPoaUploadResult`).
   *
   * @remarks Çağrıldığı yerler:
   * - PoaController.uploadFile() -> POST /poa/:id/upload
   */
  async uploadFile(
    poaId: string,
    file: Express.Multer.File,
    tenantId: string,
    actor: ClientWorkspaceCommandActor,
  ) {
    // Tenant-scoped okuma (yan etki YOK): audit entityId için clientId gerekir; cross-tenant
    // veya yok → NotFound (mevcut davranış). Yetki kararı hemen ardından, yazımdan ÖNCE gelir.
    const poa = await this.findOne(poaId, tenantId);

    await assertOwnedObjectClientScope(POA_NOT_FOUND, this.prisma, tenantId, actor?.userId, poa.clientId);
    return runAuthorizedClientWorkspaceCommand(
      {
        isApproverEligible: (userId, actorTenantId) =>
          this.officeApproval.isApproverEligible(userId, actorTenantId),
        auditLog: (input) => this.audit.log(input),
      },
      actor,
      { tenantId, clientId: poa.clientId, commandType: CLIENT_WORKSPACE_COMMAND.POA_FILE_UPLOAD },
      async () => {
        // D-5 (owner GO 2026-09-06): legacy yanit sunucu dosya yolunu TASIMAZ. Tek HTTP tuketici
        // (web settings/clients) govdeyi kullanmaz, listeyi yeniden yukler; tip sozlesmesi
        // LegacyPoaUploadResult ile acik.
        const uploaded = await this.persistPoaFile(poaId, file, tenantId);
        const result: LegacyPoaUploadResult = {
          success: true,
          hasFile: true,
          fileSize: uploaded.fileSize ?? null,
          mimeType: uploaded.mimeType ?? null,
        };
        return result;
      },
      () => ({ poaId, status: "uploaded" }),
    );
  }

  /**
   * Vekalet dosyasını fiziksel olarak yazar ve DB'yi günceller — yetki KARARI YOKTUR.
   * PRIVATE: yalnız yetkisi ZATEN verilmiş iki giriş noktasından çağrılır.
   *
   * @remarks Çağrıldığı yerler:
   * - PoaService.uploadFile() (legacy rota; yetki + audit AYNI metotta, bu çağrıdan ÖNCE)
   * - PoaService.uploadFileForClientWorkspace() (workspace rotası; yetki + audit
   *   ClientController.uploadPoaFile'daki C2-B02 primitive'inde)
   */
  private async persistPoaFile(poaId: string, file: Express.Multer.File, tenantId: string) {
    const poa = await this.findOne(poaId, tenantId);

    // Dosya adı oluştur (release DISI data root; bkz. C37 storage sozlesmesi)
    const ext = path.extname(file.originalname);
    const filename = `${poaId}_${Date.now()}${ext}`;
    const filePath = this.storage.filePath("POA_UPLOADS", filename, tenantId);

    // Eski dosyayı sil — yalnizca kova ICINDE ise (containment fail-closed)
    if (poa.filePath) {
      try {
        const previous = this.storage.assertContained("POA_UPLOADS", poa.filePath, tenantId);
        if (fs.existsSync(previous)) {
          fs.unlinkSync(previous);
        }
      } catch (e) {
        this.logger.warn(`Eski dosya silinemedi: ${poa.filePath}`);
      }
    }

    // Yeni dosyayı kaydet
    fs.writeFileSync(filePath, file.buffer);

    // Veritabanını güncelle
    const updated = await this.prisma.clientPowerOfAttorney.update({
      where: { id: poaId },
      data: {
        filePath,
        fileSize: file.size,
        mimeType: file.mimetype,
      },
    });

    this.logger.log(`Vekalet dosyası yüklendi: ${poaId} (${file.originalname})`);

    return {
      success: true,
      filePath: updated.filePath,
      fileSize: updated.fileSize,
      mimeType: updated.mimeType,
    };
  }

  /**
   * Client Workspace POA upload V1 safe wrapper.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - ClientController.uploadPoaFile() -> POST /clients/:clientId/poas/:poaId/file
   * </remarks>
   */
  async uploadFileForClientWorkspace(
    clientId: string,
    poaId: string,
    file: Express.Multer.File,
    tenantId: string,
    actorUserId?: string,
  ): Promise<ClientWorkspacePoaUploadResult> {
    await assertClientObjectScope(this.prisma, tenantId, actorUserId, clientId);
    const poa = await this.prisma.clientPowerOfAttorney.findFirst({
      where: {
        id: poaId,
        clientId,
        client: { id: clientId, tenantId, isActive: true },
      },
      select: { id: true, clientId: true },
    });
    if (!poa) {
      throw new NotFoundException("Vekalet bulunamadi");
    }

    // OWN-13 I02-R6: yetki + audit çağıran ClientController.uploadPoaFile'daki C2-B02
    // primitive'inde — burada İKİNCİ kapı/audit YOK; doğrudan persist adımı.
    const uploaded = await this.persistPoaFile(poaId, file, tenantId);

    return {
      clientId: poa.clientId,
      poaId: poa.id,
      hasFile: true,
      fileSize: uploaded.fileSize ?? null,
      mimeType: uploaded.mimeType ?? null,
    };
  }

  /**
   * Vekalet dosyasını getir
   */
  async getFile(poaId: string, tenantId: string, actorUserId?: string) {
    const poa = await this.findOneRowForActor(poaId, tenantId, actorUserId);

    if (!poa.filePath) {
      throw new NotFoundException("Dosya bulunamadı");
    }

    let target: string;
    try {
      target = this.storage.assertContained("POA_UPLOADS", poa.filePath, tenantId);
    } catch {
      throw new NotFoundException("Dosya bulunamadı");
    }
    if (!fs.existsSync(target)) {
      throw new NotFoundException("Dosya bulunamadı");
    }

    const buffer = fs.readFileSync(target);
    const ext = path.extname(target);
    const filename = `vekalet_${poa.journalNo || poa.poaNumber || poaId}${ext}`;

    return {
      buffer,
      mimeType: poa.mimeType || "application/octet-stream",
      filename,
    };
  }

  /**
   * Vekalet dosyasini sil — D-4: yetki + audit SERVIS GIRISINDE (`POA_FILE_DELETE`).
   *
   * @remarks Çağrıldığı yerler:
   * - PoaController.deleteFile() -> DELETE /poa/:id/file
   */
  async deleteFile(poaId: string, tenantId: string, actor: ClientWorkspaceCommandActor) {
    const poa = await this.findOne(poaId, tenantId);
    await assertOwnedObjectClientScope(POA_NOT_FOUND, this.prisma, tenantId, actor?.userId, poa.clientId);
    return runAuthorizedClientWorkspaceCommand(
      this.workspaceCommandDeps(),
      actor,
      { tenantId, clientId: poa.clientId, commandType: CLIENT_WORKSPACE_COMMAND.POA_FILE_DELETE },
      () => this.deleteFileUnchecked(poa, poaId, tenantId),
      () => ({ poaId, status: 'file_deleted' }),
    );
  }

  /** Dosya silme govdesi — yetki KARARI YOKTUR; yalniz `deleteFile()` cagirir. */
  private async deleteFileUnchecked(poa: { filePath: string | null }, poaId: string, tenantId: string) {

    // Veritabaninda saklanan yol GUVENILMEZDIR: silmeden once kova icinde
    // oldugu operasyon aninda dogrulanir (TOCTOU + reparse dahil).
    if (poa.filePath) {
      const target = this.storage.assertContained("POA_UPLOADS", poa.filePath, tenantId);
      if (fs.existsSync(target)) {
        fs.unlinkSync(target);
      }
    }

    await this.prisma.clientPowerOfAttorney.update({
      where: { id: poaId },
      data: {
        filePath: null,
        fileSize: null,
        mimeType: null,
      },
    });

    this.logger.log(`Vekalet dosyası silindi: ${poaId}`);

    return { success: true };
  }
}
