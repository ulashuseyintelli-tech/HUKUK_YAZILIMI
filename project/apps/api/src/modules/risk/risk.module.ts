import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { RiskService } from "./risk.service";
import { RiskController } from "./risk.controller";
import { InterestEngineModule } from "../interest-engine/interest-engine.module";
import { CaseViewScopeModule } from "../case/case-view-scope.module";

@Module({
  imports: [CaseViewScopeModule, PrismaModule, InterestEngineModule],
  controllers: [RiskController],
  providers: [RiskService],
  exports: [RiskService],
})
export class RiskModule {}
