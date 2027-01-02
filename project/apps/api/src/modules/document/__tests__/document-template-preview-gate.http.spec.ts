import { ValidationPipe, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseViewScopeGuard } from '../../case/case-view-scope.guard';
import { DocumentController } from '../document.controller';
import { DocumentService } from '../document.service';
import { DocumentTemplateService } from '../document-template.service';
import { PREVIEW_NOTICE } from '../../template-engine/approval-preview';

/**
 * Şablon önizlemesi istekteki serbest değişkenleri basar: ilam / kira bilgisi, elle yazılan kimlik numarası ve erişim izi
 * denetlenmez. Takip talebi, ödeme emri ve icra emri bu yoldan üretilmez (S24). Kişiler sentetiktir.
 */
describe('POST /documents/templates/:code/preview — takip belgeleri kapalı (HTTP)', () => {
  const CONTENT = '{{creditor.name}} {{creditor.identityNo}}';
  const category: Record<string, string> = {
    TAKIP_TALEBI_GENEL: 'TAKIP_TALEBI', TAKIP_TALEBI_NAFAKA: 'TAKIP_TALEBI', ODEME_EMRI_NAFAKA: 'ODEME_EMRI', OZEL_1: 'TAKIP_TALEBI', OZEL_ICRA_EMRI: 'DIGER',
    HACIZ_BANKA: 'HACIZ_MUZEKKERESI', SATIS_1: 'SATIS_ILANI', REDDIYAT_1: 'REDDIYAT',
  };
  let app: INestApplication;
  let role = 'USER';

  beforeAll(async () => {
    const templates = { findUnique: async ({ where }: { where: { code: string } }) => ({ code: where.code, name: where.code, category: category[where.code], templateContent: CONTENT }) };
    const moduleRef = await Test.createTestingModule({
      controllers: [DocumentController],
      providers: [
        DocumentTemplateService, { provide: DocumentService, useValue: {} }, { provide: AuditService, useValue: {} },
        { provide: PrismaService, useValue: { documentTemplate: templates } },
      ],
    })
      .overrideGuard(JwtAuthGuard).useValue({ canActivate: (context: ExecutionContext) => { context.switchToHttp().getRequest().user = { id: 'u', role, tenantId: 't' }; return true; } })
      .overrideGuard(CaseViewScopeGuard).useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterAll(() => app.close());

  const preview = (code: string) =>
    request(app.getHttpServer()).post(`/documents/templates/${code}/preview`).send({ creditor: { name: 'Sentetik Kişi', identityNo: '10000000146' } });

  it.each(['VIEWER', 'USER'].flatMap((who) => ['TAKIP_TALEBI_GENEL', 'TAKIP_TALEBI_NAFAKA', 'ODEME_EMRI_NAFAKA', 'OZEL_1', 'OZEL_ICRA_EMRI'].map((code) => [who, code])))(
    '%s: %s önizlenmez; neden ve yol yazılır, numara yanıta girmez', async (who, code) => {
      role = who;
      const res = await preview(code);
      expect([res.status, res.body.code]).toEqual([400, 'TEMPLATE_PREVIEW_CASE_DOCUMENT']);
      expect(res.body.message).toContain('dosya sayfasından');
      expect(JSON.stringify(res.body)).not.toContain('10000000146');
    });

  it.each(['VIEWER', 'USER'].flatMap((who) => ['HACIZ_BANKA', 'SATIS_1'].map((code) => [who, code])))('%s: %s önizlemesi, üretilen belge gibi taslak ibaresiyle başlar', async (who, code) => {
    role = who;
    const res = await preview(code);
    expect([res.status, res.body.content]).toEqual([201, `${PREVIEW_NOTICE}\n\nSentetik Kişi 10000000146`]);
  });

  it('öteki şablonların önizlemesi değişmez', async () => {
    role = 'VIEWER';
    const res = await preview('REDDIYAT_1');
    expect([res.status, res.body.content]).toEqual([201, 'Sentetik Kişi 10000000146']);
  });
});
