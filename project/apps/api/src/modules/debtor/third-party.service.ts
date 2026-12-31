import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from "@nestjs/common";
import { Prisma, ExternalCaseClosureReason } from "@prisma/client";
import { createHash } from "crypto";
import { PrismaService } from "@/prisma/prisma.service";
import { normalizePersonName } from "@/common/name-match.util"; // RFA-008 isim-fallback dedup
import {
  CreateThirdPartyDto,
  UpdateThirdPartyDto,
  RecordIhbarnameDto,
  RecordResponseDto,
  UpdateExternalCaseDto,
  CreateExternalCaseDto,
} from "./dto/third-party.dto";
import { CollectionService } from "../collection/collection.service";
import {
  CollectionChannel,
  CollectionSource,
  CollectionStatus,
  CollectionType,
} from "../collection/dto/collection.dto";
import { CaseDebtorLifecycleGuardService } from "../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service";
import {
  ExternalCaseDerivedProjectionCurrent,
  ExternalCaseStatusTransitionService,
  MANUAL_FACT_OR_PROCESS_TRANSITIONS,
} from "./external-case-status-transition.service";
import { ExternalCaseStatusAuthorityService } from "./external-case-status-authority.service";
import { EXTERNAL_CASE_HAS_FINANCIAL_MOVEMENT, externalCaseReceiptsWhere } from "./external-case-receipts";
import { toTurkeyCalendarDay, turkeyCalendarDate, turkeyToday } from "@/common/turkey-calendar";
import { calendarDay, showDay } from "../legal-deadline/execution-period";
import { answeredStage, earlyNoticeWarning, lateResponseNote, NEXT_NOTICE, noticeDayOf, noticeName, noticePeriod, previousNoticeBlock, servedDayOf, servedLongEnough, timelyAnswerStage, type NoticeStage } from "./garnishment-notice-period"; // 89 süreleri tek yerden, tebliğ gününden
import { calendarApprovalNote, unapprovedCalendarYears } from "../owner-confirmation/calendar-review";
import { noticeWarningSource, taskWarningNote, warnTasksOfServiceDate } from "../task/service-date-warning";
import { readApprovedTexts } from "../template-engine/document-text-approval";
import { officialTextNotice } from "../template-engine/official-notice-texts";

export interface ExternalCaseReceiptInput {
  amount: number;
  date?: string;
  notes?: string;
  syncToMainCase?: boolean;
  idempotencyKey?: string;
  confirmationToken?: string;
  /** Soru 25-A: notunda teminat geçen paranın teminat olmadığı onaylandı */
  confirmedNotSecurityDeposit?: boolean;
}

function externalReceiptIdentity(externalCaseId: string, dto: ExternalCaseReceiptInput): string {
  const explicit = dto.idempotencyKey?.trim();
  const payload = explicit || JSON.stringify({
    externalCaseId,
    amountMinor: BigInt(Math.round(Number(dto.amount) * 100)).toString(),
    date: dto.date ? new Date(dto.date).toISOString() : null,
    notes: dto.notes?.trim() || null,
  });
  return createHash("sha256").update(payload).digest("hex");
}

function cancelledReceiptRejection(): ConflictException {
  return new ConflictException({
    code: "EXTERNAL_RECEIPT_CANCELLED",
    message: "Bu tahsilat bu dosyaya daha önce girilmiş ve iptal edilmiş; yeniden kaydedilmedi. Para gerçekten alındıysa ana dosyanın Ödemeler listesinde iptal edilen tahsilatı açıp gerekçe yazarak yeniden kaydedin.",
  });
}

const NOTICE_STAGES = ["89_1", "89_2", "89_3"] as const;

/**
 * Ekrandan yazılan ihbarname günü: takvimde olmalı, ileri tarihli olmamalı.
 * <remarks>Çağrıldığı yerler: ThirdPartyService.recordIhbarname(), sendNextIhbarname().</remarks>
 */
function noticeDayInput(value: string, stage: NoticeStage): Date {
  const refuse = (message: string) => new BadRequestException({ code: "IHBARNAME_GUNU_GECERSIZ", message });
  const day = toTurkeyCalendarDay(value);
  if (!day) throw refuse(`${noticeName(stage)} ihbarnamesinin günü takvimde yok.`);
  if (day > turkeyToday()) throw refuse(`${noticeName(stage)} ihbarnamesinin günü ileri tarihli olamaz.`);
  return new Date(`${day}T00:00:00.000Z`);
}

/**
 * Dış dosyanın haciz tarihi: verilmemişse dokunulmaz, null ise silinir, takvimde olmayan gün kaydırılmaz, ileri gün kabul edilmez.
 * <remarks>Çağrıldığı yerler: ThirdPartyService.createExternalCase(), updateExternalCase().</remarks>
 */
function attachmentDay(value: string | null | undefined): Date | null | undefined {
  if (!value) return value === null ? null : undefined;
  const refuse = (message: string) => new BadRequestException({ code: "HACIZ_TARIHI_GECERSIZ", message });
  const day = toTurkeyCalendarDay(value);
  if (!day) throw refuse("Haciz tarihi takvimde yok.");
  if (day > turkeyToday()) throw refuse("Haciz tarihi ileri tarihli olamaz.");
  return new Date(value);
}

@Injectable()
export class ThirdPartyService {
  constructor(
    private prisma: PrismaService,
    // G3d: alacak haczi tahsilatını ana dosyaya kanonik yoldan yansıtır.
    private collectionService: CollectionService,
    private caseDebtorLifecycleGuard: CaseDebtorLifecycleGuardService,
    // DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I02: attachmentStatus'un TEK
    // yazma yüzeyi — addExternalCaseCollection() yalnız applySystemDerivedProjection()
    // üzerinden yazar (kendi CAS mantığını icat ETMEZ).
    private externalCaseStatusTransition: ExternalCaseStatusTransitionService,
    // DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I03: getExternalCases()'in
    // salt-okuma capability projeksiyonu (allowedManualTransitions/canManualClose)
    // için — tek yetki kaynağı, paralel bir yetki motoru DEĞİL.
    private externalCaseStatusAuthority: ExternalCaseStatusAuthorityService,
  ) {}

