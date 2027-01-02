import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ClaimItemStatus, Prisma } from '@prisma/client';
import { readCaseInterestTypeSource } from '../../../common/case-interest-type-source';
import { isDeepStrictEqual } from 'node:util';
import { PrismaService } from '../../../prisma/prisma.service';
import { rateIdsOf, type EngineAccount } from '../engine-account/engine-account';
import { loadEngineAccount } from '../engine-account/load-engine-account';
import { CaseBalanceService } from '../orchestration/case-balance.service';
import { readPolicyHoldClaimItemIds } from '../orchestration/claim-formation-policy-hold.reader';
import { isInstrumentCommission, isUnclearCommission } from '../orchestration/negotiable-instrument-rules';
import { RATE_ROW_SELECT } from '../rates/rate-schedule-reader';
import { diffEngineAccounts, type EngineAccountAmountDiff } from './engine-account-diff';

export interface RecordCalculationInput {
  tenantId: string;
  caseId: string;
  /** Hesap günü (YYYY-MM-DD). */
  hesapGunu: string;
  /** Hesabı isteyen iş, ör. `TAKIP_TALEBI`. */
  amac: string;
  /** Üretilen belgenin ya da raporun kimliği. */
  referansId?: string;
  actorUserId?: string;
  /** Takip talebine basılan istek (`{ istek: FilingRequest }`); girdide `talep` adıyla durur, bugünkü hesapla farkta aranmaz. */
  talep?: object;
  /** Yalnız bir borçlunun borcunu basan belgede seçilen borçlu ve basılan tutarlar; girdide `belge` adıyla durur, farkta aranmaz. */
  belge?: object;
}

export interface CalculationDiffReport {
  kayitId: string;
  dosyaId: string;
  hesapGunu: string;
  kayitZamani: string;
  /** Sonuç tutarı ya da hesabın durumu değişti mi? */
  sonucDegisti: boolean;
  eskiDurum: EngineAccount['durum'];
  yeniDurum: EngineAccount['durum'];
  tutarFarklari: EngineAccountAmountDiff[];
  /** Kayıttan sonra değişen girdi bölümleri (`dosya`, `alacaklar`, `odemeler`, `tahsilatlar`, `bekletilenTahsilatlar`, `kesinlesmeler`, `cekSenetKayitlari`, `politikaBekletmeleri`). */
  degisenGirdiler: string[];
  oranSatirlariDegisti: boolean;
  surumler: Array<{ ad: 'motor' | 'kural' | 'oranTablosu'; eski: string | null; yeni: string | null }>;
  yeniGerekceler: string[];
}

type Reader = Prisma.TransactionClient;
type Snapshot = { input: Record<string, unknown>; rateRows: Array<Record<string, unknown>>; account: EngineAccount };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Aynı girdi mi? Kayıtta bulunmayan ve bugün boş olan alan (sonradan eklenen sütun) fark değildir; dolu ise farktır. */
function sameInput(stored: unknown, current: unknown): boolean {
  if (Array.isArray(stored) && Array.isArray(current)) return stored.length === current.length && stored.every((row, index) => sameInput(row, current[index]));
  if (!isObject(stored) || !isObject(current)) return isDeepStrictEqual(stored, current);
  return [...new Set([...Object.keys(stored), ...Object.keys(current)])].every((key) =>
    key in stored ? sameInput(stored[key], current[key]) : current[key] === null,
  );
}

/** Kalemin ek bilgisinden yalnız hesabın okuduğu alanlar; serbest metin değiştirilemeyen kayda girmez. */
function engineMetadata(metadata: unknown): Record<string, unknown> | null {
  if (!isObject(metadata)) return null;
  const { taxParentCategory } = metadata;
  const finality = isObject(metadata.ilam) ? metadata.ilam.kesinlesmeTarihi : null;
  const finalityDay = typeof finality === 'string' ? /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?/.exec(finality)?.[0] : undefined;
  const kept = {
    ...(['COST', 'ANCILLARY', 'PRINCIPAL', 'INTEREST'].includes(taxParentCategory as string) ? { taxParentCategory } : {}),
    ...(finality == null || finality === '' ? {} : { ilam: { kesinlesmeTarihi: finalityDay ?? 'GECERSIZ_GUN' } }),
  };
  return Object.keys(kept).length > 0 ? kept : null;
}

const plain = <T>(value: unknown): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * Belge ya da rapor üretilirken faiz hesabını girdisi, oran satırları, dönemleri, sürümleri ve sonucuyla saklar (K-14).
 * Kayıt yalnız eklenir; veritabanı değiştirmeyi ve silmeyi reddeder. Eski kayıt yeniden hesaplanmaz; bugünkü hesapla farkı
 * `compareWithCurrent` yazmadan gösterir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - InterestEngineController: GET /interest-engine/records, /records/:id, /records/:id/diff
 * - record(): keepDocumentCalculation() → takip talebi, ödeme / icra emri, müzekkereler ve kayıtlı şablonlar
 * </remarks>
 */
@Injectable()
export class CalculationRecordService {
  constructor(private readonly prisma: PrismaService, private readonly caseBalance: CaseBalanceService) {}

