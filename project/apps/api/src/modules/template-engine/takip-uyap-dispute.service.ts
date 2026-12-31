import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DueCanonicalViewUnsafeError, overlayDuesWithCanonicalItems } from '../case/due-canonical-overlay';
import { exportInterestLines, UYAP_MAPPED_INTEREST_TYPES } from '../uyap-export/uyap-case-mapper.service';
import { exportedClaims } from '../uyap-export/uyap-export-claim-rows';
import { filingDayOf } from '../interest-engine/orchestration/claim-item-input';
import { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import { findCaseOutputBlock } from './case-output-boundary';
import { filingInterestStartOf } from './filing-claims';
import {
  amountLabel, compareInterestClaims, dueLines, hasItemDemands, interestDifferenceMessage, isMissingCodeOnly, undecidableReason, writtenXmlLines, type InterestDifference, type TakipTalebiInterestClaim, type UyapInterestLine,
} from './takip-talebi-interest-parity';
import { isTemplateEligibleClaimItem } from './template-case-classification';
import { exportNeedsInstrumentData } from './uyap-instrument-gate';
import { withScheduleRates } from './uyap-line-rates';

/**
 * Takip talebi ile UYAP dosyası farklıysa ikisi de durur; aynı alacağı yazan ödeme ve icra emri de birlikte durur (soru 12-A); belge ancak fark giderilmiş VE avukat gerekçeli karar yazmışsa açılır.
 * Karar tek başına farklı belgeyi açmaz (owner kararı 27.12.2026, soru 23-A).
 *
 * Tespit, karar ve kapanış denetim kaydına yalnız eklenir; satır değişmez, tutar ya da faiz düzeltilmez. Aynı dosyada durum
 * değişikliği danışma kilidiyle sıraya girer.
 */
export const DISPUTE_DIFFERENCE_CODE = 'TAKIP_UYAP_FARKI';
export const DISPUTE_DECISION_PENDING_CODE = 'TAKIP_UYAP_KARAR_BEKLIYOR';
export const DISPUTE_ACTION_PREFIX = 'TAKIP_UYAP_FARKI_';
const DETECTED = `${DISPUTE_ACTION_PREFIX}TESPIT`;
const DECIDED = `${DISPUTE_ACTION_PREFIX}KARAR`;
const RESOLVED = `${DISPUTE_ACTION_PREFIX}GIDERILDI`;
export const DISPUTE_REASON_MIN = 10;

const DECISION_PENDING_MESSAGE =
  'Bu dosyada takip talebi ile UYAP dosyası farklıydı. Fark giderilmiş ama avukat kararı yazılmamış; karar yazılana kadar ikisi de, ödeme ve icra emri de oluşturulmaz. ' +
  'Avukat, dosya sayfasındaki "Takip talebi ve UYAP farkı" bölümünde gerekçesini yazmalıdır.';

export const DISPUTE_CHOICES = ['TAKIP_TALEBI_DOGRU', 'UYAP_DOGRU', 'IKISI_DE_DUZELTILECEK'] as const;
export type DisputeChoice = (typeof DISPUTE_CHOICES)[number];

export interface DisputeDecision {
  readonly karar: DisputeChoice;
  readonly gerekce: string;
  readonly kararVeren: string | null;
  readonly tarih: string;
}
interface OpenDispute {
  readonly farklar: InterestDifference[];
  readonly karar: DisputeDecision | null;
}
export type DisputeState = 'FARK_YOK' | 'FARK_VAR' | 'KARAR_BEKLIYOR';
type Db = Prisma.TransactionClient | PrismaService;

const keyOf = (d: InterestDifference) => JSON.stringify([d.alan, d.takipTalebi, d.uyap]);
/** Görülen farkın imzası: karar, ekrandaki farkla kayıttaki fark aynıysa yazılır. */
export const disputeSignature = (farklar: readonly InterestDifference[]): string => farklar.map(keyOf).sort().join('|');
const covers = (known: readonly InterestDifference[], current: readonly InterestDifference[]) => {
  const keys = new Set(known.map(keyOf));
  return current.every((d) => keys.has(keyOf(d)));
};

@Injectable()
export class TakipUyapDisputeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly rates: RateProviderService,
  ) {}

  /**
   * Dosyanın UYAP yollarına (dışa aktarım ve UYAP XML) yazılacak satırların takip talebinden farkları. O yol bu dosyada zaten
   * çıktı veremiyorsa (ilam, kira, kambiyo senedi verisi, onaylı kalemle uyuşmayan kayıt) karşılaştırılacak belge yoktur.
   */
  async differences(caseId: string, tenantId: string, claim: TakipTalebiInterestClaim): Promise<InterestDifference[]> {
    return (await this.compare(caseId, tenantId, claim)).farklar;
  }

  /** `eksik`: bir UYAP yolu bu dosyada çıktı veremediği için karşılaştırılamadı; farkın görünmemesi giderildiği anlamına gelmez. */
  private async compare(caseId: string, tenantId: string, claim: TakipTalebiInterestClaim): Promise<{ farklar: InterestDifference[]; eksik: boolean }> {
    const row = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true, caseDate: true, startDate: true, type: true, subType: true, proceedingType: true, currency: true, principalAmount: true, interestType: true, interestRate: true, claimItems: true, dues: true, caseInstruments: { select: { id: true } } },
    });
    if (!row || (await findCaseOutputBlock(this.prisma, caseId, tenantId))) return { farklar: [], eksik: true };

    const found: InterestDifference[] = [];
    const withRates = (lines: UyapInterestLine[]) => withScheduleRates(this.rates, tenantId, filingDayOf(row.caseDate ?? row.startDate), claim.onTlEquivalent ? lines.map((line) => ({ ...line, currency: 'TRY' })) : lines)
        .then((rated) => rated.map((line, index) => ({ ...line, currency: lines[index].currency })));
    let eksik = exportNeedsInstrumentData(row);
    if (!eksik) {
      const { lines, durdu } = this.exportLines(row);
      eksik = durdu;
      if (lines.length > 0) found.push(...compareInterestClaims(claim, await withRates(lines), UYAP_MAPPED_INTEREST_TYPES));
      // Nafaka satırı alacak kalemi olmadığından talebe girmez; toplam farkı bunu tek başına anlatmaz
      if (found.length > 0 && row.claimItems.length > 0) {
        for (const due of row.dues.filter(({ id, type }) => type === 'NAFAKA' && lines.some((line) => line.ref === id))) {
          found.push({ alan: 'nafaka satırı', takipTalebi: 'yazılmıyor (alacak kalemi değil)', uyap: amountLabel(Number(due.amount), due.currency) });
        }
      }
    }
    const items = row.claimItems.filter(isTemplateEligibleClaimItem);
    const legacyWithoutInterest = row.claimItems.length === 0 && !row.interestType && !row.interestRate;
    if (items.length > 0 || legacyWithoutInterest) {
      found.push(...compareInterestClaims(claim, await withRates(writtenXmlLines({ ...row, claimItems: items }, filingInterestStartOf(row)))));
    }
    // Yalnız kod eksikse Word / PDF çıkar, UYAP dosyası kendi kapısında durur (soru 10-B): eksik kod fark diye kaydedilmez
    const recorded = found.filter((d) => !isMissingCodeOnly(d));
    // Oran doğrulanmadan (soru 6-A) oran farkı anlamsızdır; faiz isteyen belge zaten durur
    const relevant = claim.demanded && claim.rate === null && !hasItemDemands(claim) ? recorded.filter((d) => d.alan !== 'faiz oranı') : recorded;
    return { farklar: relevant.filter((d, index) => relevant.findIndex((other) => keyOf(other) === keyOf(d)) === index), eksik };
  }

  /**
   * Dışa aktarımın yazacağı satırlar. Eski kayıtlarla kalemlerin toplamı uyuşmuyorsa dışa aktarım zaten durur (`durdu`); takip
   * talebi de dursun diye fark, eski kayıtların görünümünden çıkarılır (soru 23-A).
   */
  private exportLines(row: Parameters<typeof exportedClaims>[0]): { lines: UyapInterestLine[]; durdu: boolean } {
    try {
      return { lines: exportInterestLines(exportedClaims(row)), durdu: false };
    } catch (error) {
      if (error instanceof DueCanonicalViewUnsafeError) return { lines: [], durdu: true };
      if (!(error instanceof BadRequestException)) throw error;
      return { lines: dueLines(overlayDuesWithCanonicalItems(row.dues, row.claimItems, { caseId: row.id }).dues), durdu: true };
    }
  }

  /** Belge üretiminden hemen önceki kapı: farkı kaydeder, giderildiği ölçülen ve karara bağlanmış farkı kapatır. */
  /// <remarks>
  /// Çağrıldığı yerler:
  ///  - TakipUyapDisputeService.assertSettled(), TemplateEngineService.settleTakipUyap()
  /// </remarks>
  async settleCurrent(caseId: string, tenantId: string, claim: TakipTalebiInterestClaim): Promise<{ farklar: InterestDifference[]; durum: DisputeState }> {
    const { farklar, eksik } = await this.compare(caseId, tenantId, claim);
    return { farklar, durum: await this.settle(caseId, tenantId, farklar, eksik) };
  }

  private async settle(caseId: string, tenantId: string, farklar: readonly InterestDifference[], eksik: boolean): Promise<DisputeState> {
    if (farklar.length === 0 && !(await this.openDispute(this.prisma, caseId, tenantId))) return 'FARK_YOK';
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, caseId, tenantId);
      const open = await this.openDispute(tx, caseId, tenantId);
      if (farklar.length > 0) {
        if (!open || !covers(open.farklar, farklar)) await this.append(tx, caseId, tenantId, DETECTED, { farklar });
        return 'FARK_VAR' as const;
      }
      if (!open) return 'FARK_YOK' as const;
      if (!open.karar) return 'KARAR_BEKLIYOR' as const;
      if (!eksik) await this.append(tx, caseId, tenantId, RESOLVED, {});
      return 'FARK_YOK' as const;
    });
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  ///  - TemplateEngineService.getCaseData() (takip talebi, ödeme ve icra emrinin her biçimi)
  ///  - TemplateEngineService.assertTakipUyapSettled() → UyapXmlService, DocumentService.generateUyapXml(), DocumentTemplateService.generateDocument()
  /// </remarks>
  async assertSettled(caseId: string, tenantId: string, claim: TakipTalebiInterestClaim): Promise<void> {
    const { farklar, durum } = await this.settleCurrent(caseId, tenantId, claim);
    const message = disputeMessage(durum, farklar);
    if (message) throw new BadRequestException({ code: message.code, message: message.message, farklar });
  }

  /** Ekran görünümü; hiçbir kayıt yazmaz. */
  async view(caseId: string, tenantId: string, claim: TakipTalebiInterestClaim, userId?: string) {
    const farklar = await this.differences(caseId, tenantId, claim);
    const open = await this.openDispute(this.prisma, caseId, tenantId);
    const decided = open?.karar && covers(open.farklar, farklar) ? open.karar : null;
    const shown = farklar.length > 0 ? farklar : (open?.farklar ?? []);
    const durum: DisputeState = farklar.length > 0 ? 'FARK_VAR' : open && !decided ? 'KARAR_BEKLIYOR' : 'FARK_YOK';
    // Giderilmiş farkın kararı yazılabilir; süren farkı karar da kayıt da gideremiyorsa karar istenmez
    const cozulemezNeden = undecidableReason(farklar);
    return {
      durum, cozulemezNeden, farklar: shown, imza: disputeSignature(shown), karar: decided,
      kararVerebilir: shown.length > 0 && !cozulemezNeden && (await this.isActiveLawyer(this.prisma, tenantId, userId)),
    };
  }

  async decide(caseId: string, tenantId: string, claim: TakipTalebiInterestClaim, userId: string, input: { karar?: unknown; gerekce?: unknown; imza?: unknown }) {
    if (!(await this.isActiveLawyer(this.prisma, tenantId, userId))) {
      throw new ForbiddenException({ code: 'TAKIP_UYAP_AVUKAT_GEREKLI', message: 'Takip talebi ile UYAP dosyası arasındaki farka yalnız avukat karar verebilir.' });
    }
    if (!DISPUTE_CHOICES.includes(input.karar as DisputeChoice)) throw new BadRequestException('Hangisinin doğru olduğunu seçin.');
    const gerekce = typeof input.gerekce === 'string' ? input.gerekce.trim() : '';
    if (gerekce.length < DISPUTE_REASON_MIN || gerekce.length > 1000) throw new BadRequestException(`Gerekçe en az ${DISPUTE_REASON_MIN}, en çok 1000 karakter olmalıdır.`);

    const farklar = await this.differences(caseId, tenantId, claim);
    const cozulemezNeden = undecidableReason(farklar);
    if (cozulemezNeden) throw new ConflictException({ code: 'TAKIP_UYAP_KARARLA_COZULMEZ', message: cozulemezNeden });
    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, caseId, tenantId);
      const open = await this.openDispute(tx, caseId, tenantId);
      const current = farklar.length > 0 ? farklar : (open?.farklar ?? []);
      if (current.length === 0) throw new ConflictException('Bu dosyada karar bekleyen fark yok.');
      if (disputeSignature(current) !== input.imza) throw new ConflictException({ code: 'TAKIP_UYAP_FARK_DEGISTI', message: 'Farklar siz bakarken değişti. Listeyi yenileyip yeniden karar verin.' });
      const user = await tx.user.findFirst({ where: { id: userId, tenantId }, select: { name: true, surname: true } });
      await this.append(tx, caseId, tenantId, DECIDED, { farklar: current, karar: input.karar, gerekce }, userId, [user?.name, user?.surname].filter(Boolean).join(' ') || undefined);
    });
  }

  private async lock(tx: Prisma.TransactionClient, caseId: string, tenantId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`takip-uyap-farki:${tenantId}:${caseId}`}, 0))`;
  }

  private async isActiveLawyer(db: Db, tenantId: string, userId?: string): Promise<boolean> {
    return Boolean(userId) && Boolean(await db.lawyer.findFirst({ where: { tenantId, userId, isActive: true }, select: { id: true } }));
  }

  private events(db: Db, caseId: string, tenantId: string) {
    return db.auditLog.findMany({
      where: { tenantId, entityType: 'Case', entityId: caseId, action: { in: [DETECTED, DECIDED, RESOLVED] } },
      select: { action: true, metadata: true, userName: true, createdAt: true },
    });
  }

  private async openDispute(db: Db, caseId: string, tenantId: string): Promise<OpenDispute | null> {
    let open: OpenDispute | null = null;
    // Sıra kilit altında verilen numaradır: aynı milisaniyede yazılan kayıtlar karışmaz
    const rows = (await this.events(db, caseId, tenantId))
      .map((row) => ({ ...row, meta: (row.metadata ?? {}) as { sira?: number; farklar?: InterestDifference[]; karar?: DisputeChoice; gerekce?: string } }))
      .sort((a, b) => (a.meta.sira ?? 0) - (b.meta.sira ?? 0));
    for (const { action, meta, userName, createdAt } of rows) {
      const farklar = (meta.farklar ?? []).filter((d) => !isMissingCodeOnly(d)); // eski kayıt: kod eksiği karar bekletmez (soru 10-B)
      if (action === RESOLVED) open = null;
      else if (action === DETECTED) open = farklar.length > 0 || !meta.farklar?.length ? { farklar, karar: null } : open;
      else {
        open = {
          farklar,
          karar: { karar: meta.karar!, gerekce: meta.gerekce ?? '', kararVeren: userName, tarih: createdAt.toISOString() },
        };
      }
    }
    return open;
  }

  private async append(tx: Prisma.TransactionClient, caseId: string, tenantId: string, action: string, metadata: object, userId?: string, userName?: string): Promise<void> {
    const sira = (await this.events(tx, caseId, tenantId)).length + 1;
    await this.audit.logInTransaction(tx, { tenantId, action, entityType: 'Case', entityId: caseId, userId, userName, metadata: { sira, ...metadata } });
  }
}

/** Duran çıktının kodu ve iletisi; fark yoksa null. */
export function disputeMessage(state: DisputeState, farklar: readonly InterestDifference[]): { code: string; message: string } | null {
  if (state === 'FARK_VAR') return { code: DISPUTE_DIFFERENCE_CODE, message: interestDifferenceMessage(farklar) };
  if (state === 'KARAR_BEKLIYOR') return { code: DISPUTE_DECISION_PENDING_CODE, message: DECISION_PENDING_MESSAGE };
  return null;
}
