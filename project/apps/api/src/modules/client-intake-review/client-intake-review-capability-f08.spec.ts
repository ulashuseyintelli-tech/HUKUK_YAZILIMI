/**
 * F08 R03 PR-5 (§3.12) — çağıranın kendi inceleme yetkisini okuyan dar uç.
 *
 * Kurallar: yalnız `{ canReview }` döner; karar yazma kapısıyla aynı sırayı izler (kimlik → rol →
 * inceleme izni); VIEWER ve tanınmayan rol izin kaydına bakılmadan kapalıdır; rol adı (ADMIN dahil)
 * tek başına yetki vermez; yetki yalnız çağıranın kimliğiyle sorulur.
 */
import { ClientIntakeReviewController } from './client-intake-review.controller';
import { CLIENT_WORKSPACE_COMMAND, runAuthorizedClientWorkspaceCommand } from '../client/client-workspace-command-authority';

function build(authorized: boolean | Error) {
  const reviewAuthorization = {
    isAuthorized: jest.fn(async () => {
      if (authorized instanceof Error) throw authorized;
      return authorized;
    }),
  };
  const service = {} as any;
  const audit = { log: jest.fn(), logInTransaction: jest.fn() } as any;
  const controller = new ClientIntakeReviewController(service, reviewAuthorization as any, audit);
  return { controller, reviewAuthorization, audit };
}
const req = (user: Record<string, unknown>) => ({ user }) as any;

describe('GET /client-intake-review-capability (F08 PR-5)', () => {
  it.each(['USER', 'ADMIN'])('izinli %s: canReview=true; yalnız çağıranın kimliği sorulur', async (role) => {
    const { controller, reviewAuthorization, audit } = build(true);
    await expect(controller.getReviewCapability(req({ id: 'user-1', tenantId: 'tenant-1', role }))).resolves.toEqual({ canReview: true });
    expect(reviewAuthorization.isAuthorized).toHaveBeenCalledTimes(1);
    expect(reviewAuthorization.isAuthorized).toHaveBeenCalledWith('user-1', 'tenant-1');
    expect(audit.log).not.toHaveBeenCalled();
    expect(audit.logInTransaction).not.toHaveBeenCalled();
  });

  it.each(['USER', 'ADMIN'])('izinsiz %s: canReview=false (rol adı tek başına yetki vermez)', async (role) => {
    const { controller } = build(false);
    await expect(controller.getReviewCapability(req({ id: 'user-1', tenantId: 'tenant-1', role }))).resolves.toEqual({ canReview: false });
  });

  it.each(['VIEWER', 'BILINMEYEN', undefined])('rol %s: izin kaydı olsa da canReview=false ve izin sorgulanmaz', async (role) => {
    const { controller, reviewAuthorization } = build(true);
    await expect(controller.getReviewCapability(req({ id: 'user-1', tenantId: 'tenant-1', role }))).resolves.toEqual({ canReview: false });
    expect(reviewAuthorization.isAuthorized).not.toHaveBeenCalled();
  });

  it.each([
    { tenantId: 'tenant-1', role: 'USER' },
    { id: 'user-1', role: 'USER' },
    { id: '  ', tenantId: 'tenant-1', role: 'USER' },
  ])('eksik kimlik %p: canReview=false ve izin sorgulanmaz', async (user) => {
    const { controller, reviewAuthorization } = build(true);
    await expect(controller.getReviewCapability(req(user))).resolves.toEqual({ canReview: false });
    expect(reviewAuthorization.isAuthorized).not.toHaveBeenCalled();
  });

  it('yetki okuması hata verirse "yetkili" uydurulmaz: hata çağırana taşınır', async () => {
    const { controller } = build(new Error('sentetik okuma hatası'));
    await expect(controller.getReviewCapability(req({ id: 'user-1', tenantId: 'tenant-1', role: 'USER' }))).rejects.toThrow('sentetik okuma hatası');
  });

  it('yanıt yalnız canReview alanını taşır', async () => {
    const { controller } = build(true);
    const body = await controller.getReviewCapability(req({ id: 'user-1', tenantId: 'tenant-1', role: 'USER' }));
    expect(Object.keys(body)).toEqual(['canReview']);
  });
});

/**
 * EŞLİK: yetki ucu, karar yazma kapısının (`runAuthorizedClientWorkspaceCommand`, INTAKE_REVIEW sınıfı)
 * verdiği kararla AYNI sonucu döner. İki yol ayrı yazıldığı için biri değişip diğeri unutulursa ekran
 * "yetkili" derken yazma ucu reddeder (ya da tersi); bu matris o sapmayı yakalar.
 */
describe('yetki ucu ↔ yazma kapısı eşliği (F08 PR-5)', () => {
  const roles = ['ADMIN', 'USER', 'VIEWER', 'BILINMEYEN', undefined];
  const commands = [
    CLIENT_WORKSPACE_COMMAND.INTAKE_REVIEW_CLAIM,
    CLIENT_WORKSPACE_COMMAND.INTAKE_REVIEW_FIELD_DECIDE,
    CLIENT_WORKSPACE_COMMAND.INTAKE_REVIEW_SUBMISSION_REJECT,
  ];
  const matrix = roles.flatMap((role) => [true, false].flatMap((authority) => commands.map((command) => ({ role, authority, command }))));

  it.each(matrix)('$role / izin=$authority / $command', async ({ role, authority, command }) => {
    const { controller } = build(authority);
    const capability = await controller.getReviewCapability(req({ id: 'user-1', tenantId: 'tenant-1', role }));

    let writeAllowed = true;
    try {
      await runAuthorizedClientWorkspaceCommand(
        {
          isApproverEligible: async () => true, // aktarım eşiği inceleme sınıfına yetki VERMEZ
          isIntakeReviewAuthorized: async () => authority,
          auditLog: async () => undefined,
        } as any,
        { userId: 'user-1', tenantId: 'tenant-1', role } as any,
        { tenantId: 'tenant-1', clientId: 'client-1', commandType: command } as any,
        async () => 'ok',
      );
    } catch {
      writeAllowed = false;
    }
    expect(capability.canReview).toBe(writeAllowed);
  });
});
