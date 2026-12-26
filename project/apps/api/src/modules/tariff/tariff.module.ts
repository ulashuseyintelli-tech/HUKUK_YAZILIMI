import { Module } from '@nestjs/common';
import { TariffService } from './tariff.service';
import { TariffChangeService } from './tariff-change.service';
import { TariffController } from './tariff.controller';
import { GazetteWatcherService } from './gazette-watcher.service';

@Module({
  providers: [TariffService, TariffChangeService, GazetteWatcherService],
  controllers: [TariffController],
  exports: [TariffService, GazetteWatcherService],
})
export class TariffModule {}
