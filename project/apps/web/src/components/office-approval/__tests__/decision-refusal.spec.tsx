import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// FINAL R03 / K-EK-11 (S04-B1) — karar reddinin nedeni sunucunun `code` alanından okunur; ham durum adı ve kod öneki ekrana çıkmaz.
vi.mock('@/lib/api/office-approval', () => ({
  officeApprovalApi: { approve: vi.fn(), reject: vi.fn(), requestRevision: vi.fn(), approveWithChanges: vi.fn(), cancel: vi.fn() },
}));
import { officeApprovalApi, type OfficeApprovalDetail } from '@/lib/api/office-approval';
import { OfficeApprovalDecisionActions } from '../OfficeApprovalDecisionActions';
import { DECISION_REFUSAL_TEXT } from '../decision-refusal';

const DETAIL = {
  id: 'req1', actionCode: 'CHANGE_STATUS', targetType: 'LegalCase', targetRef: 'case-1', status: 'PENDING_APPROVAL',
  executionStatus: 'NOT_RUN', requesterUserId: 'talep-1', approverUserId: null, hasReplacement: false, reason: null,
  createdAt: '2026-12-01T09:00:00Z', decidedAt: null, expiresAt: null, independentApproverCount: 1, canDecide: true, canCancel: false,
  savedIntent: {}, payloadHash: 'h', replacementSavedIntent: null, replacementPayloadHash: null, decisionNote: null, executedAt: null,
} as OfficeApprovalDetail;
/** Web istemcisinin 4xx hatası: ileti + durum + gövde. */
const refused = (status: number, code: string | undefined, message: string) =>
  Object.assign(new Error(message), { status, body: { statusCode: status, message, ...(code ? { code } : {}) } });

async function approveRefusedWith(error: unknown) {
  vi.mocked(officeApprovalApi.approve).mockRejectedValueOnce(error);
  const onDecided = vi.fn();
  const view = render(<OfficeApprovalDecisionActions detail={DETAIL} currentUserId="onayci-1" onDecided={onDecided} />);
  fireEvent.click(screen.getByRole('button', { name: 'Onayla' }));
  fireEvent.click(screen.getByRole('button', { name: 'Onayla' }));
  const text = (await screen.findByRole('alert')).textContent;
  expect(await screen.findByRole('button', { name: 'Onayla' })).toBeEnabled();
  expect(onDecided).not.toHaveBeenCalled();
  view.unmount();
  return text;
}

beforeEach(() => vi.mocked(officeApprovalApi.approve).mockReset());

describe('karar reddi — neden kodundan açık metin', () => {
  it.each([
    [409, 'OFFICE_APPROVAL_STATUS_CONFLICT', "Onay talebi 'APPROVED' durumunda; 'PENDING_APPROVAL' bekleniyordu.", /zaten sonuçlandı.*Yenile/],
    [409, 'OFFICE_APPROVAL_CONCURRENT_CHANGE', 'Talep eszamanli degistirildi; karar uygulanmadi.', /aynı anda değişti; kararınız uygulanmadı.*Yenile/],
    [400, 'SELF_APPROVAL_FORBIDDEN', 'SELF_APPROVAL_FORBIDDEN: Kendi talebinizi onaylayamaz/reddedemezsiniz.', /^Kendi talebiniz ya da oluşturduğunuz masraf için karar veremezsiniz\. .*başka bir onaycı/],
    // Aynı kod, talebi başkasının açtığı ama masrafı karar verenin oluşturduğu işte de gelir: metin bu nedeni de söylemeli.
    [400, 'SELF_APPROVAL_FORBIDDEN', 'SELF_APPROVAL_FORBIDDEN: Kendi masraf talebinizi onaylayamazsınız.', /oluşturduğunuz masraf için karar veremezsiniz/],
    [400, 'OFFICE_APPROVAL_CHANGES_NOT_SUPPORTED', 'Tahsilat iptal onayi degistirerek onaylanamaz.', /değiştirilerek onaylanamaz.*Revizyon isteyin/],
    [403, 'OFFICE_APPROVAL_NOT_ELIGIBLE', 'Onay yetkisi yok (aktif, aynı tenant, PARTNER veya yetkilendirilmiş avukat gerekir).', /onay yetkiniz yok.*Ortak Avukat/],
  ])('%s %s: neden ve yapılacak iş yazar, sunucunun ham metni görünmez', async (status, code, message, expected) => {
    const text = await approveRefusedWith(refused(status, code, message));
    expect(text).toMatch(expected);
    expect(text).not.toMatch(/APPROVED|PENDING_APPROVAL|SELF_APPROVAL_FORBIDDEN|PARTNER|tenant|degistir|eszamanli/);
  });

  it('tahsilatsız "tahsil edildi" onayı reddedilince sunucunun açık metni görünür (soru 41-A)', async () => {
    const message = 'Bu kalem "tahsil edildi" yapılamaz: tutarının tamamını karşılayan, onaylı ve mahsubu yapılmış tahsilat kaydı yok. Önce tahsilatı dosyaya kaydedin.';
    expect(await approveRefusedWith(refused(409, 'CLAIM_ITEM_COLLECTED_WITHOUT_COLLECTION', message))).toBe(message);
  });

  it('süresi dolan ve geri alınan devir ayrı ayrı görünür (sunucunun açık metni)', async () => {
    for (const [code, message] of [
      ['APPROVAL_DELEGATION_EXPIRED', 'Onay yetkisi yok: size verilen onay devrinin süresi doldu.'],
      ['APPROVAL_DELEGATION_REVOKED', 'Onay yetkisi yok: size verilen onay devri geri alındı.'],
    ]) expect(await approveRefusedWith(refused(403, code, message))).toBe(message);
  });

  it('kodsuz ya da tanınmayan kodlu rette sunucu iletisi aynen kalır; ileti de yoksa genel metin yazar', async () => {
    expect(await approveRefusedWith(refused(403, undefined, 'Sunucu nedeni.'))).toBe('Sunucu nedeni.');
    expect(await approveRefusedWith(refused(403, 'YENI_KOD', 'Sunucu nedeni.'))).toBe('Sunucu nedeni.');
    expect(await approveRefusedWith({})).toBe('İşlem başarısız oldu');
  });

  it('ekranın tanıdığı her kod sunucunun kod listesinde vardır', () => {
    const source = readFileSync(resolvePath(__dirname, '../../../../../api/src/modules/office-approval/office-approval-refusal.ts'), 'utf8');
    const known = new Set([...source.matchAll(/^ {2}'([A-Z_]+)',$/gm)].map(([, code]) => code));
    expect(DECISION_REFUSAL_TEXT.size).toBeGreaterThan(0);
    for (const code of DECISION_REFUSAL_TEXT.keys()) expect([code, known.has(code)]).toEqual([code, true]);
  });
});
