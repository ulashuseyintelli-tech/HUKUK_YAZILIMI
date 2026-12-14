import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { AllowViewerReadOnlyPost } from '../modules/auth/guards/viewer-write-deny.guard';
import { F03ReadGuard } from './f03-read.guard';
import * as policy from './f03-boundary';
import * as fields from './f03-read-fields';

jest.mock('./f03-boundary', () => ({ limited: true }));
class Routes {
  @AllowViewerReadOnlyPost() preview() {}
  regular() {}
}
const guard = new F03ReadGuard();
const ctx = (method?: string, preview = false) => ({
  switchToHttp: () => ({ getRequest: () => ({ method }) }),
  getHandler: () => (preview ? Routes.prototype.preview : Routes.prototype.regular),
}) as unknown as ExecutionContext;

describe('restricted F03 reads', () => {
  it.each(['GET','HEAD','OPTIONS'])('permits %s before independent object checks', method => {
    expect(guard.canActivate(ctx(method))).toBe(true);
  });
  it.each(['POST','PATCH','DELETE','PUT',undefined])('denies %s on non-preview routes', method => {
    expect(() => guard.canActivate(ctx(method))).toThrow(ForbiddenException);
  });
  it('permits only the explicitly marked POST preview', () => {
    expect(guard.canActivate(ctx('POST', true))).toBe(true);
    expect(() => guard.canActivate(ctx('DELETE', true))).toThrow(ForbiddenException);
  });
  it('leaves the standard profile to the existing application guards', () => {
    const original = policy.limited;
    try {
      Object.assign(policy, { limited: false });
      expect(guard.canActivate(ctx('POST'))).toBe(true);
    } finally { Object.assign(policy, { limited: original }); }
  });
  it('omits payloads, secrets and raw recipient identifiers', () => {
    const projections = JSON.stringify(fields);
    for (const col of ['metadata','rawData','idempotencyKey','iban','counterpartyIban','recipient','recipientName','accountNo','content','note','resultData','errorMessage','reason','approvalRef']) {
      expect(projections).not.toContain('"' + col + '":');
    }
  });
});
