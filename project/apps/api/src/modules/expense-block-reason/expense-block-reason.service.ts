import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { ExpenseBlockStatus, Prisma } from '@prisma/client';
import { CreateExpenseBlockReasonDto } from './dto/expense-block-reason.dto';

/**
 * Masraf Blok Gerekçesi servisi (PR-1).
 *
 * Amaç: "Masraf talep edildi, ödeme/onay gelmedi, bu nedenle X işlemi başlatılmadı"
 * kararını kalıcı, silinemez bir savunma defteri olarak tutmak.
 *
 * İLKELER:
 * - Salt-kayıt: bu servis hiçbir UYAP/işlemi otomatik DURDURMAZ; yalnız gerekçeyi kaydeder.
 * - Immutability: çekirdek alanlar (blockedActionCode/reasonCode/note/caseId/expenseRequestId)
 *   create sonrası değiştirilmez. Bu servis update/delete metodu SUNMAZ.
 * - Yanlış kayıt cancel edilir, SİLİNMEZ (status=CANCELLED).
 * - Multitenant: tüm okuma/yazma tenantId ile filtrelenir; FK hedefleri aynı tenant'a ait mi doğrulanır.
 */
/**
 * UYAP-AUTHORITY-FRESHNESS-TX-I01: `findOpenBlocksForAction` için MİNİMUM okuma yüzeyi.
 * Hem `PrismaService` hem `Prisma.TransactionClient` bu şekle uyar → aynı okuma TX-1
 * revalidation'da kopyalanmadan çalıştırılabilir.
 */
export type ExpenseBlockReadClient = {
  expenseBlockReason: { findMany: PrismaService['expenseBlockReason']['findMany'] };
};

@Injectable()
export class ExpenseBlockReasonService {
  constructor(private prisma: PrismaService) {}

