import { ExecutionContext, INestApplication, ModuleMetadata } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AllExceptionsFilter } from '../../modules/error-log/filters/all-exceptions.filter';
import { JwtAuthGuard } from '../../modules/auth/guards/jwt-auth.guard';

/**
 * Gerçek denetleyici + gerçek hata süzgeci ile küçük HTTP uygulaması. Hata günlüğüne yazılanlar `errorLog` içinde toplanır:
 * beklenen ret (bağlantı kurulu değil, hesaplanamadı) sunucu hatası sayılmamalıdır.
 */
export async function refusalHttpApp(metadata: ModuleMetadata): Promise<{ app: INestApplication; errorLog: unknown[]; http: () => request.SuperTest<request.Test> }> {
  const errorLog: unknown[] = [];
  const module = await Test.createTestingModule(metadata).overrideGuard(JwtAuthGuard).useValue({
    canActivate: (ctx: ExecutionContext) => {
      ctx.switchToHttp().getRequest().user = { tenantId: 'buro-sentetik', id: 'kisi-sentetik', role: 'LAWYER' };
      return true;
    },
  }).compile();
  const app = module.createNestApplication();
  app.useLogger(false);
  app.useGlobalFilters(new AllExceptionsFilter({ log: async (entry: unknown) => { errorLog.push(entry); } } as never, { shouldPersist: () => false } as never));
  await app.init();
  return { app, errorLog, http: () => request(app.getHttpServer()) as never };
}
