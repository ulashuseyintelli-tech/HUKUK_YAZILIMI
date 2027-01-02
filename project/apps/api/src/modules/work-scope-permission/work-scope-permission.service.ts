import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PermissionGrantEffect, PermissionGrantScope, Prisma } from '@prisma/client';
import { isISO8601 } from 'class-validator';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
// F02-B görünürlük: liste servisleriyle AYNI bayrak okuyucuları (saf fonksiyonlar; Nest modülü bağımlılığı değil)
import { EXPENSE_VIEW_ALL_KEY, isExpenseViewScopeEnabled } from '../expense-request/expense-view-scope';
import { TASK_VIEW_ALL_KEY, isTaskViewScopeEnabled } from '../task/task-view-scope';
import { CASE_VIEW_ALL_KEY, isCaseViewScopeEnabled } from '../case/case-view-scope';
import { isApprovalIdentityProofRequired } from '../../common/approval-identity';
import * as f03 from '../../common/f03-boundary';
import { maskIdentity } from '../../common/pii-mask.util';
import { effectiveClientIdentityNo } from '../client/client-effective-identity';
import { readOnlyRefusal } from '../../common/f03-read.guard';
import { CLIENT_FINANCE_KEY_PREFIX, clientIdOfFinanceKey } from './client-finance-scope';
import { readFinanceGrantReport, type FinanceGrantReport } from './finance-grant-report';
import {
  financeManagerId,
  SECOND_FINANCE_APPROVER_KEY, areProvenDistinctPeople, assertFinanceManager, lockFinanceAuthorityInTx, readFinanceAuthority,
} from './second-finance-approver';
import {
  readFinanceAuthorityHistory, recordSecondApproverChangeInTx, reopenSupersededFinanceApprovalsInTx, type FinanceAuthorityHistory,
} from './finance-authority-change';
import {
  CASE_TASK_CREATE_KEY,
  WORK_SCOPE_EFFECTS,
  WORK_SCOPE_KEYS,
  WORK_SCOPE_PERSON_TYPES,
  isWorkScopeKey,
  type ManagedPermissionKey,
  type WorkScopeEffect,
  type WorkScopeKey,
  type WorkScopePersonType,
  type WorkScopeResolution,
  type WorkScopeViewAllKey,
} from './work-scope-permission.constants';

export interface WorkScopePersonRef {
  personType: WorkScopePersonType;
  personId: string;
}

/** İzin ekranında müvekkili tanıtan bütün alanlar; başka müvekkil bilgisi eklenmez. */
export interface PermissionClient {
  clientId: string;
  clientName: string;
  /** Aynı adlı müvekkiller karışmasın diye maskeli kimlik / vergi no. */
  identityMasked: string | null;
}

/** İzin ekranının müvekkil listesi; `hasMore`: devamı var (toplam sayı dönmez). */
export interface PermissionClientPage {
  items: PermissionClient[];
  page: number;
  hasMore: boolean;
}

export interface WorkScopePermissionState {
  personType: WorkScopePersonType;
  personId: string;
  /** Kişi kartına bağlı giriş hesabı var mı (yoksa grant verilemez: önce davet). */
  linked: boolean;
  permissions: Array<{ key: WorkScopeKey; effect: WorkScopeResolution; validUntil: string | null }>;
  /** Owner kararı 27.12.2026, soru 17: mali bilgisi bu kişiye açılmış ya da açıkça kapatılmış müvekkiller. Listede olmayan kapalıdır. */
  clientFinance: Array<PermissionClient & { effect: WorkScopeEffect; validUntil: string | null }>;
  /**
   * Soru 51 (B); hesabı olmayan kartta null. `canManage` = bakan kişi mali yetki sahibi mi; `assigned` = büroda etkin ikinci mali
   * yetkili var mı; `isPerson` = bu kart mı; `recorded` = bu karta yazılmış izin var mı (yazılı olsa da koşul bozulduysa etkin sayılmaz).
   */
  financeAuthority: { canManage: boolean; managerAssigned: boolean; secondApprover: { assigned: boolean; isPerson: boolean; recorded: boolean } } | null;
}

type Db = Prisma.TransactionClient | PrismaService;

/**
 * Saf okuma: aktörün verilen anahtar için etkin izni. DENY > ALLOW > NONE; yalnız GLOBAL kapsam ve geçerlilik penceresi
 * içindeki satırlar. Rol, rütbe, ReportingLine HESABA GİRMEZ (yalnız açık grant).
 *
 * @remarks Çağrıldığı yerler: WorkScopePermissionService.resolve() (liste kapsamları), assertPermanentDeleteAllowedFor (kalıcı silme).
 */