  /** Hesabı yapar ve saklar. `tx` verilirse kayıt belgeyle aynı transaction'da yazılır. */
  async record(request: RecordCalculationInput, tx?: Reader) {
    const run = async (db: Reader) => {
      const { input, rateRows, account } = await this.snapshot(db, request.tenantId, request.caseId, request.hesapGunu);
      return db.interestCalculationRecord.create({
        data: {
          tenantId: request.tenantId,
          caseId: request.caseId,
          calculationDate: new Date(`${request.hesapGunu}T00:00:00.000Z`),
          purpose: request.amac,
          referenceId: request.referansId,
          status: account.durum,
          engineVersion: account.motorSurumu,
          ruleVersion: account.kuralSurumu,
          rateTableVersion: account.oranTablosuSurumu,
          input: { ...input, ...(request.talep ? { talep: request.talep } : {}), ...(request.belge ? { belge: request.belge } : {}) } as Prisma.InputJsonObject,
          rateRows: rateRows as Prisma.InputJsonArray,
          result: plain<Prisma.InputJsonObject>(account),
          createdById: request.actorUserId,
        },
      });
    };
    return tx ? run(tx) : this.consistentRead(run);
  }

  async get(tenantId: string, id: string) {
    return this.prisma.interestCalculationRecord.findFirst({ where: { id, tenantId } });
  }

