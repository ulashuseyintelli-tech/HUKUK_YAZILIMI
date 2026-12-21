import {
  CollectionDispositionBeneficiaryScope,
  CollectionDispositionStatus,
  CollectionStatus,
  Prisma,
  type PrismaClient,
} from '@prisma/client';
import {
  buildDisclosureSourceFingerprintPayload,
  canonicalDisclosureLines,
  canonicalMoney,
  disclosureSourceFingerprint,
} from './client-financial-disclosure-canonical';
import {
  ClientFinancialDisclosureError,
  type DisclosureLineSnapshotV1,
} from './client-financial-disclosure.contract';

/**
 * F09 R03 PR-1 — GÜNCEL KAYNAK KAPISI (tercih 4 ve 5).
 *
 * Mali bildirimin kaynağı (POSTED dağıtım + CONFIRMED tahsilat) yalnız sürüm üretilirken okunuyordu;
 * onay tamamlama ve yayın kapıları kalıcı anlık görüntüyü doğruluyor, kaynağın o andaki hâline bakmıyordu.
 * Bu dosya kaynak okumasını TEK yerde toplar:
 *   - `loadAuthorisedDisclosureSource`  — yazarın (`ClientFinancialDisclosureWriterService`) kullandığı okuma;
 *     gövde oradan AYNEN taşındı, kontrol sırası, hata kodları ve parmak izi içeriği DEĞİŞMEDİ.
 *   - `evaluateDisclosureSourceState`   — sürümün kayıtlı `sourceFingerprint` değerini işlem anında yeniden
 *     okunan kaynakla karşılaştırır. Yazma YAPMAZ, günlük YAZMAZ.
 *
 * Kilit: satır kilidi (FOR SHARE) BİLEREK alınmaz. Tahsilat iptali kendi kilit sırasını kullanır
 * (dosya danışma kilidi + tahsilat satırı); buradan ikinci bir sıra açmak kilitlenme yüzeyi üretir. Kapı,
 * işlem anında commit edilmiş kaynağı okur; kapıdan SONRA commit edilen iptal, "bildirim önce, iptal sonra"
 * sırasıyla eşdeğerdir ve ofis okumasındaki türetilmiş uyarı (tercih 5) ile görünür kalır.
 */

/** Kaynak okumasının ihtiyaç duyduğu en dar okuma yüzeyi (işlem istemcisi ya da kök istemci). */
export type DisclosureSourceReadClient = Pick<
  PrismaClient,
  'case' | 'caseClient' | 'collectionDisposition' | 'collection'
>;

export interface AuthorisedDisclosureSourceInput {
  readonly tenantId: string;
  readonly caseId: string;
  readonly caseClientId: string;
  readonly collectionDispositionId: string;
}

export interface AuthorisedDisclosureSource {
  readonly clientId: string;
  readonly currency: string;
  readonly collectionId: string;
  readonly collectionAmount: Prisma.Decimal;
  readonly collectionDate: Date;
  readonly dispositionTotalAmount: Prisma.Decimal;
  readonly dispositionPostedAt: Date;
  readonly totalCollected: string;
  readonly clientNetAmount: string;
  readonly lines: readonly DisclosureLineSnapshotV1[];
  readonly fingerprint: string;
}