export async function resolveWorkScope(db: Db, tenantId: string, subjectUserId: string, key: WorkScopeKey, now = new Date()): Promise<WorkScopeResolution> {
  if (!tenantId || !subjectUserId) return 'NONE';
  const rows = await db.permissionGrant.findMany({
    where: {
      tenantId, subjectUserId, permissionKey: key, scope: PermissionGrantScope.GLOBAL,
      validFrom: { lte: now }, OR: [{ validUntil: null }, { validUntil: { gt: now } }],
    },
    select: { effect: true, validUntil: true },
  });
  if (rows.some((r) => r.effect === PermissionGrantEffect.DENY)) return 'DENY';
  if (rows.some((r) => r.effect === PermissionGrantEffect.ALLOW)) return 'ALLOW';
  return 'NONE';
}

const PERMISSION_CLIENT_SELECT = {
  id: true, displayName: true, companyName: true, firstName: true, lastName: true, name: true, type: true, tckn: true, vkn: true, identityNo: true,
} satisfies Prisma.ClientSelect;

const PERMISSION_CLIENT_NAME_FIELDS = ['displayName', 'companyName', 'firstName', 'lastName', 'name'] as const;
const PERMISSION_CLIENT_PAGE_SIZE = 50;

function permissionClient(client: Prisma.ClientGetPayload<{ select: typeof PERMISSION_CLIENT_SELECT }>): PermissionClient {
  const identityNo = effectiveClientIdentityNo(client);
  return {
    clientId: client.id,
    clientName: client.displayName || client.companyName || [client.firstName, client.lastName].filter(Boolean).join(' ') || client.name || 'Adsız müvekkil',
    identityMasked: identityNo ? maskIdentity(identityNo) : null,
  };
}

/** F02-B görünürlük (owner ek talimatı 30.10.2026): bir alanda aktöre ŞU AN uygulanan liste kapsamı. */
export type WorkScopeViewMode = 'OFF' | 'TENANT' | 'BOUND';
export interface WorkScopeAreaView { flagEnabled: boolean; resolution: WorkScopeResolution; mode: WorkScopeViewMode }
/** F02 yayın ölçümü (owner 31.10.2026 madde 3): süreç içi ETKİN bayrak değeri — K-A1 kimlik bayrağı da aynı salt okuma uçtan (yalnız boolean). */
export interface WorkScopeViewState {
  expenses: WorkScopeAreaView;
  tasks: WorkScopeAreaView;
  /** F02 P3-D1 (owner 07.11.2026): dosya liste + detay kapsamı (GET /cases, GET /cases/:id). */
  cases: WorkScopeAreaView;
  approvalIdentity: { flagEnabled: boolean };
  /** Owner kararı 27.12.2026, soru 5: aktörün KENDİ dosyaya bağlı görev açma izni. Ekran düğmeyi buna göre açar; karar uçtadır. */
  caseTaskCreate: { resolution: WorkScopeResolution; allowed: boolean };
}

/**
 * F02-B-1 — görev / masraf "büro geneli görünüm" izinleri (PermissionGrant GLOBAL). Bildirim geçmişi izni servisiyle AYNI
 * desen: yetki (GÜNCEL DB rolü ADMIN) ve yazma AYNI transaction'da, sıralı kullanıcı kilitleri, audit izi, anahtar/etki/kapsam
 * gövdeden seçilemez (yalnız izin verilen anahtarlar).
 *
 * @remarks Çağrıldığı yerler:
 *  - WorkScopePermissionController (GET describe / POST grant / POST revoke) — ürün ekranı (büro ayarları kişi kartı).
 *  - resolve(): ileride görev (GET /tasks) ve masraf (GET /expense-requests) liste kapsamı dilimleri (F02-B-1 dilim 2/3).
 *    Bu servis TEK BAŞINA hiçbir listeyi genişletmez; kapsam etkinleştirmesi ayrı dilim + ayrı yayın yetkisidir.
 */
