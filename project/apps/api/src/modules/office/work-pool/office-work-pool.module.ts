import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { OfficeWorkPoolReader } from './office-work-pool-reader.service';
import { OfficeWorkPoolResolverService } from './office-work-pool-resolver.service';
import { OFFICE_WORK_POOL_READ_PORT, OfficeWorkPoolPrismaRepository } from './office-work-pool.repository';

@Module({
  imports: [PrismaModule],
  providers: [
    { provide: OFFICE_WORK_POOL_READ_PORT, useClass: OfficeWorkPoolPrismaRepository },
    OfficeWorkPoolResolverService,
    OfficeWorkPoolReader,
  ],
  exports: [OfficeWorkPoolReader],
})
export class OfficeWorkPoolModule {}
