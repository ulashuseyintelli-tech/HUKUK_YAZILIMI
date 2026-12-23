import { ForbiddenException } from '@nestjs/common';
import { isUsableApproverCard } from '../../../common/approval-identity';
import { ClientFinancialDisclosureApprovalPolicy } from '../client-financial-disclosure-approval.policy';
import { isPayoutApprover, PayoutApprovalPolicy } from '../client-payout-approval.policy';
import { isDirectOfficeApprover } from '../office-approval-availability';
import { OfficeApprovalService } from '../office-approval.service';

/**
 * FINAL R03 / B03-c (owner kararı: "Sayılmasın") — avukat kartı pasif (ya da başka büronun kartı) olan hesap onaycı
 * sayılmaz. Saf yüklem + politika testleri (DB yok); gerçek HTTP yüzeyleri: `passive-lawyer-card-approver.http.db-gated…`.
 * Ayrıca karar yollarının kart etkinliğini GERÇEKTEN okuduğu (seçimde `isActive` + `tenantId`) burada kilitlenir:
 * alan okunmazsa yüklem o denetimi atlar, bu yüzden okuma sessizce düşürülemez.
 */
const T = 't1';
type Card = { lawyerRank: string; canApproveOfficeActions: boolean; tenantId?: string; isActive?: boolean };
const card = (over: Partial<Card> = {}): Card => ({ lawyerRank: 'PARTNER', canApproveOfficeActions: false, tenantId: T, isActive: true, ...over });
const account = (lawyer: Card | null) => ({ id: 'u1', tenantId: T, isActive: true, role: 'USER', staffMember: null, lawyer });

/** Yalnız `user.findUnique` olan taklit: istenen seçim de saklanır. */
const dbOf = (row: unknown) => {
  const findUnique = jest.fn().mockResolvedValue(row);
  return { prisma: { user: { findUnique } } as never, findUnique };
};
const selectedCardFields = (args: { include?: { lawyer: { select: object } }; select?: { lawyer: { select: object } } }) =>
  Object.keys((args.include ?? args.select)!.lawyer.select).sort();

const UNUSABLE: Array<[string, Card | null]> = [
  ['kart yok', null],
  ['kart pasif', card({ isActive: false })],
  ['kart başka büronun', card({ tenantId: 't2' })],
  ['kart pasif, yetki verilmiş avukat', card({ lawyerRank: 'LAWYER', canApproveOfficeActions: true, isActive: false })],
  ['kart pasif yönetici', card({ lawyerRank: 'MANAGER', isActive: false })],
];

describe('B03-c — onaycı kartı yüklemi', () => {
  it('aynı büronun etkin kartı geçer; kart yok / pasif / başka büro geçmez', () => {
    expect(isUsableApproverCard(card(), T)).toBe(true);
    for (const [label, value] of UNUSABLE) expect([label, isUsableApproverCard(value, T)]).toEqual([label, false]);
  });

  it.each(UNUSABLE)('%s → genel onay, ödeme onayı ve mali bildirim onayı için onaycı DEĞİL', async (_label, value) => {
    const row = account(value);
    expect(isDirectOfficeApprover(row, T)).toBe(false);
    expect(isPayoutApprover(row, T)).toBe(false);
    expect(await new PayoutApprovalPolicy(dbOf(row).prisma).isEligible('u1', T)).toBe(false);
    await expect(new PayoutApprovalPolicy(dbOf(row).prisma).assertEligible('u1', T)).rejects.toThrow(ForbiddenException);
    expect(await new ClientFinancialDisclosureApprovalPolicy(dbOf(row).prisma).isEligible('u1', T)).toBe(false);
    expect(await new OfficeApprovalService(dbOf(row).prisma, {} as never).isApproverEligible('u1', T)).toBe(false);
  });

  it('kartı etkin ortak / yetki verilmiş avukat her üçünde, etkin yönetici yalnız ödeme ve mali bildirimde onaycıdır (rütbe kuralı DEĞİŞMEZ)', async () => {
    const outcome = async (value: Card) => {
      const row = account(value);
      return [
        await new OfficeApprovalService(dbOf(row).prisma, {} as never).isApproverEligible('u1', T),
        await new PayoutApprovalPolicy(dbOf(row).prisma).isEligible('u1', T),
        await new ClientFinancialDisclosureApprovalPolicy(dbOf(row).prisma).isEligible('u1', T),
      ];
    };
    expect(await outcome(card())).toEqual([true, true, true]);
    expect(await outcome(card({ lawyerRank: 'LAWYER', canApproveOfficeActions: true }))).toEqual([true, true, true]);
    expect(await outcome(card({ lawyerRank: 'MANAGER' }))).toEqual([false, true, true]);
    expect(await outcome(card({ lawyerRank: 'LAWYER' }))).toEqual([false, false, false]);
  });

  it('karar yolları kart etkinliğini ve kartın bürosunu veritabanından OKUR', async () => {
    const service = dbOf(account(card()));
    await new OfficeApprovalService(service.prisma, {} as never).isApproverEligible('u1', T);
    const payout = dbOf(account(card()));
    await new PayoutApprovalPolicy(payout.prisma).isEligible('u1', T);
    const disclosure = dbOf(account(card()));
    await new ClientFinancialDisclosureApprovalPolicy(disclosure.prisma).isEligible('u1', T);
    for (const { findUnique } of [service, payout, disclosure]) {
      expect(selectedCardFields(findUnique.mock.calls[0][0])).toEqual(['canApproveOfficeActions', 'isActive', 'lawyerRank', 'tenantId']);
    }
  });
});
