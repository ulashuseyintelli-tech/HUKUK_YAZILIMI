import { randomUUID } from "node:crypto";
import { Body, Controller, Get, Param, Post, Request, UseGuards } from "@nestjs/common";
import { getRequestId } from "../../../common/request-id.middleware";
import { CurrentUser } from "../decorators/current-user.decorator";
import { AdminGuard } from "../guards/admin.guard";
import { JwtAuthGuard } from "../guards/jwt-auth.guard";
import { ViewerWriteDenyGuard } from "../guards/viewer-write-deny.guard";
import { ReopenLawyerAccountDto } from "./dto/reopen-lawyer-account.dto";
import { LawyerAccountReopenService } from "./lawyer-account-reopen.service";

/** K-EK-10: yollar personeldeki `/staff/:id/account-reopen*` uçlarının avukat karşılığıdır. */
@Controller("lawyers")
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard, AdminGuard)
export class LawyerAccountReopenController {
  constructor(private readonly accounts: LawyerAccountReopenService) {}

  /** Çağrıldığı yerler: Büro ayarları → avukat kartı (LawyerAccountReopenCard). */
  @Get(":id/account-reopen-review")
  review(@CurrentUser("id") id: string, @CurrentUser("tenantId") tenantId: string, @Param("id") lawyerId: string) {
    return this.accounts.review({ id, tenantId }, lawyerId);
  }

  /** Çağrıldığı yerler: Büro ayarları → avukat kartı (LawyerAccountReopenCard). */
  @Post(":id/account-reopen")
  reopen(
    @CurrentUser("id") id: string,
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") lawyerId: string,
    @Body() body: ReopenLawyerAccountDto,
    @Request() req: any,
  ) {
    return this.accounts.reopen({ id, tenantId }, lawyerId, body, getRequestId(req) ?? randomUUID());
  }
}