  async getThirdPartiesForCaseDebtor(tenantId: string, caseDebtorId: string) {
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId },
      include: { case: true },
    });

    if (!caseDebtor || caseDebtor.case.tenantId !== tenantId) {
      throw new NotFoundException("Dosya borçlusu bulunamadı");
    }

    return this.prisma.thirdParty.findMany({
      where: { caseDebtorId },
      orderBy: { createdAt: "desc" },
    });
  }

  /**
   * Üçüncü şahıs (89 ihbarname muhatabı) ekle.
   *
   * RFA-008 dedup (idempotent, guard YOK iken sessiz duplicate oluyordu):
   * - identityNo varsa → caseDebtorId + identityNo eşleşmesi (otoriter; type farkı overwrite ETMEZ).
   * - identityNo yoksa → caseDebtorId + type + normalize-isim eşleşmesi (sadece isim YETMEZ:
   *   "kiracı Ahmet" ≠ "işveren Ahmet"). Eşleşme → MEVCUT döndür (_existingReturned), yeni satır YOK.
   * - 409 YOK (alt kayıt; re-add = no-op, 89-ihbarname state'i ezilmez). forceCreate YOK.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ThirdPartyController.createThirdParty() → POST /case-debtors/:caseDebtorId/third-parties (ThirdPartyPanel)
   * </remarks>
   */
  async create(tenantId: string, caseDebtorId: string, dto: CreateThirdPartyDto) {
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, caseDebtorId);

    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId },
      include: { case: true },
    });

    if (!caseDebtor || caseDebtor.case.tenantId !== tenantId) {
      throw new NotFoundException("Dosya borçlusu bulunamadı");
    }

    // RFA-008: aynı caseDebtor içinde dedup. identityNo otoriter; yoksa type+normalize-isim.
    const siblings = await this.prisma.thirdParty.findMany({ where: { caseDebtorId } });
    const wantName = normalizePersonName(dto.name);
    const dup = siblings.find((t) =>
      dto.identityNo
        ? t.identityNo === dto.identityNo
        : !!wantName && t.type === dto.type && normalizePersonName(t.name) === wantName,
    );
    if (dup) {
      // idempotent: mevcut kaydı döndür, overwrite YOK (type/89-ihbarname state korunur).
      return { ...(dup as any), _existingReturned: true };
    }

    return this.prisma.thirdParty.create({
      data: {
        tenantId,
        caseDebtorId,
        ...dto,
      },
    });
  }


  async update(tenantId: string, thirdPartyId: string, dto: UpdateThirdPartyDto) {
    const thirdParty = await this.prisma.thirdParty.findFirst({
      where: { id: thirdPartyId, tenantId },
    });

    if (!thirdParty) {
      throw new NotFoundException("Üçüncü şahıs bulunamadı");
    }

    // Gate-2: pasif CaseDebtor üzerinde operasyonel write engellenir (tarihsel read serbest).
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, thirdParty.caseDebtorId);

    return this.prisma.thirdParty.update({
      where: { id: thirdPartyId },
      data: dto,
    });
  }

  async delete(tenantId: string, thirdPartyId: string) {
    const thirdParty = await this.prisma.thirdParty.findFirst({
      where: { id: thirdPartyId, tenantId },
    });

    if (!thirdParty) {
      throw new NotFoundException("Üçüncü şahıs bulunamadı");
    }

    // Gate-2: pasif CaseDebtor üzerinde operasyonel write engellenir (tarihsel read serbest).
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, thirdParty.caseDebtorId);

    return this.prisma.thirdParty.delete({ where: { id: thirdPartyId } });
  }

  // ==================== İHBARNAME TRACKING ====================

  /**
   * İhbarname ve tebliğ gününü kaydeder. Süre yalnız tebliğ gününden sayılır (İİK m. 89): sonraki ihbarname, önceki tebliğ edilmeden ve
   * süresi dolmadan kaydedilmez; iki gün de ileri tarihli olamaz, tebliğ günü ihbarname gününden önce olamaz. Tebliğ günü değişirse bağlı
   * görevlere uyarı yazılır, vadeleri taşınmaz (S35-A); düzeltilen gün sonraki ihbarnamenin sırasını bozuyorsa durum bunu söyler.
   *
   * <remarks>Çağrıldığı yerler: ThirdPartyController.recordIhbarname() → POST /third-parties/:id/ihbarname (89 paneli, tebliğ günü ve ihbarname gününün düzeltilmesi).</remarks>
   */
  async recordIhbarname(tenantId: string, thirdPartyId: string, dto: RecordIhbarnameDto, actorUserId?: string) {
    return this.prisma.$transaction((tx) => this.recordIhbarnameInTx(tx, tenantId, thirdPartyId, dto, actorUserId));
  }

  /** Satır kilitlenir: eşzamanlı iki düzeltme önceki günü ve uyarıyı aynı sırayla görür. Çağrıldığı yerler: recordIhbarname(). */
  private async recordIhbarnameInTx(tx: Prisma.TransactionClient, tenantId: string, thirdPartyId: string, dto: RecordIhbarnameDto, actorUserId?: string) {
    await tx.$queryRaw`SELECT "id" FROM "ThirdParty" WHERE "id" = ${thirdPartyId} AND "tenantId" = ${tenantId} FOR UPDATE`;
    const thirdParty = await tx.thirdParty.findFirst({
      where: { id: thirdPartyId, tenantId },
    });

    if (!thirdParty) {
      throw new NotFoundException("Üçüncü şahıs bulunamadı");
    }

    // Gate-2: pasif CaseDebtor üzerinde operasyonel write engellenir (tarihsel read serbest).
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, thirdParty.caseDebtorId, { prisma: tx }); // işlem açıkken ikinci bağlantı istenmez

    const stage = dto.ihbarnameType;
    const name = noticeName(stage);
    const refuse = (message: string, code = "TEBLIG_GUNU_GECERSIZ") => new BadRequestException({ code, message });
    if (!dto.date && dto.servedOn === undefined) throw refuse("İhbarname günü ya da tebliğ günü yazın.");

    const updateData: Prisma.ThirdPartyUpdateInput = {};
    const servedOn = dto.servedOn ? toTurkeyCalendarDay(dto.servedOn) : null;
    if (dto.servedOn && !servedOn) throw refuse(`${name} tebliğ günü takvimde yok.`);
    const next = {
      ...thirdParty,
      ...(dto.date ? { [`ihbarname${stage}_date`]: noticeDayInput(dto.date, stage) } : {}),
      ...(dto.servedOn !== undefined ? { [`ihbarname${stage}_served_on`]: servedOn && new Date(`${servedOn}T00:00:00.000Z`) } : {}),
    };
    const noticeDay = noticeDayOf(next, stage);
    if (!noticeDay) throw refuse(`${name} ihbarnamesinin tarihi girilmeden tebliğ günü kaydedilmez.`, "IHBARNAME_TARIHI_EKSIK");
    const block = dto.date ? previousNoticeBlock(next, stage) : null;
    if (block) throw new BadRequestException(block);
    const hasAnswer = thirdParty[`ihbarname${stage}_status`] === "CEVAP_ALINDI";
    if (dto.date && hasAnswer && thirdParty.responseDate && noticeDay > turkeyCalendarDate(thirdParty.responseDate)) {
      throw refuse(`${name} ihbarnamesinin günü, kayıtlı cevabın gününden sonra olamaz.`, "IHBARNAME_GUNU_GECERSIZ");
    }
    const served = servedDayOf(next, stage);
    if (served && served > turkeyToday()) throw refuse(`${name} tebliğ günü ileri tarihli olamaz.`);
    if (served && served < noticeDay) throw refuse(`${name} tebliğ günü (${showDay(new Date(served))}) ihbarname gününden (${showDay(new Date(noticeDay))}) önce olamaz.`);
    const later = NEXT_NOTICE[stage];
    const laterDay = later && noticeDayOf(next, later);
    if (dto.date && later && laterDay && noticeDay > laterDay) throw refuse(`${name} ihbarnamesinin günü, ${noticeName(later)} ihbarnamesinin gününden sonra olamaz.`, "IHBARNAME_GUNU_GECERSIZ");
    if (later && laterDay && !served && servedDayOf(thirdParty, stage)) throw refuse(`${noticeName(later)} kaydedilmiş: ${name} tebliğ günü silinemez, yalnız düzeltilir.`);
    if (later && laterDay && served && served > laterDay) throw refuse(`${name} tebliğ günü, ${noticeName(later)} ihbarnamesinin gününden sonra olamaz.`);
    if (dto.status === "TEBLIG_EDILDI" && !served) throw refuse(`${name} tebliğ edildi denmesi için tebliğ gününü yazın.`, "TEBLIG_GUNU_EKSIK");

    if (dto.date) Object.assign(updateData, { [`ihbarname${stage}_date`]: next[`ihbarname${stage}_date`] });
    if (dto.servedOn !== undefined) Object.assign(updateData, { [`ihbarname${stage}_served_on`]: next[`ihbarname${stage}_served_on`] });
    // Cevap geldikten sonra yazılan tebliğ günü ya da düzeltilen ihbarname günü "cevap alındı" durumunu geri almaz
    const answered = hasAnswer && (!dto.date || Boolean(thirdParty.responseDate));
    Object.assign(updateData, { [`ihbarname${stage}_status`]: dto.status ?? (answered ? "CEVAP_ALINDI" : served ? "TEBLIG_EDILDI" : "GONDERILDI") });

    const updated = await tx.thirdParty.update({
      where: { id: thirdPartyId },
      data: updateData,
    });
    const previous = servedDayOf(thirdParty, stage);
    let warned = 0;
    if (previous !== served && actorUserId) {
      const { caseId } = await tx.caseDebtor.findFirstOrThrow({ where: { id: thirdParty.caseDebtorId, case: { tenantId } }, select: { caseId: true } });
      warned = await warnTasksOfServiceDate(tx, {
        tenantId, caseId, caseDebtorId: thirdParty.caseDebtorId, tebligatId: noticeWarningSource(thirdPartyId, stage), from: previous, to: served, actorUserId, thirdParty: { id: thirdPartyId, name: thirdParty.name },
      });
    }
    return { ...updated, taskWarningNote: taskWarningNote(warned).trim() || null };
  }

  /**
   * Üçüncü kişinin cevabı ya da itirazı. Cevap, gününden önceki son ihbarnameye yazılır; ileri tarihli, ilk ihbarnamenin tebliğinden
   * önceki ya da ihbarnamesi olmayan kişiye yazılan cevap reddedilir. `responseDate: null` yanlış kaydı siler ve ihbarnameyi önceki
   * durumuna döndürür. Süresinden sonra gelen cevap kaydedilir, durum metninde söylenir.
   *
   * <remarks>Çağrıldığı yerler: ThirdPartyController.recordResponse() → POST /third-parties/:id/response (89 paneli, cevap girişi).</remarks>
   */
  async recordResponse(tenantId: string, thirdPartyId: string, dto: RecordResponseDto) {
    const thirdParty = await this.prisma.thirdParty.findFirst({
      where: { id: thirdPartyId, tenantId },
    });

    if (!thirdParty) {
      throw new NotFoundException("Üçüncü şahıs bulunamadı");
    }

    // Gate-2 ÜRÜN KARARI: recordResponse = 3. şahıstan gelen CEVAP = "late-result" (dış sistem
    // sonucu). Pasifleştirme SONRASI gelen cevap kaydedilebilmeli → lifecycle guard BİLİNÇLİ
    // EKLENMEZ (diğer operasyonel write'lar bloklu; bkz. update/delete/recordIhbarname/sendNext).

    // Kaydın silinmesi dışarıdan gelen sonuç değildir; pasif borçluda öteki yazımlar gibi kapalıdır.
    const updateData: Record<string, unknown> = {};
    // Düzeltmede cevap başka ihbarnameye geçebilir: eski işaret kaldırılır
    if (thirdParty.responseDate) {
      for (const stage of NOTICE_STAGES) {
        if (thirdParty[`ihbarname${stage}_status`] === "CEVAP_ALINDI") updateData[`ihbarname${stage}_status`] = servedDayOf(thirdParty, stage) ? "TEBLIG_EDILDI" : "GONDERILDI";
      }
    }
    if (dto.responseDate === null) {
      await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, thirdParty.caseDebtorId);
      Object.assign(updateData, { responseDate: null, responseContent: null });
    } else {
      const refuse = (message: string, code = "CEVAP_GUNU_GECERSIZ") => new BadRequestException({ code, message });
      const day = toTurkeyCalendarDay(dto.responseDate);
      if (!day) throw refuse("Cevap günü takvimde yok.");
      if (day > turkeyToday()) throw refuse("Cevap günü ileri tarihli olamaz.");
      const responseContent = dto.responseContent?.trim();
      if (!responseContent) throw refuse("Cevabın ya da itirazın özetini yazın.", "CEVAP_OZETI_EKSIK");
      const first = NOTICE_STAGES.find((stage) => noticeDayOf(thirdParty, stage));
      const answered = answeredStage(thirdParty, day);
      if (!first || !answered) throw refuse("Bu üçüncü kişiye gönderilmiş ihbarname kayıtlı değil. Önce ihbarnamenin gününü yazın.", "IHBARNAME_TARIHI_EKSIK");
      const served = servedDayOf(thirdParty, first);
      const earliest = served ?? noticeDayOf(thirdParty, first)!;
      if (day < earliest) throw refuse(`Cevap günü (${showDay(new Date(day))}), ${noticeName(first)} ihbarnamesinin ${served ? "tebliğ" : "düzenlenme"} gününden (${showDay(new Date(earliest))}) önce olamaz.`);
      Object.assign(updateData, { responseDate: new Date(`${day}T00:00:00.000Z`), responseContent, [`ihbarname${answered}_status`]: "CEVAP_ALINDI" });
    }

    return this.prisma.thirdParty.update({
      where: { id: thirdPartyId },
      data: updateData,
    });
  }

  // ==================== OVERDUE ALERTS ====================

  /**
   * Süresi dolmuş, süresinde cevap gelmemiş ihbarnameler. Süre tebliğ gününden sayılır; tebliğ günü olmayan kayıt gecikmiş sayılmaz.
   *
   * <remarks>Çağrıldığı yerler: ThirdPartyController.getOverdueIhbarnames() → GET /third-parties/overdue.</remarks>
   */
  async getOverdueIhbarnames(tenantId: string, caseFilter?: Prisma.CaseWhereInput) {
    const overdueThirdParties = await this.prisma.thirdParty.findMany({
      where: {
        tenantId,
        ...(caseFilter ? { caseDebtor: { case: caseFilter } } : {}), // F02 P3 tarama S4: okuma ucu, bayrak açıkken
        OR: [
          { ihbarname89_1_served_on: servedLongEnough("89_1"), ihbarname89_2_date: null, ihbarname89_3_date: null },
          { ihbarname89_2_served_on: servedLongEnough("89_2"), ihbarname89_3_date: null },
          { ihbarname89_3_served_on: servedLongEnough("89_3") },
        ],
      },
      include: {
        caseDebtor: {
          include: {
            case: { select: { id: true, fileNumber: true } },
            debtor: { select: { id: true, name: true } },
          },
        },
      },
    });

    return overdueThirdParties
      .filter((tp) => !timelyAnswerStage(tp)) // geç verilen cevap ihbarnamenin süresini durdurmaz
      .map((tp) => ({ ...tp, daysOverdue: this.calculateDaysOverdue(tp) }))
      .filter(({ daysOverdue }) => daysOverdue > 0);
  }

  private calculateDaysOverdue(thirdParty: any): number {
    const stage = this.latestStage(thirdParty);
    return Math.max(0, -((stage && noticePeriod(thirdParty, stage)?.daysLeft) ?? 0));
  }

  private latestStage(thirdParty: any): NoticeStage | null {
    return (["89_3", "89_2", "89_1"] as const).find((stage) => thirdParty[`ihbarname${stage}_date`]) ?? null;
  }

  // ==================== 89 İHBARNAME ZİNCİRİ OTOMASYONU ====================

  /**
   * Üçüncü şahıs için mevcut durumu ve sonraki adımı belirle. Süre tebliğ gününden sayılır; tebliğ günü yoksa ya da ihbarname öncekinin
   * süresi dolmadan çıkmış görünüyorsa sonraki adım açılmaz (`nextAction: null`).
   *
   * @param unapprovedYears tatil takvimi onaylanmamış yıllar; süreye giriyorsa not eklenir
   *
   * <remarks>Çağrıldığı yerler: getThirdPartiesWithStatus(), sendNextIhbarname(), getIhbarnameSummary().</remarks>
   */
  getIhbarnameStatus(thirdParty: any, unapprovedYears: readonly number[] = []): {
    currentStage: "NONE" | "89_1" | "89_2" | "89_3" | "COMPLETED";
    currentStatus: string | null;
    nextAction: "SEND_89_1" | "SEND_89_2" | "SEND_89_3" | "ENTER_SERVICE_DAY" | "WAIT_RESPONSE" | "COMPLETED" | null;
    daysRemaining: number | null;
    canProceed: boolean;
    message: string;
  } {
    const stage = this.latestStage(thirdParty);
    // Süresinde (ya da süresi bilinemeyen) cevap zinciri tamamlar; geç cevap sonraki ihbarnameyi engellemez (İİK m. 89)
    if (thirdParty.responseDate && (!stage || timelyAnswerStage(thirdParty))) {
      return {
        currentStage: "COMPLETED",
        currentStatus: "CEVAP_ALINDI",
        nextAction: "COMPLETED",
        daysRemaining: null,
        canProceed: false,
        message: `Üçüncü şahıstan cevap alındı${lateResponseNote(thirdParty, thirdParty.responseDate)}`,
      };
    }

    if (stage) {
      const name = noticeName(stage);
      const next = NEXT_NOTICE[stage];
      const base = { currentStage: stage, currentStatus: thirdParty[`ihbarname${stage}_status`] ?? null };
      const lateAnswer = thirdParty.responseDate ? ` Üçüncü kişinin ${showDay(calendarDay(new Date(thirdParty.responseDate)))} günlü cevabı süresinde verilmemiş; cevabı ayrıca değerlendirin.` : "";
      const early = earlyNoticeWarning(thirdParty, stage);
      if (early) return { ...base, nextAction: null, daysRemaining: null, canProceed: false, message: `${early}${lateAnswer}` };
      const period = noticePeriod(thirdParty, stage);
      if (!period) {
        return { ...base, nextAction: "ENTER_SERVICE_DAY", daysRemaining: null, canProceed: false, message: `${name} tebliğ günü girilmemiş: süre başlamadı${next ? `, ${noticeName(next)} hazırlanamaz` : ""}.${lateAnswer}` };
      }
      const calendarNote = calendarApprovalNote(unapprovedYears.filter((year) => String(year) >= period.firstDay.slice(0, 4) && String(year) <= period.lastDay.slice(0, 4)));
      const note = `${[period.holidayNote, calendarNote].map((text) => (text ? ` ${text}` : "")).join("")}${lateAnswer}`;
      if (period.daysLeft >= 0) {
        return {
          ...base, nextAction: "WAIT_RESPONSE", daysRemaining: period.daysLeft, canProceed: false,
          message: `${name} cevap bekleniyor (${period.daysLeft === 0 ? "bugün son gün" : `${period.daysLeft} gün kaldı`}).${note}`,
        };
      }
      const block = previousNoticeBlock(thirdParty, next ?? stage);
      if (block) return { ...base, nextAction: "ENTER_SERVICE_DAY", daysRemaining: null, canProceed: false, message: block.message };
      return {
        ...base, nextAction: next ? `SEND_${next as "89_2" | "89_3"}` : "COMPLETED", daysRemaining: 0, canProceed: next !== null,
        message: (next ? `${name} süresi doldu - ${noticeName(next)} gönderilebilir.` : "89/3 süresi doldu - Haciz işlemi başlatılabilir.") + note,
      };
    }

    // Hiç ihbarname gönderilmemişse
    return {
      currentStage: "NONE",
      currentStatus: null,
      nextAction: "SEND_89_1",
      daysRemaining: null,
      canProceed: true,
      message: "89/1 ihbarnamesi gönderilebilir",
    };
  }

  /**
   * Verilen kayıtların sürelerine giren yıllardan tatil takvimi onaylanmamış olanlar; tek sorgu.
   *
   * <remarks>Çağrıldığı yerler: getThirdPartiesWithStatus(), sendNextIhbarname(), getIhbarnameSummary().</remarks>
   */
  private async unapprovedYearsOf(tenantId: string, thirdParties: any[]): Promise<number[]> {
    const days = thirdParties.flatMap((tp) => {
      const stage = this.latestStage(tp);
      const period = stage && noticePeriod(tp, stage);
      return period ? [period.firstDay, period.lastDay] : [];
    }).sort();
    return days.length ? unapprovedCalendarYears(this.prisma, tenantId, new Date(days[0]), new Date(days.at(-1)!)) : [];
  }

  /**
   * Dosya için tüm üçüncü şahısların durumunu getir
   */
  async getThirdPartiesWithStatus(tenantId: string, caseDebtorId: string) {
    const thirdParties = await this.getThirdPartiesForCaseDebtor(tenantId, caseDebtorId);
    const approved = await readApprovedTexts(this.prisma, tenantId);
    const unapprovedYears = await this.unapprovedYearsOf(tenantId, thirdParties);

    return thirdParties.map(tp => {
      const ihbarnameStatus = this.getIhbarnameStatus(tp, unapprovedYears);
      const { currentStage: stage } = ihbarnameStatus;
      // S44: bu aşamanın belgesindeki yasal metnin sürümü ve onay durumu
      return { ...tp, ihbarnameStatus, noticeText: stage === "NONE" || stage === "COMPLETED" ? null : officialTextNotice(`IHBARNAME_${stage}`, approved.has(`IHBARNAME_${stage}`)) };
    });
  }

  /**
   * Sonraki ihbarnamenin çıkış gününü kaydeder (89/1 -> 89/2 -> 89/3); kimseye ileti gitmez. Gün verilmezse bugündür.
   *
   * <remarks>Çağrıldığı yerler: ThirdPartyController.sendNextIhbarname() → POST /third-parties/:id/send-next.</remarks>
   */
  async sendNextIhbarname(tenantId: string, thirdPartyId: string, date?: string) {
    const thirdParty = await this.prisma.thirdParty.findFirst({
      where: { id: thirdPartyId, tenantId },
    });

    if (!thirdParty) {
      throw new NotFoundException("Üçüncü şahıs bulunamadı");
    }

    // Gate-2: pasif CaseDebtor üzerinde operasyonel write engellenir (tarihsel read serbest).
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, thirdParty.caseDebtorId);

    const status = this.getIhbarnameStatus(thirdParty, await this.unapprovedYearsOf(tenantId, [thirdParty]));
    
    if (!status.canProceed) {
      throw new BadRequestException(status.message);
    }

    const stage = NOTICE_STAGES.find((candidate) => status.nextAction === `SEND_${candidate}`);
    if (!stage) throw new BadRequestException("Gönderilebilecek ihbarname yok");
    const updateData = {
      [`ihbarname${stage}_date`]: date ? noticeDayInput(date, stage) : new Date(),
      [`ihbarname${stage}_status`]: "GONDERILDI",
    };
    // Geçmiş gün yazılıyorsa önceki ihbarnamenin süresi o gün dolmuş olmalı
    const block = previousNoticeBlock({ ...thirdParty, ...updateData }, stage);
    if (block) throw new BadRequestException(block);

    const updated = await this.prisma.thirdParty.update({
      where: { id: thirdPartyId },
      data: updateData,
    });

    return {
      ...updated,
      ihbarnameStatus: this.getIhbarnameStatus(updated),
    };
  }

  /**
   * Üçüncü şahıs türüne göre önerilen işlem
   */
  getSuggestedAction(thirdPartyType: string): {
    suggestedIhbarname: "HACIZ_IHBARNAMESI" | "MAAS_HACZI" | "KIRA_HACZI" | "BANKA_HACZI";
    description: string;
  } {
    switch (thirdPartyType) {
      case "BANKA":
        return {
          suggestedIhbarname: "BANKA_HACZI",
          description: "Banka hesaplarına haciz ihbarnamesi (89/1) gönderilmesi önerilir",
        };
      case "ISVEREN":
        return {
          suggestedIhbarname: "MAAS_HACZI",
          description: "Maaş haczi için 89/1 ihbarnamesi gönderilmesi önerilir",
        };
      case "KIRACI":
        return {
          suggestedIhbarname: "KIRA_HACZI",
          description: "Kira alacağına haciz için 89/1 ihbarnamesi gönderilmesi önerilir",
        };
      default:
        return {
          suggestedIhbarname: "HACIZ_IHBARNAMESI",
          description: "Alacak haczi için 89/1 ihbarnamesi gönderilmesi önerilir",
        };
    }
  }

  /**
   * Dosya için 89 ihbarname özeti
   */
  async getIhbarnameSummary(tenantId: string, caseId: string) {
    // Tenant boundary: caseId bilinse bile başka tenant dosyasının özeti okunamasın.
    const caseRow = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true },
    });
    if (!caseRow) {
      throw new NotFoundException("Dosya bulunamadı");
    }

    const caseDebtors = await this.prisma.caseDebtor.findMany({
      where: { caseId, case: { tenantId } },
      include: {
        thirdParties: true,
        debtor: { select: { id: true, name: true } },
      },
    });

    const summary = {
      totalThirdParties: 0,
      pending89_1: 0,
      pending89_2: 0,
      pending89_3: 0,
      waitingResponse: 0,
      /** Tebliğ günü girilmediği için süresi başlamamış ihbarname sayısı */
      missingServiceDay: 0,
      /** Öncekinin süresi dolmadan çıkmış görünen ihbarname sayısı; avukat değerlendirir */
      earlyNotice: 0,
      completed: 0,
      overdueCount: 0,
      debtors: [] as any[],
    };

    const unapprovedYears = await this.unapprovedYearsOf(tenantId, caseDebtors.flatMap((cd) => cd.thirdParties));
    for (const cd of caseDebtors) {
      const debtorSummary = {
        debtorId: cd.debtorId,
        debtorName: cd.debtor?.name,
        thirdParties: [] as any[],
      };

      for (const tp of cd.thirdParties) {
        summary.totalThirdParties++;
        const status = this.getIhbarnameStatus(tp, unapprovedYears);

        if (status.currentStage === "COMPLETED") {
          summary.completed++;
        } else if (status.nextAction === "WAIT_RESPONSE") {
          summary.waitingResponse++;
        } else if (status.nextAction === "ENTER_SERVICE_DAY") {
          summary.missingServiceDay++;
        } else if (status.nextAction === null) {
          summary.earlyNotice++;
        } else if (status.nextAction === "SEND_89_1") {
          summary.pending89_1++;
        } else if (status.nextAction === "SEND_89_2") {
          summary.pending89_2++;
        } else if (status.nextAction === "SEND_89_3") {
          summary.pending89_3++;
        }

        if (status.currentStage !== "COMPLETED" && this.calculateDaysOverdue(tp) > 0) summary.overdueCount++;

        debtorSummary.thirdParties.push({
          id: tp.id,
          name: tp.name,
          type: tp.type,
          status,
        });
      }

      if (debtorSummary.thirdParties.length > 0) {
        summary.debtors.push(debtorSummary);
      }
    }

    return summary;
  }

  // ==================== DIŞ DOSYALAR (ALACAK HACZİ) ====================

  /**
   * Borçlunun alacaklı olduğu dış dosyaları getir
   */
  /**
   * DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I03: her satıra, mevcut
   * authenticated aktör için salt-okuma bir capability projeksiyonu ekler
   * (`allowedManualTransitions`, `canManualClose`) — frontend'in bunu kendi
   * başına tahmin/hardcode etmesi gerekmesin diye. Bu case-debtor'a ait TÜM
   * ExternalCase kayıtları AYNI Case'e bağlı olduğundan authority çözümlemesi
   * liste başına TEK KEZ yapılır (N+1 YOK).
   */
  async getExternalCases(tenantId: string, caseDebtorId: string, actorUserId: string) {
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId },
      include: { case: true },
    });

    if (!caseDebtor || caseDebtor.case.tenantId !== tenantId) {
      throw new NotFoundException("Dosya borçlusu bulunamadı");
    }

    const rows = await (this.prisma as any).externalCase.findMany({
      where: { caseDebtorId, tenantId },
      orderBy: { createdAt: "desc" },
    });

    const caseId = caseDebtor.case.id;
    const [canTransition, canClose] = await Promise.all([
      this.externalCaseStatusAuthority.canAttemptFactOrProcessTransition(tenantId, caseId, actorUserId),
      this.externalCaseStatusAuthority.canAttemptManualClosure(tenantId, caseId, actorUserId),
    ]);

    return rows.map((row: any) => ({
      ...row,
      allowedManualTransitions: canTransition
        ? MANUAL_FACT_OR_PROCESS_TRANSITIONS.filter((rule) => rule.from === row.attachmentStatus).map(
            (rule) => rule.to,
          )
        : [],
      canManualClose: canClose && row.attachmentStatus !== "KAPANDI",
    }));
  }

  /**
   * Yeni dış dosya ekle (alacak haczi)
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - ThirdPartyController.createExternalCase() → POST /case-debtors/:caseDebtorId/external-cases (alacak haczi dış dosya oluşturma)
  /// </remarks>
  async createExternalCase(
    tenantId: string,
    caseDebtorId: string,
    dto: CreateExternalCaseDto,
    actorUserId: string,
  ) {
    if (!actorUserId?.trim()) {
      throw new BadRequestException({ code: "EXTERNAL_CASE_CREATE_ACTOR_REQUIRED" });
    }
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, caseDebtorId);

    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId },
      include: { case: true },
    });

    if (!caseDebtor || caseDebtor.case.tenantId !== tenantId) {
      throw new NotFoundException("Dosya borçlusu bulunamadı");
    }

    const externalOffice = dto.externalOffice;
    const externalCaseNo = dto.externalCaseNo;
    const logicalIdentityKey = {
      tenantId,
      caseDebtorId,
      externalOffice,
      externalCaseNo,
    };

    // I15-PHASE-A (owner GO-COMPLETE, legacy TASK 09): ayni borclunun ayni icra
    // dairesindeki ayni dis dosyasi iki kez "Alacak Haczi" olarak kaydedilmesin.
    // Onceden bu metodda hicbir dedup yoktu (ne app-level ne DB-level). Ozgun
    // desen: findFirst on-kontrolu (hizli, cogunlukla yeterli yol) + DB composite
    // unique constraint + P2002 yakalayip idempotent replay (Collection.create()
    // PR #1969 "make bank admission atomic" ile ayni felsefe — bkz. migration
    // 20260730170000_debtor_external_case_logical_identity_unique).
    const existing = await (this.prisma as any).externalCase.findUnique({
      where: { external_case_logical_identity: logicalIdentityKey },
    });
    if (existing) {
      return existing;
    }

    try {
      return await (this.prisma as any).externalCase.create({
        data: {
          tenantId,
          caseDebtorId,
          externalOffice,
          externalOfficeId: dto.externalOfficeId,
          externalCaseNo,
          counterpartyName: dto.counterpartyName,
          counterpartyId: dto.counterpartyId,
          claimAmount: dto.claimAmount,
          claimCurrency: dto.claimCurrency || "TRY",
          attachedAt: attachmentDay(dto.attachedAt),
          // DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I02 (OWNER-RATIFIED):
          // attachmentStatus artık her zaman HACIZ_TALEP ile başlar — client
          // seçemez (CreateExternalCaseDto'da hiç alan yok). statusSource/
          // statusChangedBy/statusChangedAt server-side, authenticated actor'dan.
          attachmentStatus: "HACIZ_TALEP",
          statusSource: "MANUAL",
          statusChangedBy: actorUserId,
          statusChangedAt: new Date(),
          notes: dto.notes,
          priorityNote: dto.priorityNote,
        },
      });
    } catch (e: unknown) {
      // On-kontrole ragmen kalan yaris penceresi (iki eszamanli istek) icin DB
      // constraint son savunma hattidir; P2002 -> idempotent replay (ham 500 YOK).
      //
      // NOT: meta.target'in icerigi veritabanina gore degisir (Postgres icin
      // Prisma bunu KOLON ADLARI dizisi olarak raporlar, constraint/index ADI
      // DEGIL) — bu yuzden bu create() cagrisinin TEK unique constraint'i
      // oldugu bilgisine dayanarak meta.target icerigini ayristirmiyoruz;
      // bu spesifik create() uzerindeki HERHANGI bir P2002 mantiksal-kimlik
      // celismesidir (ilk denemede meta.target'in constraint adini icerdigi
      // yanlis varsayimiyla yazilan surum CI'in gercek eszamanlilik yarisinda
      // yakalanmadan gecti — bkz. Phase A final rapor).
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        const row = await (this.prisma as any).externalCase.findUnique({
          where: { external_case_logical_identity: logicalIdentityKey },
        });
        if (row) return row;
      }
      throw e;
    }
  }

  /**
   * Dış dosya güncelle
   */
  async updateExternalCase(tenantId: string, externalCaseId: string, dto: UpdateExternalCaseDto) {
    const externalCase = await (this.prisma as any).externalCase.findFirst({
      where: { id: externalCaseId, tenantId },
    });

    if (!externalCase) {
      throw new NotFoundException("Dış dosya bulunamadı");
    }

    // Gate-2: pasif CaseDebtor üzerinde operasyonel write engellenir (tarihsel read serbest).
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, externalCase.caseDebtorId);

    try {
      return await (this.prisma as any).externalCase.update({
        where: { id: externalCaseId },
        data: {
          externalOffice: dto.externalOffice,
          externalCaseNo: dto.externalCaseNo,
          counterpartyName: dto.counterpartyName,
          claimAmount: dto.claimAmount,
          claimCurrency: dto.claimCurrency,
          attachedAt: attachmentDay(dto.attachedAt),
          notes: dto.notes,
          priorityNote: dto.priorityNote,
        },
      });
    } catch (e: unknown) {
      // I15 Phase C: externalOffice/externalCaseNo bu update ile baska bir
      // satirin mantiksal kimligiyle (tenantId+caseDebtorId+externalOffice+
      // externalCaseNo) cakisirsa DB constraint reddeder. Bu bir CREATE
      // DEGIL — Phase A'nin idempotent-replay deseni burada YANLIS olur
      // (baska bir satiri sessizce donmek veri-butunlugu ihlali olurdu).
      // Temiz 409 ile reddedilir; ham Prisma hatasi/500 disari sizmaz.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw new ConflictException({
          code: "EXTERNAL_CASE_LOGICAL_IDENTITY_CONFLICT",
          message: "Bu icra dairesi ve dosya numarası kombinasyonu bu borçlu için zaten kayıtlı.",
        });
      }
      throw e;
    }
  }

  /**
   * Dış dosyaya tahsilat ekle ve ana dosyaya yansıt
   */
  async addExternalCaseCollection(
    tenantId: string, 
    externalCaseId: string, 
    dto: ExternalCaseReceiptInput,
    actorUserId: string,
    correlationId?: string,
  ) {
    if (dto.syncToMainCase === false) {
      throw new BadRequestException({
        code: "EXTERNAL_RECEIPT_REQUIRES_CANONICAL_COLLECTION",
        message: "Dış dosya tahsilatı canonical Collection kaydı olmadan yazılamaz.",
      });
    }
    if (!actorUserId?.trim()) {
      throw new BadRequestException({ code: "EXTERNAL_RECEIPT_ACTOR_REQUIRED" });
    }
    const amount = Number(dto.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException({ code: "EXTERNAL_RECEIPT_AMOUNT_INVALID" });
    }
    if (dto.date && Number.isNaN(new Date(dto.date).getTime())) {
      throw new BadRequestException({ code: "EXTERNAL_RECEIPT_DATE_INVALID" });
    }

    const externalCase = await (this.prisma as any).externalCase.findFirst({
      where: { id: externalCaseId, tenantId },
      include: {
        caseDebtor: {
          include: {
            case: true,
          },
        },
      },
    });

    if (!externalCase) {
      throw new NotFoundException("Dış dosya bulunamadı");
    }

    const caseId = externalCase.caseDebtor?.case?.id;
    if (!caseId) {
      throw new BadRequestException({ code: "EXTERNAL_RECEIPT_CASE_REQUIRED" });
    }
    const currency = String(externalCase.claimCurrency || "").trim().toUpperCase();
    if (!currency) {
      throw new BadRequestException({ code: "EXTERNAL_RECEIPT_CURRENCY_REQUIRED" });
    }

    const receiptIdentity = externalReceiptIdentity(externalCaseId, dto);
    const sourceId = `${externalCaseId}:${receiptIdentity}`;
    const existingReceipt = await (this.prisma as any).collection.findFirst({
      where: {
        tenantId,
        caseId,
        sourceType: CollectionSource.EXTERNAL_CASE,
        sourceId,
        status: { not: CollectionStatus.CANCELLED },
      },
      select: { date: true },
    });
    const collectionDate = dto.date
      ? new Date(dto.date)
      : existingReceipt?.date || startOfCurrentUtcDay();
    // K3-L kaynak kimlikleri (üçü AYRI, birbirine dönüşmez): gönderen = ExternalCase.counterpartyName (3. kişi),
    // ileten icra dairesi = ExternalCase.externalOffice, hesabına ödeme yapılan borçlu = ExternalCase.caseDebtorId
    // (alacak haczi bu borçlunun alacağı üzerinde kurulur). Tekrar isteğinde alanlar KALICI kayıttan türetilir
    // (alan taşımayan eski makbuzların parmak izi korunur); yalnız DOLU alan payload'a girer.
    //
    // Tekrar kimliği idempotency satırıyla AYNI kaynaktan okunur (durum filtresi YOK: iptal edilmiş eski makbuzun
    // tekrarında da kalıcı değerler kullanılır → SEMANTIC_CONFLICT değil, aşağıdaki açık ret döner).
    const persistedReceipt = await this.prisma.collection.findFirst({
      where: { tenantId, idempotencyKey: `external-case:${externalCaseId}:${receiptIdentity}` },
      select: { status: true, caseDebtorId: true, payerName: true, forwardingOfficeName: true },
    });
    // Anahtarsız girişte kimlik makbuzun kendisidir (tutar, gün, not): iptal edilmişse giren kişi değişse de aynı açık ret döner.
    // Anahtarlı istek tahsilat kapısından geçer; aynı anahtarla farklı içerik orada çakışma reddi alır.
    if (persistedReceipt?.status === CollectionStatus.CANCELLED && !dto.idempotencyKey?.trim()) throw cancelledReceiptRejection();
    // PASİF dosya borçlusu: doğrulanmış tahsilat REDDEDİLMEZ (mevcut "late-result" kararı; tahsilat kapısı pasif
    // borçluyu yeni operasyon hedefi olarak reddeder). Borçlu kimliği DTO'ya KONMAZ → tahsilat önceki davranışla
    // kaydedilir (kısıtlı kalemli dosyada mahsup bekletilir); gönderen ve ileten yine yazılır.
    const debtorIsPassive = externalCase.caseDebtor?.lifecycleStatus === 'PASSIVE';
    const identity = persistedReceipt
      ? persistedReceipt
      : {
          caseDebtorId: debtorIsPassive ? null : externalCase.caseDebtorId,
          payerName: externalCase.counterpartyName,
          forwardingOfficeName: externalCase.externalOffice,
        };
    const identityFields = {
      ...(identity.caseDebtorId ? { caseDebtorId: String(identity.caseDebtorId) } : {}),
      ...(identity.payerName ? { payerName: String(identity.payerName) } : {}),
      ...(identity.forwardingOfficeName ? { forwardingOfficeName: String(identity.forwardingOfficeName) } : {}),
    };

    const receipt = await this.collectionService.create(
      tenantId,
      {
        caseId,
        idempotencyKey: `external-case:${externalCaseId}:${receiptIdentity}`,
        amount,
        currency,
        type: CollectionType.OTHER,
        channel: CollectionChannel.ICRA_DAIRESI,
        date: collectionDate.toISOString(),
        sourceType: CollectionSource.EXTERNAL_CASE,
        sourceId,
        description: `[Alacak Haczi] ${externalCase.externalOffice} ${externalCase.externalCaseNo} - ${externalCase.counterpartyName}${dto.notes ? ` - ${dto.notes}` : ''}`,
        ...identityFields,
        ...(dto.confirmedNotSecurityDeposit === true ? { confirmedNotSecurityDeposit: true } : {}), // soru 25-A
      },
      actorUserId,
      {
        correlationId,
        causationId: `external-case-receipt:${sourceId}`,
        producer: "EXTERNAL_CASE_RECEIPT",
        actor: { type: "HUMAN", userId: actorUserId },
      },
    );
    // İptal edilmiş makbuzun tekrar gönderilmesi yeni para değildir: haricî dosya değişmez, istek de başarılı gibi dönmez.
    if (receipt?.status === CollectionStatus.CANCELLED) throw cancelledReceiptRejection();

    // DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I02 (OWNER-RATIFIED,
    // concurrency fix): receivedAmount/attachmentStatus artık applySystemDerived
    // Projection() üzerinden ATOMIK türetilir (SELECT ... FOR UPDATE ile
    // kilitlenmiş satır üzerinde). Eskiden burada read-aggregate-write üç ayrı
    // round-trip'ti (aggregate + externalCase.update ayrı çağrılardı) — iki
    // eşzamanlı tahsilat birbirinin projection yazımını sessizce ezebiliyordu
    // (klasik lost-update). Aggregate sorgusu `tx` (kilidi tutan AYNI bağlantı)
    // üzerinden çalışır — ayrı `this.prisma` bağlantısı KULLANILMAZ; aksi halde
    // eşzamanlı çağrı sayısı kadar bağlantı ihtiyacı ikiye katlanır (bkz. servis
    // dosyasının REVIZYON 2 yorumu — gerçek CI'da connection-pool tükenmesine yol açtı).
    return this.externalCaseStatusTransition.applySystemDerivedProjection(
      tenantId,
      externalCaseId,
      async (current: ExternalCaseDerivedProjectionCurrent, tx) => {
        const receiptTotal = await (tx as any).collection.aggregate({
          where: {
            tenantId,
            caseId,
            sourceType: CollectionSource.EXTERNAL_CASE,
            status: CollectionStatus.CONFIRMED,
            OR: [
              { sourceId: externalCaseId },
              { sourceId: { startsWith: `${externalCaseId}:` } },
            ],
          },
          _sum: { amount: true },
        });
        const newReceived = Number(receiptTotal?._sum?.amount) || 0;
        const claimAmount = Number(current.claimAmount);
        let newStatus = current.attachmentStatus;
        if (newReceived > 0 && newStatus !== "KAPANDI") {
          newStatus = "TAHSIL_BASLADI";
        }
        if (newReceived >= claimAmount) {
          newStatus = "KAPANDI";
        }
        const noteMarker = `[Collection:${receiptIdentity}]`;
        const collectionNote = `${noteMarker} [${collectionDate.toLocaleDateString("tr-TR")}] Alacak Haczi Tahsilatı: ${amount.toLocaleString("tr-TR")} ${currency} - Dış Dosya: ${externalCase.externalCaseNo}${dto.notes ? ` - ${dto.notes}` : ""}`;
        const notes = current.notes?.includes(noteMarker)
          ? current.notes
          : current.notes
            ? `${current.notes}\n${collectionNote}`
            : collectionNote;

        return {
          receivedAmount: newReceived,
          attachmentStatus: newStatus,
          closureReason: newStatus === "KAPANDI" ? ExternalCaseClosureReason.FULLY_COLLECTED : null,
          lastReceivedAt: collectionDate,
          notes,
        };
      },
    );
  }

  /**
   * Dış dosya sil. Mali hareketi olan (iptal edilmiş tahsilat dahil) kayıt kalıcı silinmez (owner kararı 27.12.2026).
   */
  async deleteExternalCase(tenantId: string, externalCaseId: string, actorUserId: string) {
    const externalCase = await (this.prisma as any).externalCase.findFirst({
      where: { id: externalCaseId, tenantId },
    });

    if (!externalCase) {
      throw new NotFoundException("Dış dosya bulunamadı");
    }

    // Gate-2: pasif CaseDebtor üzerinde operasyonel write engellenir (tarihsel read serbest).
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, externalCase.caseDebtorId);

    return this.prisma.$transaction(async (tx) => {
      // Satır kilidi: tahsilat yazan işlem aynı satırı tutar (`holdExternalCaseForReceiptInTx`); denetimle silme arasına tahsilat giremez.
      const [current] = await tx.$queryRaw<{ receivedAmount: Prisma.Decimal; attachmentStatus: string }[]>`
        SELECT "receivedAmount", "attachmentStatus"::text AS "attachmentStatus" FROM "ExternalCase"
        WHERE "id" = ${externalCaseId} AND "tenantId" = ${tenantId} FOR UPDATE`;
      if (!current) throw new NotFoundException("Dış dosya bulunamadı");
      if (Number(current.receivedAmount) > 0 || (await tx.collection.count({ where: externalCaseReceiptsWhere(tenantId, externalCaseId) }))) {
        throw new BadRequestException(EXTERNAL_CASE_HAS_FINANCIAL_MOVEMENT);
      }
      await this.externalCaseStatusTransition.logDeletedInTransaction(tx, {
        tenantId, externalCaseId, actorUserId, caseDebtorId: externalCase.caseDebtorId, attachmentStatus: current.attachmentStatus,
      });
      return tx.externalCase.delete({ where: { id: externalCaseId } });
    });
  }
}

function startOfCurrentUtcDay(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}