  /**
   * Yeni blok gerekçesi aç (status=OPEN).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseBlockReasonController.create() → POST /expense-block-reasons/case/:caseId (savunma kaydı oluştur)
   * `caseFilter` (K-EK-09): dosya ve masraf görünüm kapsamı; masraf talebi yalnız bu dosyalarda aranır. Bayraklar kapalıyken undefined.
   * </remarks>
   */
  async create(tenantId: string, caseId: string, userId: string, dto: CreateExpenseBlockReasonDto, caseFilter?: Prisma.CaseWhereInput) {
    // FK guard: case aynı tenant'a mı ait?
    const caseItem = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true },
    });
    if (!caseItem) {
      throw new NotFoundException('Takip bulunamadı');
    }

    // FK guard: expenseRequest verildiyse aynı tenant + aynı case'e mi ait?
    if (dto.expenseRequestId) {
      const er = await this.prisma.expenseRequest.findFirst({
        where: { id: dto.expenseRequestId, tenantId, ...(caseFilter ? { case: caseFilter } : {}) },
        select: { id: true, caseId: true },
      });
      if (!er) {
        throw new NotFoundException('Masraf talebi bulunamadı');
      }
      if (er.caseId !== caseId) {
        throw new BadRequestException('Masraf talebi bu takibe ait değil');
      }
    }

    return this.prisma.expenseBlockReason.create({
      data: {
        tenantId,
        caseId,
        expenseRequestId: dto.expenseRequestId ?? null,
        blockedActionCode: dto.blockedActionCode,
        reasonCode: dto.reasonCode,
        note: dto.note ?? null,
        status: ExpenseBlockStatus.OPEN,
        createdById: userId,
      },
    });
  }

  /**
   * Blok gerekçesini çöz (OPEN → RESOLVED). Ödeme/onay geldi, işlem yapılabilir.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseBlockReasonController.resolve() → POST /expense-block-reasons/:id/resolve
   * </remarks>
   */
  async resolve(tenantId: string, id: string, userId: string, note?: string) {
    const existing = await this.findOwned(tenantId, id);
    if (existing.status !== ExpenseBlockStatus.OPEN) {
      throw new BadRequestException(
        `Yalnız OPEN kayıt çözülebilir (mevcut durum: ${existing.status})`,
      );
    }

    return this.prisma.expenseBlockReason.update({
      where: { id },
      data: {
        status: ExpenseBlockStatus.RESOLVED,
        resolvedAt: new Date(),
        resolvedById: userId,
        resolutionNote: note ?? null,
      },
    });
  }

  /**
   * Blok gerekçesini iptal et (OPEN → CANCELLED). Kayıt yanlış/geçersiz — SİLİNMEZ.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseBlockReasonController.cancel() → POST /expense-block-reasons/:id/cancel
   * </remarks>
   */
  async cancel(tenantId: string, id: string, userId: string, note?: string) {
    const existing = await this.findOwned(tenantId, id);
    if (existing.status !== ExpenseBlockStatus.OPEN) {
      throw new BadRequestException(
        `Yalnız OPEN kayıt iptal edilebilir (mevcut durum: ${existing.status})`,
      );
    }

    return this.prisma.expenseBlockReason.update({
      where: { id },
      data: {
        status: ExpenseBlockStatus.CANCELLED,
        cancelledAt: new Date(),
        cancelledById: userId,
        resolutionNote: note ?? null,
      },
    });
  }

  /**
   * Dosya bazlı blok gerekçeleri listesi (default: yalnız OPEN).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseBlockReasonController.listByCase() → GET /expense-block-reasons/case/:caseId?status=
   * </remarks>
   */
  async listByCase(tenantId: string, caseId: string, status?: ExpenseBlockStatus) {
    return this.prisma.expenseBlockReason.findMany({
      where: {
        tenantId,
        caseId,
        status: status ?? ExpenseBlockStatus.OPEN,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * UYAP-EXPENSE-BLOCKING-FACT-BRIDGE-I01 — CPE fact üretimi için SIDE-EFFECT-FREE,
   * tenant-scoped okuma.
   *
   * **Bu metot CPE veya UYAP servislerini ÇAĞIRMAZ ve hiçbir mutation yapmaz.**
   * Fact provider'ın `ExpenseGateService` üzerinden dolaşması YASAKTIR: o servis
   * `canPerformAction` çağırır → `CPE → provider → ExpenseGateService → CPE` dependency
   * cycle'ı oluşur (owner addendum).
   *
   * Yalnız verilen action için AÇIK (`OPEN`) blok gerekçelerini döndürür; şema tanımı
   * gereği `OPEN` = "işlem hâlâ bloklu (sebep devam ediyor)". `RESOLVED`/`CANCELLED`
   * kayıtlar HİÇ dönmez. Bağlı masraf talebinin ödeme durumu ham veri olarak verilir;
   * karar mantığı fact provider'dadır.
   */
  async findOpenBlocksForAction(
    tenantId: string,
    caseId: string,
    blockedActionCode: string,
    evaluatedAt: Date,
    /**
     * UYAP-AUTHORITY-FRESHNESS-TX-I01 — opsiyonel transaction client. Verilirse okuma
     * ÇAĞIRANIN transaction'ı içinde yapılır (TX-1 revalidation). Verilmezse davranış
     * ve sorgu şekli BİREBİR aynıdır. Bu metot yine hiçbir mutation yapmaz.
     */
    client: ExpenseBlockReadClient = this.prisma,
  ) {
    return client.expenseBlockReason.findMany({
      where: {
        tenantId,
        caseId,
        blockedActionCode,
        status: ExpenseBlockStatus.OPEN,
        // Değerlendirme anında yürürlükte olmayan (ileri tarihli) kayıt authority üretmez.
        createdAt: { lte: evaluatedAt },
      },
      select: {
        id: true,
        tenantId: true,
        caseId: true,
        blockedActionCode: true,
        reasonCode: true,
        status: true,
        createdAt: true,
        expenseRequestId: true,
        expenseRequest: {
          select: {
            id: true,
            tenantId: true,
            caseId: true,
            status: true,
            totalAmount: true,
            paidTotal: true,
          },
        },
      },
      orderBy: { id: 'asc' },
    });
  }

  /**
   * Tenant-sahipli tek kayıt getir (iç yardımcı). Başka tenant'ın kaydını GÖRMEZ.
   */
  private async findOwned(tenantId: string, id: string) {
    const record = await this.prisma.expenseBlockReason.findFirst({
      where: { id, tenantId },
    });
    if (!record) {
      throw new NotFoundException('Blok gerekçesi bulunamadı');
    }
    return record;
  }
}
