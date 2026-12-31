import { Module } from '@nestjs/common';
import { PrismaModule } from '@/prisma/prisma.module';
import { OwnerConfirmationController } from './owner-confirmation.controller';
import { OwnerConfirmationService } from './owner-confirmation.service';

@Module({ imports: [PrismaModule], controllers: [OwnerConfirmationController], providers: [OwnerConfirmationService] })
export class OwnerConfirmationModule {}
