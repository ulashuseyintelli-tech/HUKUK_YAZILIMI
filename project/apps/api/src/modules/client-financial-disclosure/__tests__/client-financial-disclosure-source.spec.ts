/** @jest-environment node */
import { Prisma } from '@prisma/client';
import {
  buildDisclosureSnapshotPayload,
  canonicalDisclosureLines,
  disclosureSnapshotHash,
} from '../client-financial-disclosure-canonical';
import { ClientFinancialDisclosureError } from '../client-financial-disclosure.contract';
import {
  evaluateDisclosureSourceState,
  loadAuthorisedDisclosureSource,
} from '../client-financial-disclosure-source';
import { verifyPersistedDisclosureSnapshot } from '../client-financial-disclosure-writer.service';

/**
 * F09 R03 PR-1 — güncel kaynak kapısının SAF (DB'siz) sınırları. Kapının gerçek davranışı
 * `client-financial-disclosure-source-gate.http.db-gated.integration.spec.ts` içinde gerçek PostgreSQL ile
 * kanıtlanır; burada yalnız fail-closed sınırlar kilitlenir: kiracı süzgeci, yalnız kaynaktan doğan ret
 * "değişti" sayılır, altyapı hatası yutulmaz, seçenek verilmeyen bütünlük doğrulaması kaynağa dokunmaz.
 * Bütün değerler sentetiktir.
 */
