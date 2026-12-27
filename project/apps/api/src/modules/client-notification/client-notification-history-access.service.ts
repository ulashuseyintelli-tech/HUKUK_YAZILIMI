import { BadRequestException, Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { maskIban } from "../../common/pii-mask.util";
import { PrismaService } from "../../prisma/prisma.service";
import { CASE_ASSIGNMENT_COUNTED_ROLES } from "../lawyer/acting-lawyer-resolver.service";
import { NOTIFICATION_HISTORY_AUDIT_PERMISSION } from "./notification-history-permission.service";
import { CaseViewScopeService } from "../case/case-view-scope.service";
import { CASE_EXPENSE_TOTALS_HIDDEN_NOTICE, caseExpenseTotalsHidden } from "../client-settlement/expense-visibility";
import { assertClientObjectScope } from "../client/client-object-scope";
import { financeClientIds } from "../work-scope-permission/client-finance-scope";
import { notificationFinanceSql } from "../work-scope-permission/notification-finance-scope";

type HistoryTarget = { kind: "client" | "case"; id: string };
type HistoryQuery = { limit?: unknown; cursor?: unknown };
type HistoryKey = { id: string; createdAt: Date; full: boolean };

const STATUS_FIELDS = {
  id: true, caseId: true, type: true, channel: true, status: true,
  sentAt: true, deliveredAt: true, createdAt: true,
} as const;

@Injectable()
export class ClientNotificationHistoryAccessService {
  constructor(private readonly prisma: PrismaService, @Optional() private readonly caseViewScope?: CaseViewScopeService) {}

  /** Called only by ClientNotificationController's client/case history GET handlers. */
  async read(tenantId: string, userId: string, target: HistoryTarget, query: HistoryQuery = {}) {
    const { limit, cursor } = this.parseQuery(target, query);
    const empty = { items: [], nextCursor: null as string | null };
    if (!tenantId || !userId || !target.id) return empty;

    // Actor, grants, assignments, page keys and field projection share one read snapshot.
    const page = await this.prisma.$transaction(async tx => {
      const after = cursor ? Prisma.sql`AND (n."createdAt" < ${cursor.createdAt}
        OR (n."createdAt" = ${cursor.createdAt} AND n."id" < ${cursor.id}))` : Prisma.empty;

      const keys = await this.visibleKeys(tx, tenantId, userId, target, after, Prisma.sql`n."createdAt" DESC, n."id" DESC`, limit + 1);
      const page = keys.slice(0, limit);
      const fullIds = page.filter(k => k.full).map(k => k.id);
      const restrictedIds = page.filter(k => !k.full).map(k => k.id);
      const fullRows = fullIds.length ? await tx.clientNotification.findMany({
        where: { tenantId, id: { in: fullIds } },
        ...(target.kind === "case" ? { include: { client: { select: {
          id: true, displayName: true, firstName: true, lastName: true,
        } } } } : {}),
      }) : [];
      const restrictedRows = restrictedIds.length ? await tx.clientNotification.findMany({
        where: { tenantId, id: { in: restrictedIds } }, select: STATUS_FIELDS,
      }) : [];
      const rows = new Map([...fullRows.map(row => this.maskIbanForRead(row)), ...restrictedRows].map(row => [row.id, row]));
      const last = page[page.length - 1];
      return {
        items: page.map(key => rows.get(key.id)!),
        nextCursor: keys.length > limit && last ? Buffer.from(JSON.stringify({
          target: `${target.kind}:${target.id}`, createdAt: last.createdAt.toISOString(), id: last.id,
        })).toString("base64url") : null,
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return { ...page, items: await this.withoutHiddenExpense(tenantId, userId, page.items) };
  }

  /** Internal caller: ClientService.getTimeline; the HTTP history cursor/limit is unchanged. */
  async readForTimeline(tenantId: string, userId: string, clientId: string, query: {
    limit: number;
    cursor?: { occurredAt: string; source: string; id: string } | null;
  }) {
    if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 400) {
      throw new BadRequestException("Invalid internal notification timeline limit");
    }
    const occurredAt = Prisma.sql`COALESCE(n."deliveredAt", n."sentAt", n."createdAt")`;
    let after = Prisma.empty;
    if (query.cursor) {
      const cursor = query.cursor;
      const stamp = new Date(cursor.occurredAt);
      if (!Number.isFinite(stamp.getTime()) || !cursor.id || typeof cursor.source !== "string") {
        throw new BadRequestException("Invalid internal notification timeline cursor");
      }
      // Existing mixed-source order: time DESC, source ASC, id DESC.
      const bySource = "client_notification".localeCompare(cursor.source);
      const tie = bySource > 0 ? Prisma.sql`TRUE` : bySource < 0 ? Prisma.sql`FALSE` : Prisma.sql`n."id" < ${cursor.id}`;
      after = Prisma.sql`AND (${occurredAt} < ${stamp} OR (${occurredAt} = ${stamp} AND (${tie})))`;
    }
    if (!tenantId || !userId || !clientId) return [];
    const items = await this.prisma.$transaction(async tx => {
      await assertClientObjectScope(tx, tenantId, userId, clientId);
      const keys = await this.visibleKeys(tx, tenantId, userId, { kind: "client", id: clientId }, after,
        Prisma.sql`${occurredAt} DESC, n."id" DESC`, query.limit);
      const fullIds = keys.filter(key => key.full).map(key => key.id);
      const restrictedIds = keys.filter(key => !key.full).map(key => key.id);
      const fullRows = fullIds.length ? await tx.clientNotification.findMany({
        where: { tenantId, id: { in: fullIds } }, select: { ...STATUS_FIELDS, subject: true },
      }) : [];
      const restrictedRows = restrictedIds.length ? await tx.clientNotification.findMany({
        where: { tenantId, id: { in: restrictedIds } }, select: STATUS_FIELDS,
      }) : [];
      const rows = new Map([...fullRows, ...restrictedRows].map(row => [row.id, row]));
      return keys.map(key => rows.get(key.id)!);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return this.withoutHiddenExpense(tenantId, userId, items);
  }

  /** Single K17 actor/row policy, applied before either consumer's cursor and limit. */
  private async visibleKeys(tx: Prisma.TransactionClient, tenantId: string, userId: string,
    target: HistoryTarget, after: Prisma.Sql, order: Prisma.Sql, take: number): Promise<HistoryKey[]> {
    const actor = await tx.user.findUnique({
      where: { id: userId },
      select: {
        tenantId: true, role: true, isActive: true,
        lawyer: { select: { id: true, tenantId: true, isActive: true, lawyerRank: true, role: true } },
        staffMember: { select: { id: true, tenantId: true, isActive: true } },
      },
    });
    if (!actor?.isActive || actor.tenantId !== tenantId || actor.role === "VIEWER") return [];
    let global = actor.role === "ADMIN";
    if (!global) {
      if (Boolean(actor.lawyer) === Boolean(actor.staffMember)) return [];
      const profile = actor.lawyer ?? actor.staffMember;
      if (!profile?.isActive || profile.tenantId !== tenantId) return [];
      const now = new Date();
      const grants = await tx.permissionGrant.findMany({ where: {
        tenantId, subjectUserId: userId, permissionKey: NOTIFICATION_HISTORY_AUDIT_PERMISSION,
        scope: "GLOBAL", validFrom: { lte: now },
        OR: [{ validUntil: null }, { validUntil: { gt: now } }],
      }, select: { effect: true } });
      global = grants.some(g => g.effect === "ALLOW") && !grants.some(g => g.effect === "DENY");
    }

    const lawyer = actor.lawyer;
    const full = global ? Prisma.sql`TRUE` : lawyer && lawyer.lawyerRank !== "INTERN" && lawyer.role !== "INTERN"
      ? Prisma.sql`EXISTS (SELECT 1 FROM "CaseLawyer" cl WHERE cl."caseId" = n."caseId"
          AND cl."lawyerId" = ${lawyer.id} AND cl."role"::text IN (${Prisma.join([...CASE_ASSIGNMENT_COUNTED_ROLES])}))`
      : Prisma.sql`FALSE`;
    const statusOnly = !global && actor.staffMember
      ? Prisma.sql`(n."type" = 'MASRAF_ISTEK' AND EXISTS (SELECT 1 FROM "CaseStaff" cs
          WHERE cs."caseId" = n."caseId" AND cs."staffMemberId" = ${actor.staffMember.id}
          AND cs."roleOnCase" = 'MUHASEBE'))`
      : Prisma.sql`FALSE`;
    const objectFilter = target.kind === "client"
      ? Prisma.sql`n."clientId" = ${target.id}` : Prisma.sql`n."caseId" = ${target.id}`;
    // Soru 17 (B): müvekkil mali izni, sayfalama ve imleçten önce. Yönetici ve büro geneli bildirim izni dahil herkeste aranır.
    const finance = notificationFinanceSql(await financeClientIds(tx, tenantId, userId));
    // ClientNotification.caseId has no FK. Validate its tenant AND client association
    // before pagination. Select only keys here; restricted readers never fetch content.
    return tx.$queryRaw<HistoryKey[]>(Prisma.sql`
      SELECT n."id", n."createdAt", ((${full}) AND ${finance.text}) AS "full"
      FROM "ClientNotification" n
      JOIN "Client" client ON client."id" = n."clientId" AND client."tenantId" = ${tenantId}
      WHERE n."tenantId" = ${tenantId} AND ${objectFilter}
        AND ((${full}) OR (${statusOnly}))
        AND ${finance.row}
        AND ((n."caseId" IS NULL AND ${global}) OR EXISTS (
          SELECT 1 FROM "Case" c WHERE c."id" = n."caseId" AND c."tenantId" = ${tenantId}
            AND (c."clientId" = n."clientId" OR EXISTS (SELECT 1 FROM "CaseClient" cc
              WHERE cc."caseId" = c."id" AND cc."clientId" = n."clientId"))))
        ${after}
      ORDER BY ${order} LIMIT ${take}`);
  }

  /**
   * R06b (talimat tercihi 26.12.2026): gerçekleşen masrafın tutarını avans ekranında göremeyen kişi bildirim geçmişinden de öğrenemez;
   * aynı kural (`caseExpenseTotalsHidden`). Durum, tarih ve alıcı kalır; konu, gövde, tutar ve serbest açıklama yerine neden yazılır.
   * Saklanan kayıt değişmez. Callers: read, readForTimeline (okumadan sonra; arada gizlenen masraf yanıta girmez).
   */
  private async withoutHiddenExpense<T extends { type: string; caseId: string | null }>(tenantId: string, userId: string, rows: T[]): Promise<T[]> {
    const hidden = new Map<string | null, boolean>();
    for (const { type, caseId } of rows) {
      if (type !== "MASRAF_GERCEKLESEN" || hidden.has(caseId)) continue;
      hidden.set(caseId, !caseId || await caseExpenseTotalsHidden(this.prisma, this.caseViewScope, tenantId, userId, caseId));
    }
    return rows.map(row => {
      if (row.type !== "MASRAF_GERCEKLESEN" || !hidden.get(row.caseId)) return row;
      const { metadata } = row as { metadata?: { tokens?: object } | null };
      return {
        ...row,
        ...("subject" in row ? { subject: "Gerçekleşen masraf bildirimi" } : {}),
        ...("body" in row ? { body: CASE_EXPENSE_TOTALS_HIDDEN_NOTICE } : {}),
        ...(metadata?.tokens ? { metadata: { ...metadata, tokens: { ...metadata.tokens, amount: null, description: CASE_EXPENSE_TOTALS_HIDDEN_NOTICE } } } : {}),
      };
    });
  }

  /** Caller: read; response-only O-4 projection, never stored or sent content. */
  private maskIbanForRead<T extends { body?: string | null; metadata?: Prisma.JsonValue }>(row: T): T {
    const metadata = row.metadata;
    const tokens = metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? metadata.tokens : undefined;
    return {
      ...row,
      ...(typeof row.body === "string" ? {
        body: row.body.replace(/\bTR(?:[\s]*\d){24}(?!\d)/gi, iban => maskIban(iban)),
      } : {}),
      ...(tokens && typeof tokens === "object" && !Array.isArray(tokens) && typeof tokens.officeIban === "string" && tokens.officeIban.trim() ? {
        metadata: { ...(metadata as Prisma.JsonObject), tokens: { ...tokens, officeIban: maskIban(tokens.officeIban) } },
      } : {}),
    };
  }

  private parseQuery(target: HistoryTarget, query: HistoryQuery) {
    const raw = query.limit ?? "50";
    if (typeof raw !== "string" || !/^[1-9]\d?$/.test(raw) || Number(raw) > 50) {
      throw new BadRequestException("limit must be an integer between 1 and 50");
    }
    let cursor: { id: string; createdAt: Date } | null = null;
    if (query.cursor !== undefined) {
      try {
        if (typeof query.cursor !== "string" || query.cursor.length > 1024 || !/^[\w-]+$/.test(query.cursor)) throw new Error();
        const value = JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8"));
        if (value.target !== `${target.kind}:${target.id}` || typeof value.id !== "string" || !value.id || value.id.length > 100
          || typeof value.createdAt !== "string" || new Date(value.createdAt).toISOString() !== value.createdAt) throw new Error();
        cursor = { id: value.id, createdAt: new Date(value.createdAt) };
      } catch { throw new BadRequestException("Invalid notification history cursor"); }
    }
    return { limit: Number(raw), cursor };
  }
}
