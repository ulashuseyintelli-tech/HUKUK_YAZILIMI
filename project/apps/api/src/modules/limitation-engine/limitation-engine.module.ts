import { Module } from '@nestjs/common';
import { LimitationEngineService } from './limitation-engine.service';
import { LimitationEngineController } from './limitation-engine.controller';
import { LimitationWarningService } from './limitation-warning.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { CaseViewScopeModule } from '../case/case-view-scope.module';

@Module({
  imports: [PrismaModule, CaseViewScopeModule],
  controllers: [LimitationEngineController],
  providers: [LimitationEngineService, LimitationWarningService],
  exports: [LimitationEngineService],
})
export class LimitationEngineModule {}