describe('F09 R03 PR-1 — güncel kaynak okuması (saf sınırlar)', () => {
  const T = 't-src';
  const K = 'case-src';
  const CC = 'cc-src';
  const CL = 'cl-src';
  const DISP = 'disp-src';
  const COL = 'col-src';
  const V = 'ver-src';
  const scope = { tenantId: T, caseId: K, caseClientId: CC, collectionDispositionId: DISP };

  type Over = {
    dispositionStatus?: string;
    collectionStatus?: string;
    payable?: string;
    kase?: { id: string } | null;
    clientTenant?: string;
  };

  const sourceDb = (over: Over = {}) => ({
    case: { findFirst: jest.fn().mockResolvedValue(over.kase === undefined ? { id: K } : over.kase) },
    caseClient: {
      findFirst: jest.fn().mockResolvedValue({ id: CC, clientId: CL, client: { tenantId: over.clientTenant ?? T } }),
    },
    collectionDisposition: {
      findFirst: jest.fn().mockResolvedValue({
        id: DISP,
        status: over.dispositionStatus ?? 'POSTED',
        beneficiaryScope: 'SINGLE_CASE_CLIENT',
        caseClientId: CC,
        collectionId: COL,
        totalAmount: new Prisma.Decimal('400.00'),
        currency: 'TRY',
        postedAt: new Date('2026-03-02T10:00:00.000Z'),
        lines: [
          { id: 'line-a', type: 'CLIENT_PAYABLE', amount: new Prisma.Decimal(over.payable ?? '300.00') },
          { id: 'line-b', type: 'CONTRACTUAL_FEE_WITHHELD', amount: new Prisma.Decimal('100.00') },
        ],
      }),
    },
    collection: {
      findFirst: jest.fn().mockResolvedValue({
        id: COL,
        status: over.collectionStatus ?? 'CONFIRMED',
        amount: new Prisma.Decimal('400.00'),
        currency: 'TRY',
        date: new Date('2026-03-01T09:30:00.000Z'),
      }),
    },
  });

  const withVersion = (db: ReturnType<typeof sourceDb>, row: unknown) => ({
    ...db,
    clientFinancialDisclosureVersion: { findFirst: jest.fn().mockResolvedValue(row) },
  });

  const versionRow = (sourceFingerprint: string) => ({
    sourceFingerprint,
    disclosure: { caseId: K, caseClientId: CC, collectionDispositionId: DISP },
  });

  const currentFingerprint = async () =>
    (await loadAuthorisedDisclosureSource(sourceDb() as never, scope)).fingerprint;

  it('kaynak okuması her sorguda kiracı ve dosya kapsamını taşır', async () => {
    const db = sourceDb();
    await loadAuthorisedDisclosureSource(db as never, scope);
    expect(db.case.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: K, tenantId: T } }));
    expect(db.collectionDisposition.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: DISP, tenantId: T, caseId: K } }),
    );
    expect(db.collection.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: COL, tenantId: T, caseId: K } }),
    );
  });

  it('parmak izi tutuyorsa CURRENT; sürüm kiracı süzgeciyle (sürüm + kök kayıt) okunur', async () => {
    const db = withVersion(sourceDb(), versionRow(await currentFingerprint()));
    await expect(evaluateDisclosureSourceState(db as never, { tenantId: T, disclosureVersionId: V })).resolves.toBe('CURRENT');
    expect(db.clientFinancialDisclosureVersion.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: V, tenantId: T, disclosure: { tenantId: T } } }),
    );
  });

  it.each<[string, Over]>([
    ['tahsilat CONFIRMED değil', { collectionStatus: 'CANCELLED' }],
    ['tahsilat iade edilmiş', { collectionStatus: 'REFUNDED' }],
    ['dağıtım POSTED değil', { dispositionStatus: 'REVERSED' }],
    ['kalem tutarı değişmiş (durumlar aynı)', { payable: '250.00' }],
    ['dosya kiracıda bulunmuyor', { kase: null }],
    ['müvekkil başka kiracıda', { clientTenant: 't-other' }],
  ])('kaynaktan doğan fark CHANGED döner: %s', async (_label, over) => {
    const db = withVersion(sourceDb(over), versionRow(await currentFingerprint()));
    await expect(evaluateDisclosureSourceState(db as never, { tenantId: T, disclosureVersionId: V })).resolves.toBe('CHANGED');
  });

  it('altyapı hatası "kaynak değişti" sayılmaz, aynen fırlatılır', async () => {
    const broken = sourceDb();
    broken.collection.findFirst.mockRejectedValue(new Error('synthetic connection failure'));
    const db = withVersion(broken, versionRow(await currentFingerprint()));
    await expect(evaluateDisclosureSourceState(db as never, { tenantId: T, disclosureVersionId: V }))
      .rejects.toThrow('synthetic connection failure');
  });

  it('kiracıda bulunmayan sürüm CHANGED / CURRENT üretmez; tipli hata verir ve kaynak okunmaz', async () => {
    const db = withVersion(sourceDb(), null);
    await expect(evaluateDisclosureSourceState(db as never, { tenantId: T, disclosureVersionId: V }))
      .rejects.toBeInstanceOf(ClientFinancialDisclosureError);
    expect(db.case.findFirst).not.toHaveBeenCalled();
  });

  describe('verifyPersistedDisclosureSnapshot — kaynak seçeneği', () => {
    const lines = [
      { type: 'CLIENT_PAYABLE', amount: new Prisma.Decimal('300.00'), sourceDispositionLineId: 'line-a' },
      { type: 'CONTRACTUAL_FEE_WITHHELD', amount: new Prisma.Decimal('100.00'), sourceDispositionLineId: 'line-b' },
    ];
    const snapshotRow = (fingerprint: string, tamper = false) => {
      const base = {
        id: V,
        version: 1,
        currency: 'TRY',
        sourceCollectionId: COL,
        sourceCollectionAmount: new Prisma.Decimal('400.00'),
        sourceCollectionDate: new Date('2026-03-01T09:30:00.000Z'),
        dispositionTotalAmount: new Prisma.Decimal('400.00'),
        dispositionPostedAt: new Date('2026-03-02T10:00:00.000Z'),
        totalCollected: new Prisma.Decimal('400.00'),
        clientNetAmount: new Prisma.Decimal('300.00'),
        disclosure: { caseId: K, caseClientId: CC, collectionDispositionId: DISP, caseClient: { clientId: CL } },
        lines,
      };
      const snapshotHash = disclosureSnapshotHash(buildDisclosureSnapshotPayload({
        tenantId: T, caseId: K, caseClientId: CC, clientId: CL, collectionDispositionId: DISP, version: 1, currency: 'TRY',
        sourceCollectionId: COL, sourceCollectionAmount: base.sourceCollectionAmount, sourceCollectionDate: base.sourceCollectionDate,
        dispositionTotalAmount: base.dispositionTotalAmount, dispositionPostedAt: base.dispositionPostedAt,
        totalCollected: base.totalCollected, clientNetAmount: base.clientNetAmount, lines: canonicalDisclosureLines(lines),
      }));
      return { ...base, snapshotHash: tamper ? '0'.repeat(64) : snapshotHash, sourceFingerprint: fingerprint };
    };
    const client = (over: Over, row: ReturnType<typeof snapshotRow>) => withVersion(sourceDb(over), row);

    it('seçenek verilmezse kaynak tablolarına dokunulmaz ve sonuç eski sözleşmedeki gibidir', async () => {
      const db = client({ collectionStatus: 'CANCELLED' }, snapshotRow(await currentFingerprint()));
      const result = await verifyPersistedDisclosureSnapshot(db as never, { tenantId: T, versionId: V });
      expect(result.verdict).toBe('MATCH');
      expect(db.clientFinancialDisclosureVersion.findFirst).toHaveBeenCalledTimes(1);
      expect(db.case.findFirst).not.toHaveBeenCalled();
      expect(db.collection.findFirst).not.toHaveBeenCalled();
    });

    it('seçenekle: anlık görüntü ve kaynak tutuyorsa MATCH', async () => {
      const db = client({}, snapshotRow(await currentFingerprint()));
      const result = await verifyPersistedDisclosureSnapshot(db as never, { tenantId: T, versionId: V, requireCurrentSource: true });
      expect(result.verdict).toBe('MATCH');
      expect(db.collection.findFirst).toHaveBeenCalledTimes(1);
    });

    it('seçenekle: anlık görüntü tutuyor, tahsilat iptal → SOURCE_CHANGED', async () => {
      const db = client({ collectionStatus: 'CANCELLED' }, snapshotRow(await currentFingerprint()));
      const result = await verifyPersistedDisclosureSnapshot(db as never, { tenantId: T, versionId: V, requireCurrentSource: true });
      expect(result.verdict).toBe('SOURCE_CHANGED');
    });

    it('seçenekle: anlık görüntü bozuksa öncelik MISMATCH kalır ve kaynak okunmaz', async () => {
      const db = client({ collectionStatus: 'CANCELLED' }, snapshotRow(await currentFingerprint(), true));
      const result = await verifyPersistedDisclosureSnapshot(db as never, { tenantId: T, versionId: V, requireCurrentSource: true });
      expect(result.verdict).toBe('MISMATCH');
      expect(db.case.findFirst).not.toHaveBeenCalled();
    });
  });
});
