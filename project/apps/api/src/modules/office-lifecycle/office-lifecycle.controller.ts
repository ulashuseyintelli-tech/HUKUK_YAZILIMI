import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from "@nestjs/common";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { OfficeF01AuthorizationGuard } from "../office-approval/office-f01-authorization.guard";
import { OfficeLifecycleService } from "./office-lifecycle.service";
import { cardType, exactFields } from "./transfer-command";

type Actor = { id: string; tenantId: string };
type Path = { type: string; id: string };
function context(actor: Actor, path: Path, query: unknown) {
  exactFields(query ?? {}, []);
  return { tenantId: actor.tenantId, actorUserId: actor.id, cardType: cardType(path.type), cardId: path.id };
}

@Controller("office-lifecycle/people/:type/:id")
@UseGuards(JwtAuthGuard, OfficeF01AuthorizationGuard)
export class OfficeLifecycleController {
  constructor(private readonly lifecycle: OfficeLifecycleService) {}

  /** Çağrıldığı yerler: GET /office-lifecycle/people/:type/:id/open-work. */
  @Get("open-work")
  openWork(@CurrentUser() actor: Actor, @Param() path: Path, @Query() query: unknown) {
    return this.lifecycle.openWork(context(actor, path, query));
  }

  /** Çağrıldığı yerler: GET /office-lifecycle/people/:type/:id/transfer-history. */
  @Get("transfer-history")
  transferHistory(@CurrentUser() actor: Actor, @Param() path: Path, @Query() query: unknown) {
    return this.lifecycle.transferHistory(context(actor, path, query));
  }

  /** Çağrıldığı yerler: POST /office-lifecycle/people/:type/:id/freeze-access. */
  @Post("freeze-access")
  @HttpCode(200)
  freezeAccess(@CurrentUser() actor: Actor, @Param() path: Path, @Query() query: unknown, @Body() body: unknown) {
    exactFields(body ?? {}, []);
    return this.lifecycle.freezeAccess(context(actor, path, query));
  }

  /** Çağrıldığı yerler: POST /office-lifecycle/people/:type/:id/transfer. */
  @Post("transfer")
  @HttpCode(200)
  transfer(@CurrentUser() actor: Actor, @Param() path: Path, @Query() query: unknown, @Body() body: unknown) {
    return this.lifecycle.transfer(context(actor, path, query), body);
  }

  /** Çağrıldığı yerler: POST /office-lifecycle/people/:type/:id/complete. */
  @Post("complete")
  @HttpCode(200)
  complete(@CurrentUser() actor: Actor, @Param() path: Path, @Query() query: unknown, @Body() body: unknown) {
    exactFields(body ?? {}, []);
    return this.lifecycle.complete(context(actor, path, query));
  }
}
