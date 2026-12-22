import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, UseGuards } from "@nestjs/common";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { OfficeF01AuthorizationGuard } from "../office-approval/office-f01-authorization.guard";
import { cardType, exactFields } from "../office-lifecycle/transfer-command";
import { PersonAbsenceService } from "./person-absence.service";
import { AbsenceTransferService } from "./absence-transfer.service";

type Actor = { id: string; tenantId: string };
type Path = { type: string; id: string };
type Period = Path & { absenceId: string };
function context(user: Actor, query: unknown) {
  exactFields(query ?? {}, []);
  return { actorUserId: user.id, tenantId: user.tenantId };
}
function person(user: Actor, path: Path, query: unknown) {
  return { ...context(user, query), cardType: cardType(path.type), cardId: path.id };
}

@Controller("office-lifecycle/people")
@UseGuards(JwtAuthGuard)
export class PersonAbsenceController {
  constructor(private readonly periods: PersonAbsenceService, private readonly transfers: AbsenceTransferService) {}

  /** Çağrıldığı yerler: GET /office-lifecycle/people/on-leave. */
  @Get("on-leave")
  @UseGuards(OfficeF01AuthorizationGuard)
  onLeave(@CurrentUser() user: Actor, @Query() query: unknown) {
    return this.periods.onLeave(context(user, query));
  }

  /** Çağrıldığı yerler: GET /office-lifecycle/people/me/absences. */
  @Get("me/absences")
  mine(@CurrentUser() user: Actor, @Query() query: unknown) {
    return this.periods.read(context(user, query));
  }

  /** Çağrıldığı yerler: GET /office-lifecycle/people/:type/:id/absences. */
  @Get(":type/:id/absences")
  list(@CurrentUser() user: Actor, @Param() path: Path, @Query() query: unknown) {
    return this.periods.read(person(user, path, query));
  }

  /** Çağrıldığı yerler: POST /office-lifecycle/people/:type/:id/absences. */
  @Post(":type/:id/absences")
  @UseGuards(OfficeF01AuthorizationGuard)
  create(@CurrentUser() user: Actor, @Param() path: Path, @Query() query: unknown, @Body() body: unknown) {
    return this.periods.create(person(user, path, query), body);
  }

  /** Çağrıldığı yerler: PUT /office-lifecycle/people/:type/:id/absences/:absenceId. */
  @Put(":type/:id/absences/:absenceId")
  @UseGuards(OfficeF01AuthorizationGuard)
  update(@CurrentUser() user: Actor, @Param() path: Period, @Query() query: unknown, @Body() body: unknown) {
    return this.periods.update(person(user, path, query), path.absenceId, body);
  }

  /** Çağrıldığı yerler: POST /office-lifecycle/people/:type/:id/absences/:absenceId/cancel. */
  @Post(":type/:id/absences/:absenceId/cancel")
  @HttpCode(200)
  @UseGuards(OfficeF01AuthorizationGuard)
  cancel(@CurrentUser() user: Actor, @Param() path: Period, @Query() query: unknown, @Body() body: unknown) {
    return this.periods.cancel(person(user, path, query), path.absenceId, body);
  }

  /** Çağrıldığı yerler: GET /office-lifecycle/people/:type/:id/absences/:absenceId/open-work. */
  @Get(":type/:id/absences/:absenceId/open-work")
  @UseGuards(OfficeF01AuthorizationGuard)
  openWork(@CurrentUser() user: Actor, @Param() path: Period, @Query() query: unknown) {
    return this.transfers.openWork(person(user, path, query), path.absenceId);
  }

  /** Çağrıldığı yerler: POST /office-lifecycle/people/:type/:id/absences/:absenceId/transfer. */
  @Post(":type/:id/absences/:absenceId/transfer")
  @HttpCode(200)
  @UseGuards(OfficeF01AuthorizationGuard)
  transfer(@CurrentUser() user: Actor, @Param() path: Period, @Query() query: unknown, @Body() body: unknown) {
    return this.transfers.transfer(person(user, path, query), path.absenceId, body);
  }
}
