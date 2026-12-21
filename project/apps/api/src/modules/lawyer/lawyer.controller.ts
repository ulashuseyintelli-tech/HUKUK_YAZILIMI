import { randomUUID } from 'node:crypto';
import { getRequestId } from '../../common/request-id.middleware';
import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
} from "@nestjs/common";
import { LawyerService } from "./lawyer.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { OfficeF01AuthorizationGuard } from "../office-approval/office-f01-authorization.guard";
import { PatchLawyerDto, UpdateLawyerDto, validateLawyerUpdateInput } from "./dto/update-lawyer.dto";
import { ReactivateLawyerDto } from "./dto/reactivate-lawyer.dto";
import { CreateLawyerDto } from "./dto/create-lawyer.dto";

@Controller("lawyers")
@UseGuards(JwtAuthGuard)
export class LawyerController {
  constructor(private lawyerService: LawyerService) {}

  // Tüm avukatları getir
  @Get()
  @UseGuards(OfficeF01AuthorizationGuard)
  findAll(
    @CurrentUser("tenantId") tenantId: string,
    @Query("search") search?: string,
    @Query("includeInactive") includeInactive?: string,
    @CurrentUser("id") actorUserId?: string,
    @CurrentUser("role") actorRole?: string,
  ) {
    return actorUserId
      ? this.lawyerService.findAll(tenantId, search, includeInactive === "true", {
          userId: actorUserId,
          role: actorRole,
        })
      : this.lawyerService.findAll(tenantId, search, includeInactive === "true");
  }

  // Varsayılan avukatları getir
  @Get("defaults")
  @UseGuards(OfficeF01AuthorizationGuard)
  findDefaults(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId?: string,
    @CurrentUser("role") actorRole?: string,
  ) {
    return actorUserId
      ? this.lawyerService.findDefaults(tenantId, { userId: actorUserId, role: actorRole })
      : this.lawyerService.findDefaults(tenantId);
  }

  // K3-L KP-9: varsayılan dosya yetkisinin durumu (salt okuma). Statik yol `:id` rotasından ÖNCE tanımlıdır.
  @Get("default-permissions/status")
  @UseGuards(OfficeF01AuthorizationGuard)
  getDefaultPermissionsStatus(@CurrentUser("tenantId") tenantId: string) {
    return this.lawyerService.getDefaultPermissionsStatus(tenantId);
  }

  // Tek avukat getir
  @Get(":id")
  @UseGuards(OfficeF01AuthorizationGuard)
  findOne(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @CurrentUser("id") actorUserId?: string,
    @CurrentUser("role") actorRole?: string,
  ) {
    return actorUserId
      ? this.lawyerService.findOne(tenantId, id, { userId: actorUserId, role: actorRole })
      : this.lawyerService.findOne(tenantId, id);
  }

  // Avukat oluştur
  @Post()
  @UseGuards(OfficeF01AuthorizationGuard)
  create(
    @CurrentUser("tenantId") tenantId: string,
    // OFFICE-FB0105: satir-ici tip literali RUNTIME'DA SILINIR ve global ValidationPipe
    // metatype `Object` gordugu icin HIC calismazdi. DTO SINIFI zorunlu.
    @Body() data: CreateLawyerDto,
    @CurrentUser("id") actorUserId?: string,
    @CurrentUser("role") actorRole?: string,
  ) {
    return actorUserId
      ? this.lawyerService.create(tenantId, data, { userId: actorUserId, role: actorRole })
      : this.lawyerService.create(tenantId, data);
  }

  /** Çağrıldığı yerler: Büro ayarlarında avukatın dönüşünü inceleme. */
  @Post(":id/reactivate")
  @UseGuards(OfficeF01AuthorizationGuard)
  reactivate(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @Body() data: ReactivateLawyerDto,
    @Request() req: any,
    @CurrentUser("id") userId: string,
  ) {
    return this.lawyerService.reactivate(tenantId, id, data, { userId, requestId: getRequestId(req) ?? randomUUID() });
  }

  // Avukat güncelle
  @Put(":id")
  @UseGuards(OfficeF01AuthorizationGuard)
  async update(
    @CurrentUser("tenantId") tenantId: string,
    // K1-4b: actor kimliği (canApproveOfficeActions guard + audit için). body.userId DEĞİL, truthful @CurrentUser.
    @CurrentUser("id") actorUserId: string,
    @CurrentUser("role") actorRole: string,
    @Param("id") id: string,
    @Body()
    body: unknown
  ) {
    // Explicit runtime DTO validation preserves opaque JSON without global transformation.
    const data = await validateLawyerUpdateInput(body, UpdateLawyerDto);
    return this.lawyerService.update(tenantId, id, data, { userId: actorUserId, role: actorRole });
  }

  // Avukat kısmi güncelle (PATCH)
  @Patch(":id")
  @UseGuards(OfficeF01AuthorizationGuard)
  async patch(
    @CurrentUser("tenantId") tenantId: string,
    // K1-4b: actor — PATCH yolundan da canApproveOfficeActions gelirse aynı guard/audit uygulansın.
    @CurrentUser("id") actorUserId: string,
    @CurrentUser("role") actorRole: string,
    @Param("id") id: string,
    @Body()
    body: unknown
  ) {
    const data = await validateLawyerUpdateInput(body, PatchLawyerDto);
    return this.lawyerService.update(tenantId, id, data, { userId: actorUserId, role: actorRole });
  }

  // Avukat pasifleştir (L1A: fiziksel silme değil, isActive=false)
  // H1: sorumlu olduğu dosya varsa body.replacementLawyerId ZORUNLU (service'te doğrulanır).
  @Delete(":id")
  @UseGuards(OfficeF01AuthorizationGuard)
  delete(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() body?: { replacementLawyerId?: string }
  ) {
    return this.lawyerService.delete(tenantId, id, { userId }, body?.replacementLawyerId);
  }

  // Sıralama güncelle
  @Put("order/update")
  @UseGuards(OfficeF01AuthorizationGuard)
  updateOrder(
    @CurrentUser("tenantId") tenantId: string,
    @Body() data: { lawyerIds: string[] },
    @CurrentUser("id") actorUserId?: string,
    @CurrentUser("role") actorRole?: string,
  ) {
    return actorUserId
      ? this.lawyerService.updateOrder(tenantId, data.lawyerIds, { userId: actorUserId, role: actorRole })
      : this.lawyerService.updateOrder(tenantId, data.lawyerIds);
  }

  // Varsayılanları ayarla
  @Put("defaults/set")
  @UseGuards(OfficeF01AuthorizationGuard)
  setDefaults(
    @CurrentUser("tenantId") tenantId: string,
    @Body() data: { lawyerIds: string[] },
    @CurrentUser("id") actorUserId?: string,
    @CurrentUser("role") actorRole?: string,
  ) {
    return actorUserId
      ? this.lawyerService.setDefaults(tenantId, data.lawyerIds, { userId: actorUserId, role: actorRole })
      : this.lawyerService.setDefaults(tenantId, data.lawyerIds);
  }
}