@Injectable()
export class WorkScopePermissionService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  /** Bkz. `resolveWorkScope`. */
  async resolve(db: Db, tenantId: string, subjectUserId: string, key: WorkScopeKey, now = new Date()): Promise<WorkScopeResolution> {
    return resolveWorkScope(db, tenantId, subjectUserId, key, now);
  }

  /**
   * F02-B görünürlük (owner ek talimatı 30.10.2026, madde 4): aktörün masraf ve görev listelerinde ŞU AN uygulanan kapsam —
   * liste servislerinin kullandığı AYNI bayrak okuyucuları (`isExpenseViewScopeEnabled` / `isTaskViewScopeEnabled`) ve AYNI
   * `resolve()` ile türetilir; ayrı kaynak yoktur (ekran ↔ liste tutarlılığı yapısal). mode: OFF = kapsam sınırı etkin değil
   * (bayrak kapalı → liste büro geneli) · TENANT = bayrak açık + view_all ALLOW (büro geneli) · BOUND = bayrak açık, ALLOW yok
   * ya da DENY (dosya bağı ∪ oluşturan ∪ atanan/onaylayan). `resolution` bayrak kapalıyken de döner (grant hazırlığı
   * doğrulanabilsin; G3). Saf okuma; grant yazmaz, listeyi değiştirmez; müvekkil kapsamı (K16) ile ilgisi yoktur.
   */
  async viewScopeFor(tenantId: string, actorUserId: string, env: NodeJS.ProcessEnv = process.env): Promise<WorkScopeViewState> {
    const area = async (flagEnabled: boolean, key: WorkScopeViewAllKey): Promise<WorkScopeAreaView> => {
      const resolution = await this.resolve(this.prisma, tenantId, actorUserId, key);
      const mode: WorkScopeViewMode = !flagEnabled ? 'OFF' : resolution === 'ALLOW' ? 'TENANT' : 'BOUND';
      return { flagEnabled, resolution, mode };
    };
    const [expenses, tasks, cases, taskCreate] = await Promise.all([
      area(isExpenseViewScopeEnabled(env), EXPENSE_VIEW_ALL_KEY),
      area(isTaskViewScopeEnabled(env), TASK_VIEW_ALL_KEY),
      // F02 P3-D1: dosya servisiyle AYNI bayrak okuyucusu + AYNI anahtar (BOUND = Dosya Sorumlusu ∪ oluşturan ∪ dosya bağı).
      area(isCaseViewScopeEnabled(env), CASE_VIEW_ALL_KEY),
      this.resolve(this.prisma, tenantId, actorUserId, CASE_TASK_CREATE_KEY),
    ]);
    // Kimlik bayrağı: onay motorunun kullandığı AYNI okuyucu (common/approval-identity) → ekran/ölçüm ↔ yürütme yolu tutarlı; env değeri dökülmez.
    return {
      expenses, tasks, cases, approvalIdentity: { flagEnabled: isApprovalIdentityProofRequired(env) },
      caseTaskCreate: { resolution: taskCreate, allowed: taskCreate === 'ALLOW' },
    };
  }

  /**
   * Owner kararı 27.12.2026, soru 17 (B): izin her kişi ve müvekkil için ayrı verilir; yönetici, dosyasında görevi olmayan müvekkili de
   * seçebilmelidir. GET /clients kapsamı (clientObjectScope) genişletilmez; burada yalnız kayıt kimliği, ad ve maskeli numara döner.
   * Numara ile arama yoktur: parça parça sorularak maskeli numara çözülebilirdi. Pasif müvekkil de gelir; mali kaydı durur.
   */
  async listClients(tenantId: string, actorUserId: string, query: { search?: unknown; page?: unknown }): Promise<PermissionClientPage> {
    await this.assertAdmin(this.prisma, tenantId, actorUserId);
    const { search = '', page: rawPage = '1' } = query;
    if (typeof search !== 'string' || search.length > 100) throw new BadRequestException('Arama metni en çok 100 karakter olabilir');
    if (typeof rawPage !== 'string' || !/^[1-9]\d{0,5}$/.test(rawPage)) throw new BadRequestException('Sayfa numarası geçersiz');
    const page = Number(rawPage);
    const rows = await this.prisma.client.findMany({
      where: {
        tenantId,
        AND: search.split(/\s+/).filter(Boolean).map((word) => ({
          OR: PERMISSION_CLIENT_NAME_FIELDS.map((field) => ({ [field]: { contains: word, mode: Prisma.QueryMode.insensitive } })),
        })),
      },
      select: PERMISSION_CLIENT_SELECT,
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
      skip: (page - 1) * PERMISSION_CLIENT_PAGE_SIZE,
      take: PERMISSION_CLIENT_PAGE_SIZE + 1,
    });
    return { items: rows.slice(0, PERMISSION_CLIENT_PAGE_SIZE).map(permissionClient), page, hasMore: rows.length > PERMISSION_CLIENT_PAGE_SIZE };
  }

  /** Caller: controller GET — ADMIN (güncel DB rolü); kişi kartı → bağlı hesap → anahtar başına etkin durum. */
  async describe(tenantId: string, actorUserId: string, ref: unknown): Promise<WorkScopePermissionState> {
    const person = this.personRef(ref);
    await this.assertAdmin(this.prisma, tenantId, actorUserId);
    const subjectUserId = await this.linkedUserId(this.prisma, tenantId, person);
    if (!subjectUserId) {
      return {
        ...person, linked: false, permissions: WORK_SCOPE_KEYS.map((key) => ({ key, effect: 'NONE' as const, validUntil: null })), clientFinance: [], financeAuthority: null,
      };
    }
    const now = new Date();
    const rows = await this.prisma.permissionGrant.findMany({
      where: {
        tenantId, subjectUserId, scope: PermissionGrantScope.GLOBAL, validFrom: { lte: now },
        AND: [
          { OR: [{ permissionKey: { in: [...WORK_SCOPE_KEYS, SECOND_FINANCE_APPROVER_KEY] } }, { permissionKey: { startsWith: CLIENT_FINANCE_KEY_PREFIX } }] },
          { OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
        ],
      },
      select: { permissionKey: true, effect: true, validUntil: true },
    });
    const stateOf = <K extends string>(key: K) => {
      const mine = rows.filter((r) => r.permissionKey === key);
      const deny = mine.find((r) => r.effect === PermissionGrantEffect.DENY);
      const allow = mine.find((r) => r.effect === PermissionGrantEffect.ALLOW);
      const winner = deny ?? allow ?? null;
      return { key, effect: (winner ? winner.effect : 'NONE') as WorkScopeResolution, validUntil: winner?.validUntil?.toISOString() ?? null };
    };
    const permissions = WORK_SCOPE_KEYS.map(stateOf);
    const financeKeys = new Map(rows.flatMap((r) => { const id = clientIdOfFinanceKey(r.permissionKey); return id ? [[id, r.permissionKey] as const] : []; }));
    const clients = financeKeys.size ? await this.prisma.client.findMany({
      where: { tenantId, id: { in: [...financeKeys.keys()] } }, orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
      select: PERMISSION_CLIENT_SELECT,
    }) : [];
    const clientFinance = clients.map((client) => {
      const { effect, validUntil } = stateOf(financeKeys.get(client.id)!);
      return { ...permissionClient(client), effect: effect as WorkScopeEffect, validUntil };
    });
    const { managerUserId, secondApproverUserId } = await readFinanceAuthority(this.prisma, tenantId);
    return {
      ...person, linked: true, permissions, clientFinance,
      financeAuthority: {
        canManage: managerUserId === actorUserId, managerAssigned: managerUserId !== null,
        secondApprover: {
          assigned: secondApproverUserId !== null, isPerson: secondApproverUserId === subjectUserId, recorded: stateOf(SECOND_FINANCE_APPROVER_KEY).effect === 'ALLOW',
        },
      },
    };
  }

  /** S17 (owner 31.12.2026) — etkin mali izinler ve eski mali işaretler; salt okunur. Caller: controller GET finance-grants (yalnız mali yetki sahibi). */
  async financeGrantReport(tenantId: string, actorUserId: string): Promise<FinanceGrantReport> {
    return readFinanceGrantReport(this.prisma, tenantId, actorUserId);
  }

  /** S39 (owner 31.12.2026) — bakan kişi mali yetki sahibi mi; sahip kurulmuş mu. Kimlik açılmaz. Caller: controller GET finance-manager (ADMIN, güncel DB rolü). */
  async financeManager(tenantId: string, actorUserId: string): Promise<{ canManage: boolean; managerAssigned: boolean }> {
    await this.assertAdmin(this.prisma, tenantId, actorUserId);
    const managerUserId = await financeManagerId(this.prisma, tenantId);
    return { canManage: managerUserId === actorUserId, managerAssigned: managerUserId !== null };
  }

  /** S2 (owner 31.12.2026) — mali yetki geçmişi: kim, ne zaman, kime, hangi gerekçeyle. Caller: controller GET finance-authority-history (ADMIN, güncel DB rolü). */
  async financeAuthorityHistory(tenantId: string, actorUserId: string): Promise<FinanceAuthorityHistory> {
    await this.assertAdmin(this.prisma, tenantId, actorUserId);
    return readFinanceAuthorityHistory(this.prisma, tenantId);
  }

  /**
   * İkinci mali yetkili (S2) ayrıca: gerekçe zorunlu; başka biri görevdeyken yalnız `replaceExisting: true` ile, tek işlemde değiştirilir.
   * Caller: controller POST. Durum ATAMA semantiği: aynı anahtarın etkin bütün grant'leri (ALLOW ve DENY) süresi geçmiş yapılır,
   * sonra istenen etki tek satır olarak yazılır — ekranda tek seçim (varsayılan / büro geneli / açık ret) tek gerçek.
   */
  async grant(tenantId: string, actorUserId: string, body: unknown) {
    const input = this.input(body, ['personType', 'personId', 'key', 'effect', 'validUntil', 'reason', 'replaceExisting']);
    const person = this.personRef(input);
    const key = this.key(input.key);
    const effect = this.effect(input.effect);
    if (key === SECOND_FINANCE_APPROVER_KEY && effect !== 'ALLOW') throw new BadRequestException('İkinci mali yetkili yalnız belirlenir ya da geri alınır');
    const second = key === SECOND_FINANCE_APPROVER_KEY;
    const reason = this.reasonFor(key, input.reason);
    if (input.replaceExisting !== undefined && (!second || typeof input.replaceExisting !== 'boolean')) throw new BadRequestException('İzin girdisi geçersiz');
    // Girdi doğrulaması transaction AÇILMADAN önce (geçersiz girdi hiçbir kilit/sorgu üretmez).
    const validUntil = input.validUntil === undefined || input.validUntil === null ? null : this.date(input.validUntil, 'validUntil');
    if (validUntil && validUntil <= new Date()) throw new BadRequestException('İzin bitişi mevcut zamandan sonra olmalıdır');
    return this.prisma.$transaction(async (tx) => {
      const subjectUserId = await this.lockAndResolve(tx, tenantId, actorUserId, person, true, key);
      const replaced = second ? await this.assertSecondApproverAssignable(tx, tenantId, actorUserId, subjectUserId, input.replaceExisting === true) : [];
      const clientId = clientIdOfFinanceKey(key);
      if (clientId && !(await tx.client.findFirst({ where: { id: clientId, tenantId }, select: { id: true } }))) throw new NotFoundException('Müvekkil bulunamadı');
      const now = new Date();
      const expired = await tx.permissionGrant.updateMany({
        where: { tenantId, subjectUserId: replaced.length ? { in: [subjectUserId, ...replaced] } : subjectUserId, permissionKey: key, scope: PermissionGrantScope.GLOBAL, OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
        data: { validUntil: now },
      });
      const grant = await tx.permissionGrant.create({
        data: {
          tenantId, subjectUserId, permissionKey: key,
          effect: effect === 'DENY' ? PermissionGrantEffect.DENY : PermissionGrantEffect.ALLOW,
          scope: PermissionGrantScope.GLOBAL, validFrom: now, validUntil, grantedByUserId: actorUserId, reason,
        },
      });
      await this.audit.logInTransaction(tx, {
        tenantId, userId: actorUserId, action: 'CREATE', entityType: 'PERMISSION_GRANT', entityId: grant.id,
        newValues: { subjectUserId, personType: person.personType, personId: person.personId, permissionKey: key, effect, scope: 'GLOBAL', validFrom: now.toISOString(), validUntil: validUntil?.toISOString() ?? null, supersededCount: expired.count },
        description: 'Work-scope view-all permission set',
      });
      const reopenedApprovals = second ? await reopenSupersededFinanceApprovalsInTx(tx, this.audit, tenantId, actorUserId) : 0;
      if (second) await recordSecondApproverChangeInTx(tx, { tenantId, actorUserId, reason: reason!, at: now, reopenedApprovals, removed: replaced, assigned: subjectUserId });
      return {
        ...person, subjectUserId, key, effect, validUntil: validUntil?.toISOString() ?? null, supersededCount: expired.count, grantId: grant.id,
        ...(second ? { reopenedApprovals } : {}),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  /** Caller: controller POST /revoke — anahtarın etkin bütün grant'lerini (ALLOW ve DENY) süresi geçmiş yapar → varsayılan kapsam. */
  async revoke(tenantId: string, actorUserId: string, body: unknown) {
    const input = this.input(body, ['personType', 'personId', 'key', 'reason']);
    const person = this.personRef(input);
    const key = this.key(input.key);
    const second = key === SECOND_FINANCE_APPROVER_KEY;
    const reason = this.reasonFor(key, input.reason);
    return this.prisma.$transaction(async (tx) => {
      // Pasif hesabın izni de geri alınabilir (granting=false).
      const subjectUserId = await this.lockAndResolve(tx, tenantId, actorUserId, person, false, key);
      const now = new Date();
      const where: Prisma.PermissionGrantWhereInput = {
        tenantId, subjectUserId, permissionKey: key, scope: PermissionGrantScope.GLOBAL, OR: [{ validUntil: null }, { validUntil: { gt: now } }],
      };
      const before = await tx.permissionGrant.findMany({ where, orderBy: { id: 'asc' }, select: { id: true, effect: true, validUntil: true } });
      const result = await tx.permissionGrant.updateMany({ where, data: { validUntil: now } });
      await this.audit.logInTransaction(tx, {
        tenantId, userId: actorUserId, action: 'UPDATE', entityType: 'PERMISSION_GRANT', entityId: subjectUserId,
        oldValues: { grants: before.map((r) => ({ id: r.id, effect: r.effect, validUntil: r.validUntil?.toISOString() ?? null })) },
        newValues: { subjectUserId, personType: person.personType, personId: person.personId, permissionKey: key, scope: 'GLOBAL', validUntil: now.toISOString(), expiredCount: result.count },
        description: 'Work-scope view-all permission reverted to default scope',
        metadata: { reasonPresent: reason !== null, reasonLength: reason?.length ?? 0, reasonHash: reason === null ? null : createHash('sha256').update(reason).digest('hex') },
      });
      // Kaydı olmayan kişide "geri alma" yazım yapmaz: geçmişe olmayan bir görevden alma girmez.
      const ended = second && before.some((r) => r.effect === PermissionGrantEffect.ALLOW);
      const reopenedApprovals = ended ? await reopenSupersededFinanceApprovalsInTx(tx, this.audit, tenantId, actorUserId) : 0;
      if (ended) await recordSecondApproverChangeInTx(tx, { tenantId, actorUserId, reason: reason!, at: now, reopenedApprovals, removed: [subjectUserId] });
      return { ...person, subjectUserId, key, revoked: result.count, ...(second ? { reopenedApprovals } : {}) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  /**
   * O-5b (owner 05.11.2026, A politikası) — kişinin izin danışma kilidini ÇAĞIRANIN transaction'ında alır (grant / revoke ile
   * AYNI anahtar). Hesap açma bu kilidi ilk iş olarak alır; eşzamanlı izin yazımı ve hesap açma sıralanır.
   *
   * @remarks Çağrıldığı yerler: StaffService.reopenAccount() (POST /staff/:id/account-reopen).
   */
  async lockPersonInTx(tx: Prisma.TransactionClient, tenantId: string, person: WorkScopePersonRef): Promise<void> {
    const lockKey = this.lockKey(tenantId, person);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
  }

  /**
   * O-5b — verilen GLOBAL ALLOW kayıtlarını ÇAĞIRANIN transaction'ında sona erdirir (validUntil = now). Yalnız F02 anahtarları
   * (WORK_SCOPE_KEYS: kişi kartından yönetilen izinler) ve yalnız ALLOW:
   * DENY ve F02 dışı izinler kapsam dışıdır, dokunulmaz.
   * Mevcut `revoke()` kendi transaction'ını açtığı ve anahtarın DENY kaydını da bitirdiği için hesap açmada kullanılamaz
   * (O5B-ANALIZ-R01 ölçümü); bu yöntem onun yerine geçer, `grant()` / `revoke()` davranışı DEĞİŞMEZ.
   * Yetki ve kilit ÇAĞIRANIN sorumluluğundadır (lockPersonInTx + güncel DB rolü ADMIN aynı tx'te). Beklenen kayıtlardan biri
   * bu arada değiştiyse sayı tutmaz → 409 (çağıranın transaction'ı geri alınır). Denetim: anahtar başına `revoke()` ile AYNI
   * biçimde PERMISSION_GRANT / UPDATE satırı (F02 grant uzlaşması bu satırları geri alma olarak sayar).
   *
   * @remarks Çağrıldığı yerler: StaffService.reopenAccount() (POST /staff/:id/account-reopen).
   */
  async expireAllowGrantsInTx(
    tx: Prisma.TransactionClient,
    input: { tenantId: string; actorUserId: string; person: WorkScopePersonRef; subjectUserId: string; grantIds: string[]; now: Date; requestId: string },
  ): Promise<number> {
    const { tenantId, actorUserId, person, subjectUserId, grantIds, now, requestId } = input;
    if (grantIds.length === 0) return 0;
    const where: Prisma.PermissionGrantWhereInput = {
      id: { in: grantIds }, tenantId, subjectUserId, permissionKey: { in: [...WORK_SCOPE_KEYS] },
      scope: PermissionGrantScope.GLOBAL, effect: PermissionGrantEffect.ALLOW, OR: [{ validUntil: null }, { validUntil: { gt: now } }],
    };
    const before = await tx.permissionGrant.findMany({
      where, orderBy: { id: 'asc' }, select: { id: true, permissionKey: true, effect: true, validUntil: true },
    });
    if (before.length !== grantIds.length) {
      throw new ConflictException({ code: 'WORK_SCOPE_GRANT_CHANGED', message: 'Büro geneli izin kaydı bu arada değişti; işlem uygulanmadı.' });
    }
    const result = await tx.permissionGrant.updateMany({ where, data: { validUntil: now } });
    if (result.count !== grantIds.length) {
      throw new ConflictException({ code: 'WORK_SCOPE_GRANT_CHANGED', message: 'Büro geneli izin kaydı bu arada değişti; işlem uygulanmadı.' });
    }
    for (const key of WORK_SCOPE_KEYS) {
      const rows = before.filter((r) => r.permissionKey === key);
      if (rows.length === 0) continue;
      await this.audit.logInTransaction(tx, {
        tenantId, userId: actorUserId, action: 'UPDATE', entityType: 'PERMISSION_GRANT', entityId: subjectUserId,
        oldValues: { grants: rows.map((r) => ({ id: r.id, effect: r.effect, validUntil: r.validUntil?.toISOString() ?? null })) },
        newValues: { subjectUserId, personType: person.personType, personId: person.personId, permissionKey: key, scope: 'GLOBAL', validUntil: now.toISOString(), expiredCount: rows.length },
        description: 'Work-scope view-all ALLOW permission expired on account reopen',
        metadata: { source: 'STAFF_ACCOUNT_REOPEN', effectFilter: 'ALLOW', requestId },
      });
    }
    return result.count;
  }

  /** Callers: grant / revoke / lockPersonInTx — kişi başına TEK danışma kilidi anahtarı. */
  private lockKey(tenantId: string, person: WorkScopePersonRef): string {
    return `work-scope-permission:${tenantId}:${person.personType}:${person.personId}`;
  }

  /**
   * Soru 51 (B): ikinci mali yetkili, mali yetki sahibinden kanıtlı biçimde AYRI bir kişidir ve büroda bir tanedir. Var olan yalnız açık
   * `replaceExisting` isteğiyle aynı işlemde değiştirilir (S2); değiştirilecek hesapları döndürür.
   */
  private async assertSecondApproverAssignable(tx: Prisma.TransactionClient, tenantId: string, managerUserId: string, subjectUserId: string, replaceExisting: boolean): Promise<string[]> {
    if (!(await areProvenDistinctPeople(tx, tenantId, managerUserId, subjectUserId))) {
      throw new ConflictException({
        code: 'SECOND_FINANCE_APPROVER_NOT_INDEPENDENT',
        message: 'İkinci mali yetkili sizden ayrı bir kişi olmalıdır. İki kişinin de kartında tek ve geçerli TCKN bulunmalı ve numaralar farklı olmalıdır.',
      });
    }
    const now = new Date();
    const current = await tx.permissionGrant.findMany({
      where: {
        tenantId, permissionKey: SECOND_FINANCE_APPROVER_KEY, scope: PermissionGrantScope.GLOBAL, effect: PermissionGrantEffect.ALLOW,
        OR: [{ validUntil: null }, { validUntil: { gt: now } }],
      },
      select: { subjectUserId: true },
    });
    const holders = [...new Set(current.map((row) => row.subjectUserId))];
    if (holders.includes(subjectUserId)) {
      throw new ConflictException({ code: 'SECOND_FINANCE_APPROVER_UNCHANGED', message: 'Bu kişi zaten ikinci mali yetkili olarak kayıtlı.' });
    }
    if (holders.length && !replaceExisting) {
      throw new ConflictException({ code: 'SECOND_FINANCE_APPROVER_EXISTS', message: 'Büroda ikinci mali yetkili zaten belirli. Yerine bu kişiyi getirmek için değiştirme işlemini kullanın.' });
    }
    return holders;
  }

  /** Callers: grant/revoke. Danışma kilidi + sıralı kullanıcı kilitleri; ADMIN rolü AYNI tx'te DB'den okunur; kişi kartı → bağlı hesap. */
  private async lockAndResolve(tx: Prisma.TransactionClient, tenantId: string, actorUserId: string, person: WorkScopePersonRef, granting: boolean, key: ManagedPermissionKey): Promise<string> {
    if ([tenantId, actorUserId].some((v) => typeof v !== 'string' || v.length === 0 || v !== v.trim())) throw new ForbiddenException({ code: 'WORK_SCOPE_ADMIN_REQUIRED' });
    // Soru 51 (B): mali hakları değiştiren işlem, bu haklara dayanan onay ve yürütmelerle sıralanır (kilit en başta).
    const financeKey = !isWorkScopeKey(key);
    if (financeKey) await lockFinanceAuthorityInTx(tx, tenantId, 'CHANGE');
    const lockKey = this.lockKey(tenantId, person);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
    await this.assertAdmin(tx, tenantId, actorUserId);
    // Yetki, kişi kartı ve müvekkil aranmadan önce denetlenir: ret bunların varlığını söylemez.
    if (financeKey) await assertFinanceManager(tx, tenantId, actorUserId);
    const subjectUserId = await this.linkedUserId(tx, tenantId, person);
    if (!subjectUserId) throw new ConflictException({ code: 'WORK_SCOPE_PERSON_NOT_LINKED', message: 'Bu kişinin giriş hesabı yok; önce davet edin' });
    const users = [...new Set([actorUserId, subjectUserId])].sort();
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId} AND "id" IN (${Prisma.join(users)}) ORDER BY "id" FOR UPDATE`;
    const subject = await tx.user.findFirst({ where: { id: subjectUserId, tenantId, ...(granting ? { isActive: true } : {}) }, select: { id: true } });
    if (!subject) throw new NotFoundException('İzin kullanıcısı bulunamadı');
    // Kilit beklenirken rolü ya da hesabı değişen aktör yazamaz.
    await this.assertAdmin(tx, tenantId, actorUserId);
    return subjectUserId;
  }

  /** Yetki: yalnız GÜNCEL DB rolü ADMIN, aktif, aynı kiracı (token iddiası DEĞİL). */
  private async assertAdmin(db: Db, tenantId: string, actorUserId: string): Promise<void> {
    const actor = await db.user.findFirst({ where: { id: actorUserId, tenantId, isActive: true, role: 'ADMIN' }, select: { id: true } });
    if (!actor) throw new ForbiddenException({ code: 'WORK_SCOPE_ADMIN_REQUIRED' });
  }

  /** Kişi kartı (aynı kiracı) → bağlı giriş hesabı; kart yoksa 404, hesap yoksa null. */
  private async linkedUserId(db: Db, tenantId: string, person: WorkScopePersonRef): Promise<string | null> {
    const row = person.personType === 'lawyer'
      ? await db.lawyer.findFirst({ where: { id: person.personId, tenantId }, select: { userId: true } })
      : await db.staffMember.findFirst({ where: { id: person.personId, tenantId }, select: { userId: true } });
    if (!row) throw new NotFoundException('Kişi kartı bulunamadı');
    return row.userId ?? null;
  }

  private input(body: unknown, allowed: string[]): Record<string, unknown> {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => !allowed.includes(k))) throw new BadRequestException('İzin girdisi geçersiz');
    return body as Record<string, unknown>;
  }

  private personRef(value: unknown): WorkScopePersonRef {
    const v = (value ?? {}) as Record<string, unknown>;
    const personType = v.personType;
    const personId = v.personId;
    if (typeof personType !== 'string' || !(WORK_SCOPE_PERSON_TYPES as readonly string[]).includes(personType)) throw new BadRequestException('personType lawyer | staff olmalıdır');
    if (typeof personId !== 'string' || personId.length === 0 || personId !== personId.trim()) throw new BadRequestException('personId gerekir');
    return { personType: personType as WorkScopePersonType, personId };
  }

  /** Callers: grant / revoke. Kısıtlı profilde yalnız görev açma (soru 5), müvekkil mali bilgisi (soru 17) ve ikinci mali yetkili (soru 51) yazılır; büro geneli görünüm izinleri orada kapalı kalır. */
  private key(value: unknown): ManagedPermissionKey {
    if (clientIdOfFinanceKey(value) || value === SECOND_FINANCE_APPROVER_KEY) return value as ManagedPermissionKey;
    if (!isWorkScopeKey(value)) throw new BadRequestException(`key şunlardan biri olmalıdır: ${WORK_SCOPE_KEYS.join(', ')}`);
    if (f03.limited && value !== CASE_TASK_CREATE_KEY) throw readOnlyRefusal();
    return value;
  }

  private effect(value: unknown): WorkScopeEffect {
    if (typeof value !== 'string' || !(WORK_SCOPE_EFFECTS as readonly string[]).includes(value)) throw new BadRequestException('effect ALLOW | DENY olmalıdır');
    return value as WorkScopeEffect;
  }

  private reason(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw new BadRequestException('İzin gerekçesi metin olmalıdır');
    return value;
  }

  /** Mali yetki gerekçesiz değişmez: ikinci mali yetkili (S2) ve müvekkil mali izni (S17). Öteki izinlerde gerekçe isteğe bağlıdır. */
  private reasonFor(key: ManagedPermissionKey, value: unknown): string | null {
    const second = key === SECOND_FINANCE_APPROVER_KEY;
    if (!second && !clientIdOfFinanceKey(key)) return this.reason(value);
    const reason = this.reason(value)?.trim();
    if (!reason) throw new BadRequestException({
      code: 'FINANCE_AUTHORITY_REASON_REQUIRED',
      message: second ? 'İkinci mali yetkiliyi belirlemek, değiştirmek ya da görevden almak için gerekçe yazın.' : 'Müvekkil mali iznini vermek, değiştirmek ya da geri almak için gerekçe yazın.',
    });
    if (reason.length > 1000) throw new BadRequestException({ code: 'FINANCE_AUTHORITY_REASON_TOO_LONG', message: 'Gerekçe en çok 1000 karakter olabilir.' });
    return reason;
  }

  private date(value: unknown, field: string): Date {
    if (typeof value !== 'string' || !isISO8601(value, { strict: true, strictSeparator: true }) || !/(Z|[+-]\d{2}:\d{2})$/.test(value)) throw new BadRequestException(`${field} saat dilimli ISO tarih olmalıdır`);
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) throw new BadRequestException(`${field} geçersiz`);
    return date;
  }
}
