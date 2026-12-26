import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  UseGuards,
  Request,
  Optional,
} from "@nestjs/common";
import { F03ClosedSectionGuard } from "../../common/f03-read.guard";
import { JwtAuthGuard } from "@/modules/auth/guards/jwt-auth.guard";
import { CaseViewScopedBy, CaseViewScopedByObject } from "@/modules/case/case-view-scope.guard";
import { CaseViewScopeService, requireCaseViewScope } from "@/modules/case/case-view-scope.service";
import { ViewerWriteDenyGuard } from "@/modules/auth/guards/viewer-write-deny.guard";
import type { AddressJustificationInput } from "./foreign-address-selection";
import { AddressService, AddressEligibilityDto, UpdateAddressDto, TK21_2RecordDto, AddressRiskFlagType } from "./address.service";
import { DebtorCaseViewScoped } from "./debtor-case-view-scope.guard";

// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER borçlu adresi / risk bayrağı / doğrulama (MERNİS-MERSİS) / aktif adres YAZAMAZ (11 yazma). Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller()
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class AddressController {
  constructor(
    private readonly addressService: AddressService,
    // F02 P3 tarama S4: adres tebligat geçmişi / zinciri satır süzgeci (bayrak açıkken zorunlu; yoksa 403)
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  // ==================== DEBTOR ADDRESSES ====================

  /**
   * Get all addresses for a debtor
   */
  @DebtorCaseViewScoped("debtorId") // FINAL R04 8-A: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @UseGuards(F03ClosedSectionGuard) // R06b S26: kısıtlı profilde adres listeleri kapalıdır
  @Get("debtors/:debtorId/addresses")
  async getAddresses(@Request() req: any, @Param("debtorId") debtorId: string) {
    // K-EK-09: son tebligat sonucu yalnız aktöre görünen dosyalardan (bayrak kapalı → süzgeç yok).
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    return this.addressService.getAddressesForDebtor(req.user.tenantId, debtorId, caseFilter);
  }

  // Adres ekleme tek uçtadır: DebtorController.addAddress → POST /debtors/:id/addresses. Burada aynı yolda ikinci bir tanım vardı ve
  // DebtorController önce kayıtlı olduğu için hiç çalışmıyordu (R03D-06).

  // ==================== ADDRESS OPERATIONS ====================

  /**
   * Update an address
   */
  @CaseViewScopedBy("body", "sourceCaseId", { optional: true }) // K-EK-09: gövdedeki dosya verilmişse o da görünmeli
  @DebtorCaseViewScoped("addressId", "address") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Put("addresses/:addressId")
  async updateAddress(
    @Request() req: any,
    @Param("addressId") addressId: string,
    @Body() dto: UpdateAddressDto
  ) {
    return this.addressService.update(req.user.tenantId, addressId, dto, { userId: req.user.id });
  }

  /**
   * Delete an address
   */
  @DebtorCaseViewScoped("addressId", "address") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Delete("addresses/:addressId")
  async deleteAddress(@Request() req: any, @Param("addressId") addressId: string) {
    await this.addressService.delete(req.user.tenantId, addressId, req.user.id);
    return { success: true };
  }

  /**
   * Get notification history for an address
   */
  @DebtorCaseViewScoped("addressId", "address") // FINAL R04 8-A: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Get("addresses/:addressId/history")
  async getAddressHistory(@Request() req: any, @Param("addressId") addressId: string) {
    // F02 P3 tarama S4: tebligat geçmişi satırları yalnız aktöre görünen dosyalardan (bayrak kapalı → bugünkü çağrı).
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    return caseFilter
      ? this.addressService.getAddressHistory(req.user.tenantId, addressId, caseFilter)
      : this.addressService.getAddressHistory(req.user.tenantId, addressId);
  }

  /** Adresin değişiklik geçmişi: önceki metin, doğrulama dayanağı, değiştiren ve zamanı. Adres gibi büro ana kaydıdır. */
  @DebtorCaseViewScoped("addressId", "address") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Get("addresses/:addressId/changes")
  async getAddressChanges(@Request() req: any, @Param("addressId") addressId: string) {
    return this.addressService.getAddressChanges(req.user.tenantId, addressId);
  }

  /** Silinen adreslerin geçmişi: son hâli, kararı, kökeni ve sileni. Satır artık olmadığı için kapsam borçlu üzerinden denetlenir. */
  @DebtorCaseViewScoped("debtorId") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @UseGuards(F03ClosedSectionGuard) // R06b S26: kısıtlı profilde adres listeleri kapalıdır
  @Get("debtors/:debtorId/deleted-addresses")
  async getDeletedAddresses(@Request() req: any, @Param("debtorId") debtorId: string) {
    return this.addressService.getDeletedAddresses(req.user.tenantId, debtorId);
  }

  /**
   * Add risk flag to an address
   */
  @DebtorCaseViewScoped("addressId", "address") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Post("addresses/:addressId/risk-flags")
  async addRiskFlag(
    @Request() req: any,
    @Param("addressId") addressId: string,
    @Body() body: { flag: AddressRiskFlagType; reason?: string }
  ) {
    return this.addressService.addRiskFlag(
      req.user.tenantId,
      addressId,
      body.flag,
      body.reason
    );
  }

  /**
   * Remove risk flag from an address
   */
  @DebtorCaseViewScoped("addressId", "address") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Delete("addresses/:addressId/risk-flags/:flag")
  async removeRiskFlag(
    @Request() req: any,
    @Param("addressId") addressId: string,
    @Param("flag") flag: AddressRiskFlagType
  ) {
    return this.addressService.removeRiskFlag(req.user.tenantId, addressId, flag);
  }

  /** Karar penceresi: kullanıcı bu adres için karar yazabilir mi (R06b S21 K2). */
  @DebtorCaseViewScoped("addressId", "address") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Get("addresses/:addressId/eligibility")
  async getEligibilityContext(@Request() req: any, @Param("addressId") addressId: string) {
    return this.addressService.getEligibilityContext(req.user.tenantId, addressId, req.user.id);
  }

  /** Tebligata elverişlilik ve TK 21/2 uygulanabilirliği kararı (FINAL R04 ADR-3); gerekçe zorunlu, önceki karar geçmişte kalır. */
  @DebtorCaseViewScoped("addressId", "address") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Put("addresses/:addressId/eligibility")
  async decideEligibility(@Request() req: any, @Param("addressId") addressId: string, @Body() dto: AddressEligibilityDto) {
    return this.addressService.decideEligibility(req.user.tenantId, addressId, dto, req.user.id);
  }

  /**
   * Record TK 21/2 application
   */
  @DebtorCaseViewScoped("addressId", "address") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Post("addresses/:addressId/tk21-2")
  async recordTK21_2(
    @Request() req: any,
    @Param("addressId") addressId: string,
    @Body() dto: TK21_2RecordDto
  ) {
    return this.addressService.recordTK21_2(req.user.tenantId, addressId, dto);
  }

  // ==================== ADDRESS VERIFICATION ====================

  /**
   * MERNİS doğrulaması (gerçek kişi). Kurum bağlantısı kurulu değil: 503 REGISTRY_CONNECTION_NOT_ESTABLISHED, hiçbir alan yazılmaz.
   */
  @DebtorCaseViewScoped("addressId", "address") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Post("addresses/:addressId/verify/mernis")
  async verifyViaMernis(
    @Request() req: any,
    @Param("addressId") addressId: string,
    @Body() body: { tckn: string }
  ) {
    return this.addressService.verifyViaMernis(
      req.user.tenantId,
      addressId,
      body.tckn
    );
  }

  /**
   * MERSİS doğrulaması (tüzel kişi). Kurum bağlantısı kurulu değil: 503, hiçbir alan yazılmaz.
   */
  @DebtorCaseViewScoped("addressId", "address") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Post("addresses/:addressId/verify/mersis")
  async verifyViaMersis(
    @Request() req: any,
    @Param("addressId") addressId: string,
    @Body() body: { vkn: string }
  ) {
    return this.addressService.verifyViaMersis(
      req.user.tenantId,
      addressId,
      body.vkn
    );
  }

  /**
   * Toplu doğrulama. Kurum bağlantısı kurulu değil: 503, hiçbir alan yazılmaz.
   */
  @DebtorCaseViewScoped("debtorId") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Post("debtors/:debtorId/addresses/verify-all")
  async verifyAllAddresses(
    @Request() req: any,
    @Param("debtorId") debtorId: string
  ) {
    return this.addressService.verifyAllAddresses(req.user.tenantId, debtorId);
  }

  // ==================== PHASE 2: NEXT ADDRESS SUGGESTION ====================

  /**
   * Get next suggested address when notification fails
   */
  @DebtorCaseViewScoped("addressId", "address") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Post("addresses/:addressId/suggest-next")
  async suggestNextAddress(
    @Request() req: any,
    @Param("addressId") addressId: string,
    @Body() body: { debtorId: string; returnReason: string }
  ) {
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    return this.addressService.suggestNextAddress(
      req.user.tenantId,
      body.debtorId,
      addressId,
      body.returnReason as any,
      caseFilter // K-EK-09: önerilen adresin son tebligat sonucu yalnız görünen dosyalardan
    );
  }

  // ==================== PHASE 3: ADDRESS SUCCESS STATS ====================

  /**
   * Get success statistics for an address
   */
  @DebtorCaseViewScoped("addressId", "address") // FINAL R04 8-A: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Get("addresses/:addressId/stats")
  async getAddressStats(
    @Request() req: any,
    @Param("addressId") addressId: string
  ) {
    // K-EK-09: denemeler yalnız aktöre görünen dosyalardan sayılır (bayrak kapalı → süzgeç yok).
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    return this.addressService.getAddressSuccessStats(req.user.tenantId, addressId, caseFilter);
  }

  /**
   * Get addresses sorted by success rate
   */
  @DebtorCaseViewScoped("debtorId") // FINAL R04 8-A: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @UseGuards(F03ClosedSectionGuard) // R06b S26: kısıtlı profilde adres listeleri kapalıdır
  @Get("debtors/:debtorId/addresses/sorted")
  async getAddressesSorted(
    @Request() req: any,
    @Param("debtorId") debtorId: string
  ) {
    // K-EK-09: sayım ve son tebligat sonucu yalnız aktöre görünen dosyalardan (bayrak kapalı → süzgeç yok).
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    return this.addressService.getAddressesSortedBySuccessRate(req.user.tenantId, debtorId, caseFilter);
  }

  // ==================== PHASE 4: NOTIFICATION CHAIN ====================

  /**
   * Get notification chain for a debtor
   */
  @DebtorCaseViewScoped("debtorId") // FINAL R04 8-A: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @UseGuards(F03ClosedSectionGuard) // R06b S26: yanıt borçlunun bütün adreslerini taşır
  @Get("debtors/:debtorId/notification-chain")
  async getNotificationChain(
    @Request() req: any,
    @Param("debtorId") debtorId: string
  ) {
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id); // F02 P3 tarama S4
    return caseFilter
      ? this.addressService.getNotificationChain(req.user.tenantId, debtorId, caseFilter)
      : this.addressService.getNotificationChain(req.user.tenantId, debtorId);
  }

  // ==================== CASE DEBTOR ACTIVE ADDRESS ====================

  /**
   * Set active address for a case debtor
   */
  @CaseViewScopedByObject("caseDebtor", "caseDebtorId") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post("case-debtors/:caseDebtorId/active-address")
  async setActiveAddress(
    @Request() req: any,
    @Param("caseDebtorId") caseDebtorId: string,
    @Body() body: { addressId: string } & AddressJustificationInput
  ) {
    await this.addressService.setActiveAddress(
      req.user.tenantId,
      caseDebtorId,
      body.addressId,
      body,
      req.user.id
    );
    return { success: true };
  }
}
