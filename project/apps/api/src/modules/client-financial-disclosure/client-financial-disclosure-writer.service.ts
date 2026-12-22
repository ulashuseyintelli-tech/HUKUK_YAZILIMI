import {
  ClientFinancialDisclosureStatus,
  Prisma,
  type PrismaClient,
} from '@prisma/client';
import {
  assertDisclosureReconciliation,
  buildDisclosureSnapshotPayload,
  canonicalDisclosureLines,
  disclosureSnapshotHash,
} from './client-financial-disclosure-canonical';
import {
  CLIENT_FINANCIAL_DISCLOSURE_FIRST_VERSION,
  ClientFinancialDisclosureError,
  type CreateDisclosureVersionInput,
  type CreateDisclosureVersionResult,
  type CreateDisclosureCorrectionInput,
  type CreateDisclosureCorrectionResult,
  type CreateDisclosureReissueInput,
  type VerifyDisclosureSnapshotResult,
  type VerifyDisclosureSnapshotWithSourceResult,
} from './client-financial-disclosure.contract';
import {
  evaluateDisclosureSourceState,
  loadAuthorisedDisclosureSource,
  type AuthorisedDisclosureSource,
  type DisclosureSourceReadClient,
} from './client-financial-disclosure-source';
import { PREPARE_ELIGIBILITY_SELECT, isPrepareEligibleUser } from './client-financial-disclosure-prepare-eligibility';
import { OfficeDisclosureProjectionForbiddenError, OfficeDisclosureProjectionNotFoundError } from './client-financial-disclosure-office-contract';
import {
  CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS,
  CLIENT_FINANCIAL_DISCLOSURE_CLIENT_VISIBLE_REASON_MAX_LENGTH,
} from './client-financial-disclosure-publication.contract';

/**
 * CLIENT-P2-U03-TRACK-B-I02 — DISCLOSURE SERVICE FOUNDATION AND INVARIANT ENFORCEMENT
 *
 * Canonical sözleşme: charter §35 (mimari) + §38 (I02 contract).
 *
 * DORMANT SINIR (§38.4 / brief §27): bu sınıf BİLEREK bir Nest provider DEĞİLDİR ve
 * production call-site'ı YOKTUR. HTTP controller, REST route, GraphQL resolver, portal
 * fetch veya client-visible DTO ÜRETMEZ. Yalnız daha sonraki, ayrıca yetkilendirilmiş
 * bir owner-gated adaptör tarafından çağrılabilir.
 *   I02 SERVICE EXISTS != DISCLOSURE IS CLIENT-VISIBLE
 *
 * Yaşam döngüsü: bu servis YALNIZ `DRAFT` versiyon üretir. Ofis onayı, içerik onayı,
 * gönderim, yayınlama ve reversal runtime'ları KAPSAM DIŞIDIR (§38.10).
 */