/** Tenant and canonical parent-bound source verification (§13); no ID-only authorization. */
export async function loadAuthorisedDisclosureSource(
  tx: DisclosureSourceReadClient,
  input: AuthorisedDisclosureSourceInput,
): Promise<AuthorisedDisclosureSource> {
  // Case: tenant-scoped.
  const kase = await tx.case.findFirst({
    where: { id: input.caseId, tenantId: input.tenantId },
    select: { id: true },
  });
  if (!kase) throw new ClientFinancialDisclosureError('DISCLOSURE_TENANT_MISMATCH');

  // CaseClient: case-scoped (tabloda tenantId kolonu YOKTUR — §37.3).
  const caseClient = await tx.caseClient.findFirst({
    where: { id: input.caseClientId, caseId: input.caseId },
    select: { id: true, clientId: true, client: { select: { tenantId: true } } },
  });
  if (!caseClient) {
    throw new ClientFinancialDisclosureError('DISCLOSURE_CASE_CLIENT_MISMATCH');
  }
  // Client tenant'ı input tenant'ı ile aynı olmalı — CaseClient tenant güvencesi vermez.
  if (caseClient.client.tenantId !== input.tenantId) {
    throw new ClientFinancialDisclosureError('DISCLOSURE_TENANT_MISMATCH');
  }

  // Disposition: tenant + case scoped.
  const disposition = await tx.collectionDisposition.findFirst({
    where: {
      id: input.collectionDispositionId,
      tenantId: input.tenantId,
      caseId: input.caseId,
    },
    select: {
      id: true,
      status: true,
      beneficiaryScope: true,
      caseClientId: true,
      collectionId: true,
      totalAmount: true,
      currency: true,
      postedAt: true,
      lines: {
        select: { id: true, type: true, amount: true },
      },
    },
  });
  if (!disposition) {
    throw new ClientFinancialDisclosureError('DISCLOSURE_SOURCE_NOT_FOUND');
  }
  // §35.4: yalnız POSTED dispozisyon disclosure üretebilir.
  if (disposition.status !== CollectionDispositionStatus.POSTED || disposition.postedAt === null) {
    throw new ClientFinancialDisclosureError('DISCLOSURE_SOURCE_STATE_INVALID');
  }
  // §35.3: V1 yalnız SINGLE_CASE_CLIENT; cluster fail-closed reddedilir.
  if (
    disposition.beneficiaryScope !== CollectionDispositionBeneficiaryScope.SINGLE_CASE_CLIENT
  ) {
    throw new ClientFinancialDisclosureError('DISCLOSURE_SOURCE_SCOPE_MISMATCH');
  }
  // Dispozisyonun alacaklısı, disclosure'ın canonical client owner'ı ile aynı olmalı.
  if (disposition.caseClientId !== input.caseClientId) {
    throw new ClientFinancialDisclosureError('DISCLOSURE_CASE_CLIENT_MISMATCH');
  }

  // Collection: tenant + case scoped, CONFIRMED (§35.4).
  const collection = await tx.collection.findFirst({
    where: { id: disposition.collectionId, tenantId: input.tenantId, caseId: input.caseId },
    select: { id: true, status: true, amount: true, currency: true, date: true },
  });
  if (!collection) throw new ClientFinancialDisclosureError('DISCLOSURE_SOURCE_NOT_FOUND');
  if (collection.status !== CollectionStatus.CONFIRMED) {
    throw new ClientFinancialDisclosureError('DISCLOSURE_SOURCE_STATE_INVALID');
  }
  // Tek disclosure tek para birimi taşır; cross-currency agregasyon YOK (§35.16).
  if (collection.currency !== disposition.currency) {
    throw new ClientFinancialDisclosureError('DISCLOSURE_SOURCE_STATE_INVALID');
  }

  const lines = canonicalDisclosureLines(
    disposition.lines.map((line) => ({
      type: line.type,
      amount: line.amount,
      sourceDispositionLineId: line.id,
    })),
  );

  const totalCollected = canonicalMoney(
    lines.reduce((acc, line) => acc.add(new Prisma.Decimal(line.amount)), new Prisma.Decimal(0)),
  );
  const clientPayable = lines.filter((line) => line.type === 'CLIENT_PAYABLE');
  if (clientPayable.length !== 1) {
    throw new ClientFinancialDisclosureError('DISCLOSURE_RECONCILIATION_MISMATCH');
  }
  const clientNetAmount = canonicalMoney(clientPayable[0].amount);

  const fingerprint = disclosureSourceFingerprint(
    buildDisclosureSourceFingerprintPayload({
      tenantId: input.tenantId,
      caseId: input.caseId,
      caseClientId: input.caseClientId,
      clientId: caseClient.clientId,
      dispositionId: disposition.id,
      dispositionStatus: disposition.status,
      dispositionBeneficiaryScope: disposition.beneficiaryScope,
      dispositionTotalAmount: disposition.totalAmount,
      dispositionCurrency: disposition.currency,
      dispositionPostedAt: disposition.postedAt,
      collectionId: collection.id,
      collectionStatus: collection.status,
      collectionAmount: collection.amount,
      collectionCurrency: collection.currency,
      collectionDate: collection.date,
      lines,
    }),
  );

  return {
    clientId: caseClient.clientId,
    currency: disposition.currency,
    collectionId: collection.id,
    collectionAmount: collection.amount,
    collectionDate: collection.date,
    dispositionTotalAmount: disposition.totalAmount,
    dispositionPostedAt: disposition.postedAt,
    totalCollected,
    clientNetAmount,
    lines,
    fingerprint,
  };
}