  async listForCase(tenantId: string, caseId: string) {
    return this.prisma.interestCalculationRecord.findMany({
      where: { tenantId, caseId },
      select: {
        id: true, caseId: true, calculationDate: true, purpose: true, referenceId: true, status: true, engineVersion: true, ruleVersion: true,
        rateTableVersion: true, createdById: true, createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  /** Kayıttaki hesap gününü bugünkü veri ve kuralla yeniden hesaplayıp farkı döndürür. Hiçbir şey yazmaz. */
  async compareWithCurrent(tenantId: string, id: string): Promise<CalculationDiffReport> {
    const stored = await this.get(tenantId, id);
    if (!stored) throw new NotFoundException('Hesap kaydı bulunamadı');
    const hesapGunu = stored.calculationDate.toISOString().slice(0, 10);
    const now = await this.consistentRead((db) => this.snapshot(db, tenantId, stored.caseId, hesapGunu));
    const before = stored.result as unknown as EngineAccount;
    const input = stored.input as Record<string, unknown>;
    const tutarFarklari = diffEngineAccounts(before, now.account);
    const surumler: CalculationDiffReport['surumler'] = [
      { ad: 'motor', eski: stored.engineVersion, yeni: now.account.motorSurumu },
      { ad: 'kural', eski: stored.ruleVersion, yeni: now.account.kuralSurumu },
      { ad: 'oranTablosu', eski: stored.rateTableVersion, yeni: now.account.oranTablosuSurumu },
    ];
    return {
      kayitId: stored.id,
      dosyaId: stored.caseId,
      hesapGunu,
      kayitZamani: stored.createdAt.toISOString(),
      sonucDegisti: tutarFarklari.length > 0 || before.durum !== now.account.durum,
      eskiDurum: before.durum,
      yeniDurum: now.account.durum,
      tutarFarklari,
      degisenGirdiler: Object.keys(now.input).filter((key) => !sameInput(input[key], now.input[key])),
      oranSatirlariDegisti: !isDeepStrictEqual(stored.rateRows, now.rateRows),
      surumler: surumler.filter((row) => row.eski !== row.yeni),
      yeniGerekceler: [...now.account.gerekceler, ...now.account.paraBirimleri.flatMap((row) => row.gerekceler)],
    };
  }

  private consistentRead<T>(run: (db: Reader) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(run, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 15_000, timeout: 30_000 });
  }

  /** Hesabın girdisi, kullanılan oran satırları ve sonucu; hepsi aynı okuma anından. */
  private async snapshot(db: Reader, tenantId: string, caseId: string, hesapGunu: string): Promise<Snapshot> {
    const caseRow = await db.case.findFirst({
      where: { id: caseId, tenantId },
      select: {
        currency: true, caseDate: true, interestType: true, interestStartDate: true, fxClaimForm: true, exchangeDate: true, fxRateType: true,
        fxRate: true, fxRateSource: true, fxTlEquivalent: true, type: true, subCategory: true, metadata: true,
      },
    });
    if (!caseRow) throw new NotFoundException('Takip bulunamadı');
    const { metadata, ...caseFields } = caseRow;
    const dosya = { ...caseFields, faizTuruKaynagi: readCaseInterestTypeSource(metadata) };
    const balance = await this.caseBalance.computeCaseBalance(tenantId, caseId, hesapGunu, db);
    const account = await loadEngineAccount(db, { tenantId, caseId, balance });
    // Alacağın bütün alanları saklanır (yeni faiz alanı eklenince kayıt eksik kalmasın); kullanıcının serbest metinleri (açıklama,
    // referans, faizsizlik gerekçesi, ek bilgi) ve kayıt zamanları dışarıda. Hesabı etkileyen yönleri ayrı işaretle durur.
    // İptal edilmiş takip öncesi faiz kaydı da girdidir: o dönemin yeniden hesaplanmamasını belirler.
    const items = await db.claimItem.findMany({ where: { caseId, tenantId, OR: [{ status: { not: ClaimItemStatus.CANCELLED } }, { itemType: { in: ['INTEREST', 'PRE_INTEREST'] } }] }, orderBy: { id: 'asc' } });
    const alacaklar = items.map(({ description, referenceNo: _r, noInterestReason, metadata: itemMetadata, createdAt: _c, updatedAt: _u, ...item }) => ({
      ...item,
      metadata: engineMetadata(itemMetadata),
      faizsizlikGerekcesiYazili: noInterestReason ? true : null,
      kambiyoKomisyonu: isInstrumentCommission({ itemType: item.itemType, description, commissionBasis: item.commissionBasis }) ? true : null,
      kambiyoKomisyonuBelirsiz: isUnclearCommission({ itemType: item.itemType, description, commissionBasis: item.commissionBasis }) ? true : null,
    }));
    const odemeler = await db.ledgerEntry.findMany({
      where: { caseId, tenantId, entryType: { in: ['PAYMENT', 'REVERSAL'] }, status: 'CONFIRMED' },
      select: { id: true, entryType: true, amount: true, currency: true, entryDate: true, effectiveDate: true, sourceType: true, reversesLedgerEntryId: true },
      orderBy: { id: 'asc' },
    });
    const tahsilatlar = await db.collection.findMany({
      where: { caseId, tenantId },
      select: { id: true, amount: true, currency: true, date: true, type: true, status: true },
      orderBy: { id: 'asc' },
    });
    // S7-A, S52-A: kurla borca sayılan ödemelerin dayanağı; yoksa yazılmaz (eski kayıtların özeti değişmez)
    // Kısıtlı rol kur kaydını okuyamaz: tablo yalnız çevrilmiş ödeme varsa okunur, öteki dosyaların kaydı etkilenmez
    const cevrilenVar = [[odemeler, tahsilatlar], [tahsilatlar, odemeler]].some(([a, b]) => a.some((row) => row.currency !== 'TRY') && b.some((row) => row.currency === 'TRY'));
    const odemeKurlari = !cevrilenVar ? [] : (await db.collectionFxConversion.findMany({
      where: { caseId, tenantId },
      select: {
        collectionId: true, ledgerEntryId: true, paymentDate: true, paymentAmount: true, paymentCurrency: true, debtCurrency: true, debtAmount: true,
        rateType: true, rate: true, rateDate: true, rateSource: true, rateBasis: true, noRateOnPaymentDay: true, allocatedAmount: true, remainderAmount: true, reversedAt: true,
      },
      orderBy: { id: 'asc' },
    })).map(({ rateBasis, ...row }) => (rateBasis === null ? row : { ...row, rateBasis }));
    const kesinlesmeler = await db.caseJudgment.findMany({
      where: { caseId, tenantId, isFinalized: true },
      select: { id: true, finalizationDate: true },
      orderBy: { id: 'asc' },
    });
    const cekSenetKayitlari = await db.caseInstrument.findMany({
      where: { caseId, tenantId, id: { in: items.flatMap((item) => (item.instrumentId ? [item.instrumentId] : [])) } },
      select: { id: true, instrumentType: true, maturityDate: true, presentmentDate: true, presentmentDateSource: true },
      orderBy: { id: 'asc' },
    });
    const politikaBekletmeleri = [...(await readPolicyHoldClaimItemIds(db, tenantId, caseId))].sort();
    const bekletilenTahsilatlar = (balance.allocationHolds ?? []).map(({ collectionId, amount, currency }) => ({ collectionId, amount, currency }));
    const usedRateIds = balance.currencyResults.flatMap((row) => row.result?.segments.flatMap(rateIdsOf) ?? []);
    const periods = account.paraBirimleri.flatMap((row) => row.donemler);
    const rateRows = await db.rateSchedule.findMany({
      where: { id: { in: [...new Set(usedRateIds)] }, tenant: { tenantId } },
      select: RATE_ROW_SELECT,
      orderBy: { id: 'asc' },
    });
    // Motorun kullandığı oran ile saklanacak satır aynı olmalı; değilse kayıt yanlış kanıt olur.
    const rateOf = new Map(rateRows.map((row) => [row.id, Number(row.annualRate) * 100]));
    if (periods.some((row) => row.oranSatirlari.some(({ id }) => Math.abs((rateOf.get(id) ?? NaN) - row.oranYuzde) > 1e-6))) {
      throw new ConflictException('Oran tablosu hesap sırasında değişti; hesabı yeniden isteyin.');
    }
    return { input: plain({ dosya, alacaklar, odemeler, tahsilatlar, ...(odemeKurlari.length > 0 ? { odemeKurlari } : {}), bekletilenTahsilatlar, kesinlesmeler, cekSenetKayitlari, politikaBekletmeleri }), rateRows: plain(rateRows), account };
  }
}