export class ClientFinancialDisclosureWriterService {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Yetkili kaynaktan (§35.4) tek transaction içinde disclosure aggregate + version +
   * line zincirini oluşturur. Tüm ownership/source doğrulamaları write'tan ÖNCE ve
   * AYNI transaction içinde yapılır; DB constraint'leri son savunma katmanıdır (§14).
   */
  async createDisclosureVersion(
    input: CreateDisclosureVersionInput,
  ): Promise<CreateDisclosureVersionResult> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Aynı dispozisyon için eşzamanlı yazarları serileştirir (§19/§20/§21).
        // Repository emsali: transactional-claim-item-formation-finalizer.service.ts
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`client-financial-disclosure:${input.tenantId}:${input.collectionDispositionId}`}, 0))`;

        const source = await this.loadAuthorisedSource(tx, input);

        // ── Idempotency / replay (§20) ────────────────────────────────────────────
        const existing = await tx.clientFinancialDisclosure.findFirst({
          where: {
            tenantId: input.tenantId,
            collectionDispositionId: input.collectionDispositionId,
          },
          select: {
            id: true,
            currentVersionId: true,
            versions: {
              orderBy: { version: 'desc' },
              take: 1,
              select: {
                id: true,
                version: true,
                snapshotHash: true,
                sourceFingerprint: true,
                sendIdempotencyKey: true,
              },
            },
          },
        });

        if (existing) {
          let latest = existing.versions[0];
          if (!latest) {
            // Aggregate var, versiyon yok → yarım kalmış durum; sessizce tamamlanmaz.
            throw new ClientFinancialDisclosureError('DISCLOSURE_CONCURRENT_MODIFICATION');
          }
          if (latest.sendIdempotencyKey !== input.sendIdempotencyKey) {
            // A later correction must not steal the first creation command's replay.
            const original = await tx.clientFinancialDisclosureVersion.findFirst({
              where: { tenantId: input.tenantId, disclosureId: existing.id, sendIdempotencyKey: input.sendIdempotencyKey },
              select: { id: true, version: true, snapshotHash: true, sourceFingerprint: true, sendIdempotencyKey: true },
            });
            if (!original) throw new ClientFinancialDisclosureError('DISCLOSURE_IDEMPOTENCY_CONFLICT');
            latest = original;
          }
          if (latest.sourceFingerprint !== source.fingerprint) {
            // Aynı idempotency anahtarı, farklı kaynak durumu → conflict (§20).
            throw new ClientFinancialDisclosureError('DISCLOSURE_IDEMPOTENCY_CONFLICT');
          }
          return {
            disclosureId: existing.id,
            versionId: latest.id,
            version: latest.version,
            snapshotHash: latest.snapshotHash,
            sourceFingerprint: latest.sourceFingerprint,
            replayed: true,
          };
        }

        const disclosure = await tx.clientFinancialDisclosure.create({
          data: {
            tenantId: input.tenantId,
            caseId: input.caseId,
            caseClientId: input.caseClientId,
            collectionDispositionId: input.collectionDispositionId,
            currency: source.currency,
          },
          select: { id: true },
        });

        const created = await this.persistSnapshotVersion(tx, input, source, disclosure.id, CLIENT_FINANCIAL_DISCLOSURE_FIRST_VERSION);

        await tx.clientFinancialDisclosure.update({
          where: { id: disclosure.id },
          data: { currentVersionId: created.versionId },
        });

        // ── TOCTOU son kontrol (§22) ──────────────────────────────────────────────
        // Kaynak, snapshot hazırlandıktan sonra değişmiş olabilir; commit'ten önce
        // yeniden okunup parmak izi karşılaştırılır. Fark varsa transaction düşer.
        const reread = await this.loadAuthorisedSource(tx, input);
        if (reread.fingerprint !== source.fingerprint) {
          throw new ClientFinancialDisclosureError('DISCLOSURE_CONCURRENT_MODIFICATION');
        }

        // F09 R03 PR-4: ilk sürümü HAZIRLAYAN kişi denetim kaydına yazılır (aynı işlem; yazılamazsa sürüm de oluşmaz).
        // Yinelemede (yukarıdaki erken dönüş) kayıt YAZILMAZ. Kişi bilgisi vermeyen çağıran için kayıt uydurulmaz.
        // Metadata yalnız kök kimliği ve sürüm numarasıdır; tutar, alıcı ya da özet taşımaz.
        if (typeof input.actorUserId === 'string' && input.actorUserId.trim().length > 0) {
          const action = CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.VERSION_CREATED;
          await tx.auditLog.create({ data: { tenantId: input.tenantId, userId: input.actorUserId, actorType: 'USER',
            entityType: 'ClientFinancialDisclosureVersion', entityId: created.versionId,
            action, decisionResult: 'ALLOWED', reasonCode: action,
            metadata: { disclosureId: disclosure.id, version: created.version } } });
        }

        return created;
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.createCorrection() -> Office correction panel.
   * Actor, canonical parent and source gates run in this transaction.
   */
  async createCorrectionVersion(input: CreateDisclosureCorrectionInput): Promise<CreateDisclosureCorrectionResult> {
    const reason = input.correctionReason?.trim() ?? '';
    // F09 R03 PR-4 (tercih 7): gerekçe müvekkile gösterilir; üst sınır HTTP doğrulamasından bağımsız burada da uygulanır.
    if (!reason || reason.length > CLIENT_FINANCIAL_DISCLOSURE_CLIENT_VISIBLE_REASON_MAX_LENGTH) {
      throw new ClientFinancialDisclosureError('DISCLOSURE_SOURCE_STATE_INVALID');
    }
    try {
      return await this.prisma.$transaction(async tx => {
        const actor = typeof input.actorUserId === 'string' && input.actorUserId.length > 0
          ? await tx.user.findFirst({ where: { id: input.actorUserId, tenantId: input.tenantId, isActive: true },
            select: { isActive: true, tenantId: true, role: true, ...PREPARE_ELIGIBILITY_SELECT } }) : null;
        if (!actor || actor.role === 'VIEWER' || !isPrepareEligibleUser(actor, input.tenantId)) {
          throw new OfficeDisclosureProjectionForbiddenError();
        }
        const where = {
          id: input.disclosureVersionId, tenantId: input.tenantId,
          disclosure: { tenantId: input.tenantId,
            case: { ...(input.caseFilter ?? {}), tenantId: input.tenantId },
            caseClient: { clientId: input.clientId, client: { tenantId: input.tenantId } } },
        };
        const select = { id: true, status: true, publishedAt: true,
          disclosure: { select: { id: true, caseId: true, caseClientId: true, collectionDispositionId: true, currentVersionId: true } },
          supersededByVersion: { select: { id: true, version: true, status: true, snapshotHash: true, sourceFingerprint: true, correctionReason: true } },
        } as const;
        const located = await tx.clientFinancialDisclosureVersion.findFirst({ where, select });
        if (!located) throw new OfficeDisclosureProjectionNotFoundError();
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`client-financial-disclosure:${input.tenantId}:${located.disclosure.collectionDispositionId}`}, 0))`;
        const previous = await tx.clientFinancialDisclosureVersion.findFirst({ where, select });
        if (!previous) throw new OfficeDisclosureProjectionNotFoundError();
        const existing = previous.supersededByVersion;
        if (existing) {
          if (existing.correctionReason !== reason) throw new ClientFinancialDisclosureError('DISCLOSURE_IDEMPOTENCY_CONFLICT');
          return { disclosureId: previous.disclosure.id, versionId: existing.id, version: existing.version,
            snapshotHash: existing.snapshotHash, sourceFingerprint: existing.sourceFingerprint, status: existing.status, replayed: true };
        }
        if (previous.status !== ClientFinancialDisclosureStatus.PUBLISHED || !previous.publishedAt || previous.disclosure.currentVersionId !== previous.id) {
          throw new ClientFinancialDisclosureError('DISCLOSURE_IMMUTABLE');
        }
        const root = previous.disclosure;
        const sequence = await tx.clientFinancialDisclosureVersion.aggregate({
          where: { tenantId: input.tenantId, disclosureId: root.id }, _max: { version: true },
        });
        const version = (sequence._max.version ?? 0) + 1;
        // F09 R03 PR-3: bu sürümün önceki düzeltme taslağı İPTAL edilmişse eski anahtar o satırda kalır
        // (`[tenantId, sendIdempotencyKey]` tekil). Yalnız o durumda anahtar sürüm numarasıyla türetilir; ilk
        // düzeltmenin anahtarı değişmez. Kök kilidi altında okunur.
        const baseKey = `client-financial-disclosure-correction:${root.id}:${previous.id}`;
        const keyTaken = await tx.clientFinancialDisclosureVersion.findFirst({
          where: { tenantId: input.tenantId, sendIdempotencyKey: baseKey }, select: { id: true },
        });
        const createInput = { tenantId: input.tenantId, caseId: root.caseId, caseClientId: root.caseClientId,
          collectionDispositionId: root.collectionDispositionId,
          sendIdempotencyKey: keyTaken ? `${baseKey}:v${version}` : baseKey };
        const source = await this.loadAuthorisedSource(tx, createInput);
        const created = await this.persistSnapshotVersion(tx, createInput, source, root.id, version,
          { previousVersionId: previous.id, reason });
        const reread = await this.loadAuthorisedSource(tx, createInput);
        if (reread.fingerprint !== source.fingerprint) throw new ClientFinancialDisclosureError('DISCLOSURE_CONCURRENT_MODIFICATION');
        await tx.auditLog.create({ data: { tenantId: input.tenantId, userId: input.actorUserId, actorType: 'USER',
          entityType: 'ClientFinancialDisclosureVersion', entityId: created.versionId,
          action: 'CLIENT_FINANCIAL_DISCLOSURE_CORRECTION_CREATED', decisionResult: 'ALLOWED',
          reasonCode: 'CLIENT_FINANCIAL_DISCLOSURE_CORRECTION_CREATED', metadata: { disclosureId: root.id, version, supersedesVersionId: previous.id } } });
        // The existing publication remains current until accepted delivery and the atomic replacement commit.
        return { ...created, status: ClientFinancialDisclosureStatus.DRAFT };
      });
    } catch (error) { throw this.mapError(error); }
  }

  /**
   * F09 R03 PR-3 (tercih 2) — İPTAL ya da GERİ ALMA sonrası aynı dağıtım için YENİ BİLDİRİM sürümü.
   *
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.createReissue() -> Office "Yeni bildirim hazırla".
   *
   * Aynı kökte (dağıtım başına tek kök kuralı korunur) yeni bir DRAFT sürüm açar. Kaynak, güncel dağıtım ve
   * tahsilat kaydından YENİDEN okunur (kaynak tutmuyorsa mevcut kaynak kapısı reddeder). Yeni sürüm önceki
   * sürüme BAĞLI DEĞİLDİR (`supersedesVersionId` boş) ve hiçbir onay, alıcı, içerik ya da gönderim alanı
   * taşımaz: iki onay ve alıcı seçimi baştan alınır; eski onay talebi ve eski mühür bu sürümde kullanılamaz.
   *
   * Kapılar (hepsi kök kilidi altında, AYNI işlemde): yetki = düzeltme taslağıyla aynı (hazırlamaya yetkili,
   * VIEWER değil); kapsam = kiracı + müvekkil + dosya süzgeci; verilen sürüm kökün EN YÜKSEK numaralı sürümü ve
   * durumu CANCELLED ya da REVERSED; kökte açık (DRAFT … SEND_FAILED) ya da PUBLISHED sürüm YOK. Yayımlanmış
   * sürüm duruyorsa yol düzeltmedir (`createCorrectionVersion`), yeni bildirim değil.
   *
   * Kök işaretçisi (`currentVersionId`) burada TAŞINMAZ: taslak müvekkil yüzeyini değiştirmez; işaretçi yeni
   * sürüm yayımlanırken taşınır (`publishAccepted`). Eşzamanlı iki istekte ikincisi, ilkinin açtığı taslağı
   * görür ve 409 alır; sürüm sayısı yalnız bir artar.
   */
  async createReissueVersion(input: CreateDisclosureReissueInput): Promise<CreateDisclosureCorrectionResult> {
    try {
      return await this.prisma.$transaction(async tx => {
        const actor = typeof input.actorUserId === 'string' && input.actorUserId.length > 0
          ? await tx.user.findFirst({ where: { id: input.actorUserId, tenantId: input.tenantId, isActive: true },
            select: { isActive: true, tenantId: true, role: true, ...PREPARE_ELIGIBILITY_SELECT } }) : null;
        if (!actor || actor.role === 'VIEWER' || !isPrepareEligibleUser(actor, input.tenantId)) {
          throw new OfficeDisclosureProjectionForbiddenError();
        }
        const where = {
          id: input.disclosureVersionId, tenantId: input.tenantId,
          disclosure: { tenantId: input.tenantId,
            case: { ...(input.caseFilter ?? {}), tenantId: input.tenantId },
            caseClient: { clientId: input.clientId, client: { tenantId: input.tenantId } } },
        };
        const select = { id: true, version: true, status: true,
          disclosure: { select: { id: true, caseId: true, caseClientId: true, collectionDispositionId: true } },
        } as const;
        const located = await tx.clientFinancialDisclosureVersion.findFirst({ where, select });
        if (!located) throw new OfficeDisclosureProjectionNotFoundError();
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`client-financial-disclosure:${input.tenantId}:${located.disclosure.collectionDispositionId}`}, 0))`;
        const closed = await tx.clientFinancialDisclosureVersion.findFirst({ where, select });
        if (!closed) throw new OfficeDisclosureProjectionNotFoundError();
        const root = closed.disclosure;
        const siblings = await tx.clientFinancialDisclosureVersion.findMany({
          where: { tenantId: input.tenantId, disclosureId: root.id }, select: { version: true, status: true },
        });
        const latest = Math.max(...siblings.map(sibling => sibling.version));
        const closedStatuses: readonly ClientFinancialDisclosureStatus[] = [
          ClientFinancialDisclosureStatus.CANCELLED, ClientFinancialDisclosureStatus.REVERSED, ClientFinancialDisclosureStatus.SUPERSEDED,
        ];
        if (
          closed.version !== latest ||
          (closed.status !== ClientFinancialDisclosureStatus.CANCELLED && closed.status !== ClientFinancialDisclosureStatus.REVERSED) ||
          siblings.some(sibling => !closedStatuses.includes(sibling.status))
        ) {
          throw new ClientFinancialDisclosureError('DISCLOSURE_REISSUE_NOT_ALLOWED');
        }
        const version = latest + 1;
        const createInput = { tenantId: input.tenantId, caseId: root.caseId, caseClientId: root.caseClientId,
          collectionDispositionId: root.collectionDispositionId,
          sendIdempotencyKey: `client-financial-disclosure-reissue:${root.id}:v${version}` };
        const source = await this.loadAuthorisedSource(tx, createInput);
        const created = await this.persistSnapshotVersion(tx, createInput, source, root.id, version);
        const reread = await this.loadAuthorisedSource(tx, createInput);
        if (reread.fingerprint !== source.fingerprint) throw new ClientFinancialDisclosureError('DISCLOSURE_CONCURRENT_MODIFICATION');
        await tx.auditLog.create({ data: { tenantId: input.tenantId, userId: input.actorUserId, actorType: 'USER',
          entityType: 'ClientFinancialDisclosureVersion', entityId: created.versionId,
          action: 'CLIENT_FINANCIAL_DISCLOSURE_REISSUE_CREATED', decisionResult: 'ALLOWED',
          reasonCode: 'CLIENT_FINANCIAL_DISCLOSURE_REISSUE_CREATED', metadata: { disclosureId: root.id, version, replacesVersionId: closed.id } } });
        return { ...created, status: ClientFinancialDisclosureStatus.DRAFT };
      });
    } catch (error) { throw this.mapError(error); }
  }

  /**
   * Persist edilmiş versiyonu canonical biçimde yeniden serialize ederek hash'i tekrar
   * üretir (§18). Yalnız MATCH/MISMATCH verdict döndürür; hiçbir write yapmaz, hiçbir
   * status ilerletmez ve hash/payload log'a YAZILMAZ.
   */
  async verifyPersistedSnapshot(input: {
    readonly tenantId: string;
    readonly versionId: string;
  }): Promise<VerifyDisclosureSnapshotResult> {
    return verifyPersistedDisclosureSnapshot(this.prisma, input);
  }

  /**
   * Immutability guard (§38.7): approved/published/superseded/reversed/cancelled bir
   * versiyonun finansal içeriği YERİNDE güncellenemez — yeni versiyon + supersession
   * zinciri gerekir. Mutasyona izin verilmiyorsa fail-closed hata fırlatır.
   */
  async assertVersionFinancialContentMutable(input: {
    readonly tenantId: string;
    readonly versionId: string;
  }): Promise<void> {
    const version = await this.prisma.clientFinancialDisclosureVersion.findFirst({
      where: { id: input.versionId, tenantId: input.tenantId },
      select: {
        status: true,
        officeApprovedAt: true,
        contentApprovedAt: true,
        publishedAt: true,
        supersededAt: true,
        reversedAt: true,
        cancelledAt: true,
      },
    });
    if (!version) {
      throw new ClientFinancialDisclosureError('DISCLOSURE_SOURCE_NOT_FOUND');
    }

    const lockedStatuses: readonly ClientFinancialDisclosureStatus[] = [
      ClientFinancialDisclosureStatus.OFFICE_APPROVED,
      ClientFinancialDisclosureStatus.CONTENT_APPROVAL_PENDING,
      ClientFinancialDisclosureStatus.CONTENT_APPROVED,
      ClientFinancialDisclosureStatus.SEND_PENDING,
      ClientFinancialDisclosureStatus.SEND_FAILED,
      ClientFinancialDisclosureStatus.PUBLISHED,
      ClientFinancialDisclosureStatus.SUPERSEDED,
      ClientFinancialDisclosureStatus.REVERSED,
      ClientFinancialDisclosureStatus.CANCELLED,
    ];

    const stamped =
      version.officeApprovedAt !== null ||
      version.contentApprovedAt !== null ||
      version.publishedAt !== null ||
      version.supersededAt !== null ||
      version.reversedAt !== null ||
      version.cancelledAt !== null;

    if (stamped || lockedStatuses.includes(version.status)) {
      throw new ClientFinancialDisclosureError('DISCLOSURE_IMMUTABLE');
    }
  }

  /**
   * Cagrildigi yerler:
   * - createDisclosureVersion() -> initial sealed snapshot.
   * - createCorrectionVersion() -> fresh correction snapshot and immutable lines.
   */
  private async persistSnapshotVersion(
    tx: Prisma.TransactionClient,
    input: CreateDisclosureVersionInput,
    source: AuthorisedDisclosureSource,
    disclosureId: string,
    version: number,
    correction?: { previousVersionId: string; reason: string },
  ): Promise<CreateDisclosureVersionResult> {
    // ── Snapshot + hash (§15/§16/§17) ─────────────────────────────────────────
    const snapshotPayload = buildDisclosureSnapshotPayload({
      tenantId: input.tenantId,
      caseId: input.caseId,
      caseClientId: input.caseClientId,
      clientId: source.clientId,
      collectionDispositionId: input.collectionDispositionId,
      version,
      currency: source.currency,
      sourceCollectionId: source.collectionId,
      sourceCollectionAmount: source.collectionAmount,
      sourceCollectionDate: source.collectionDate,
      dispositionTotalAmount: source.dispositionTotalAmount,
      dispositionPostedAt: source.dispositionPostedAt,
      totalCollected: source.totalCollected,
      clientNetAmount: source.clientNetAmount,
      lines: source.lines,
    });
    assertDisclosureReconciliation({
      lines: source.lines,
      totalCollected: snapshotPayload.totalCollected,
      clientNetAmount: snapshotPayload.clientNetAmount,
    });
    const snapshotHash = disclosureSnapshotHash(snapshotPayload);

    const created = await tx.clientFinancialDisclosureVersion.create({
      data: {
        tenantId: input.tenantId,
        disclosureId,
        version,
        ...(correction ? { supersedesVersionId: correction.previousVersionId, correctionReason: correction.reason } : {}),
        status: ClientFinancialDisclosureStatus.DRAFT,
        sourceCollectionId: source.collectionId,
        sourceCollectionAmount: source.collectionAmount,
        sourceCollectionDate: source.collectionDate,
        dispositionTotalAmount: source.dispositionTotalAmount,
        dispositionPostedAt: source.dispositionPostedAt,
        currency: source.currency,
        totalCollected: new Prisma.Decimal(snapshotPayload.totalCollected),
        clientNetAmount: new Prisma.Decimal(snapshotPayload.clientNetAmount),
        snapshotHash,
        sourceFingerprint: source.fingerprint,
        sendIdempotencyKey: input.sendIdempotencyKey,
      },
      select: { id: true },
    });

    await tx.clientFinancialDisclosureLine.createMany({
      data: source.lines.map((line) => ({
        tenantId: input.tenantId,
        disclosureVersionId: created.id,
        type: line.type as never,
        amount: new Prisma.Decimal(line.amount),
        sourceDispositionLineId: line.sourceDispositionLineId,
        sortOrder: line.sortOrder,
      })),
    });

    return {
      disclosureId,
      versionId: created.id,
      version,
      snapshotHash,
      sourceFingerprint: source.fingerprint,
      replayed: false,
    };
  }

  /**
   * Tenant and canonical parent-bound source verification (§13); no ID-only authorization.
   * F09 R03 PR-1: gövde `client-financial-disclosure-source.ts` içine AYNEN taşındı (onay / yayın kapıları ve ofis
   * okuması aynı okumayı paylaşsın diye); kontrol sırası, hata kodları ve parmak izi DEĞİŞMEDİ.
   */
  private async loadAuthorisedSource(
    tx: Prisma.TransactionClient,
    input: CreateDisclosureVersionInput,
  ): Promise<AuthorisedDisclosureSource> {
    return loadAuthorisedDisclosureSource(tx, input);
  }

  /**
   * Ham Prisma hatalarını tiplenmiş domain hatalarına çevirir (§23). Ham hata, SQLSTATE
   * veya stack trace consumer'a SIZDIRILMAZ; finansal payload hata gövdesine yazılmaz.
   */
  private mapError(error: unknown): unknown {
    if (error instanceof ClientFinancialDisclosureError) return error;

    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2002') {
        const target = Array.isArray(error.meta?.target)
          ? (error.meta?.target as string[]).join(',')
          : String(error.meta?.target ?? '');
        if (target.includes('sendIdempotencyKey')) {
          return new ClientFinancialDisclosureError('DISCLOSURE_IDEMPOTENCY_CONFLICT');
        }
        if (target.includes('version')) {
          return new ClientFinancialDisclosureError('DISCLOSURE_VERSION_CONFLICT');
        }
        return new ClientFinancialDisclosureError('DISCLOSURE_DUPLICATE');
      }
      if (error.code === 'P2003' || error.code === 'P2025') {
        return new ClientFinancialDisclosureError('DISCLOSURE_SOURCE_NOT_FOUND');
      }
      if (error.code === 'P2034') {
        return new ClientFinancialDisclosureError('DISCLOSURE_CONCURRENT_MODIFICATION');
      }
      return new ClientFinancialDisclosureError('DISCLOSURE_CONCURRENT_MODIFICATION');
    }

    return error;
  }
}

/**
 * `verifyPersistedSnapshot`ın transaction-yetenekli SERBEST biçimi (I03'te ayrıştırıldı).
 *
 * Gövde `ClientFinancialDisclosureWriterService.verifyPersistedSnapshot`ten TAŞINDI; algoritma,
 * select kümesi ve verdict semantiği DEĞİŞMEDİ — metot artık buraya delege eder, dolayısıyla
 * I02 davranışı ve hash'leri byte düzeyinde AYNIDIR. Ayrıştırmanın tek nedeni: I03 onay
 * geçişleri bütünlük kapısını AÇIK TRANSACTION İÇİNDE (`tx`) çalıştırmak zorundadır (§41.4);
 * `PrismaClient` dışında bir istemciyle çağrılabilmesi için imza en dar okuma yüzeyine daraltıldı.
 * İkinci bir doğrulama kopyası ÜRETİLMEDİ → drift YOK.
 */
export type DisclosureSnapshotReadClient = Pick<
  PrismaClient,
  'clientFinancialDisclosureVersion'
>;

/**
 * F09 R03 PR-1 — GÜNCEL KAYNAK KAPISI (tercih 4): `requireCurrentSource: true` ile çağrıldığında kalıcı anlık
 * görüntü MATCH ise, AYNI işlem istemcisiyle kaynak da (POSTED dağıtım + CONFIRMED tahsilat + parmak izi) işlem
 * anında yeniden okunur; tutmuyorsa verdict `SOURCE_CHANGED` olur. Seçenek verilmeden yapılan çağrıların sorgusu,
 * sonucu ve verdict kümesi DEĞİŞMEDİ. Çağıran `MATCH` dışındaki HER verdict'i reddetmek zorundadır (fail-closed).
 * Bütünlük doğrulamasının tek giriş noktası burası kalır: ofis / içerik onayı tamamlama kapıları ikinci bir
 * doğrulama yolu açmaz.
 */
export async function verifyPersistedDisclosureSnapshot(
  client: DisclosureSnapshotReadClient,
  input: { readonly tenantId: string; readonly versionId: string },
): Promise<VerifyDisclosureSnapshotResult>;
export async function verifyPersistedDisclosureSnapshot(
  client: DisclosureSnapshotReadClient & DisclosureSourceReadClient,
  input: { readonly tenantId: string; readonly versionId: string; readonly requireCurrentSource: true },
): Promise<VerifyDisclosureSnapshotWithSourceResult>;
export async function verifyPersistedDisclosureSnapshot(
  client: DisclosureSnapshotReadClient | (DisclosureSnapshotReadClient & DisclosureSourceReadClient),
  input: { readonly tenantId: string; readonly versionId: string; readonly requireCurrentSource?: true },
): Promise<VerifyDisclosureSnapshotResult | VerifyDisclosureSnapshotWithSourceResult> {
  const version = await client.clientFinancialDisclosureVersion.findFirst({
    where: { id: input.versionId, tenantId: input.tenantId },
    select: {
      id: true,
      version: true,
      currency: true,
      snapshotHash: true,
      sourceCollectionId: true,
      sourceCollectionAmount: true,
      sourceCollectionDate: true,
      dispositionTotalAmount: true,
      dispositionPostedAt: true,
      totalCollected: true,
      clientNetAmount: true,
      disclosure: {
        select: {
          caseId: true,
          caseClientId: true,
          collectionDispositionId: true,
          caseClient: { select: { clientId: true } },
        },
      },
      lines: {
        select: { type: true, amount: true, sourceDispositionLineId: true },
      },
    },
  });
  if (!version) {
    throw new ClientFinancialDisclosureError('DISCLOSURE_SOURCE_NOT_FOUND');
  }

  const recomputed = disclosureSnapshotHash(
    buildDisclosureSnapshotPayload({
      tenantId: input.tenantId,
      caseId: version.disclosure.caseId,
      caseClientId: version.disclosure.caseClientId,
      clientId: version.disclosure.caseClient.clientId,
      collectionDispositionId: version.disclosure.collectionDispositionId,
      version: version.version,
      currency: version.currency,
      sourceCollectionId: version.sourceCollectionId,
      sourceCollectionAmount: version.sourceCollectionAmount,
      sourceCollectionDate: version.sourceCollectionDate,
      dispositionTotalAmount: version.dispositionTotalAmount,
      dispositionPostedAt: version.dispositionPostedAt,
      totalCollected: version.totalCollected,
      clientNetAmount: version.clientNetAmount,
      lines: canonicalDisclosureLines(version.lines),
    }),
  );

  const result: VerifyDisclosureSnapshotResult = {
    verdict: recomputed === version.snapshotHash ? 'MATCH' : 'MISMATCH',
    versionId: version.id,
    expectedSnapshotHash: version.snapshotHash,
    recomputedSnapshotHash: recomputed,
  };
  if (input.requireCurrentSource !== true || result.verdict !== 'MATCH') return result;

  // Anlık görüntü kendi içinde tutarlı; şimdi dayandığı kaynak işlem anında yeniden okunur.
  const sourceState = await evaluateDisclosureSourceState(
    client as DisclosureSnapshotReadClient & DisclosureSourceReadClient,
    { tenantId: input.tenantId, disclosureVersionId: version.id },
  );
  return sourceState === 'CURRENT' ? result : { ...result, verdict: 'SOURCE_CHANGED' };
}