/** `CURRENT`: kayıtlı parmak izi işlem anındaki kaynakla aynı. `CHANGED`: kaynak artık bu sürümü taşımıyor. */
export type DisclosureSourceState = 'CURRENT' | 'CHANGED';

export type DisclosureSourceStateReadClient = DisclosureSourceReadClient &
  Pick<PrismaClient, 'clientFinancialDisclosureVersion'>;

/**
 * Sürümün dayandığı kaynağı işlem anında yeniden okur ve kayıtlı `sourceFingerprint` ile karşılaştırır.
 *
 * Cagrildigi yerler:
 * - verifyPersistedDisclosureSnapshot({ requireCurrentSource: true }) -> ofis / içerik onayı tamamlama kapıları.
 * - ClientFinancialDisclosurePublicationService.assertSourceCurrent() -> gönderim başlatma, sahiplenme,
 *   yeniden deneme ve yayın tamamlama kapıları.
 * - ClientFinancialDisclosureOfficeService.getDetail() -> okuma anında türetilen ofis uyarısı (tercih 5).
 *
 * `CHANGED` YALNIZ kaynağın kendisinden doğan tipli ret (`ClientFinancialDisclosureError`: dağıtım POSTED
 * değil, tahsilat CONFIRMED değil, kalem / kapsam / sahiplik tutmuyor) ya da parmak izi farkı için döner.
 * Bağlantı ve programlama hataları YUTULMAZ, aynen fırlatılır — altyapı hatası "kaynak değişti" diye gösterilmez.
 * Kiracı süzgeci hem sürümde hem kök kayıtta zorunludur; kiracı dışı sürüm kimliği "bulunamadı" ile aynı sonucu alır.
 */
export async function evaluateDisclosureSourceState(
  client: DisclosureSourceStateReadClient,
  input: { readonly tenantId: string; readonly disclosureVersionId: string },
): Promise<DisclosureSourceState> {
  const version = await client.clientFinancialDisclosureVersion.findFirst({
    where: {
      id: input.disclosureVersionId,
      tenantId: input.tenantId,
      disclosure: { tenantId: input.tenantId },
    },
    select: {
      sourceFingerprint: true,
      disclosure: {
        select: { caseId: true, caseClientId: true, collectionDispositionId: true },
      },
    },
  });
  if (!version) throw new ClientFinancialDisclosureError('DISCLOSURE_SOURCE_NOT_FOUND');

  let current: AuthorisedDisclosureSource;
  try {
    current = await loadAuthorisedDisclosureSource(client, {
      tenantId: input.tenantId,
      caseId: version.disclosure.caseId,
      caseClientId: version.disclosure.caseClientId,
      collectionDispositionId: version.disclosure.collectionDispositionId,
    });
  } catch (error) {
    if (error instanceof ClientFinancialDisclosureError) return 'CHANGED';
    throw error;
  }
  return current.fingerprint === version.sourceFingerprint ? 'CURRENT' : 'CHANGED';
}
