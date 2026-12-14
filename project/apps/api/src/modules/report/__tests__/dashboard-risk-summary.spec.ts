import { ReportService } from '../report.service';

describe('Dashboard risk summary', () => {
  it.each([
    [0, 0, 0],
    [0, 3, 100],
    [3, 0, 0],
    [2, 1, 33],
  ])('counts %i classified and %i unassigned cases once', async (assigned, unassigned, percentage) => {
    const buckets = [
      { riskId: 'high', _count: { id: assigned }, _sum: { principalAmount: 20 } },
      { riskId: null, _count: { id: unassigned }, _sum: { principalAmount: 0 } },
    ].filter((row) => row._count.id > 0);
    const prisma = {
      lookupRisk: { findMany: jest.fn().mockResolvedValue([{ id: 'high', code: 'YUKSEK', name: 'Yüksek' }]) },
      case: { groupBy: jest.fn().mockResolvedValue(buckets) },
    };
    const service = new ReportService(prisma as any, {} as any, {} as any);
    const result = await service.getRiskSummary('office-a');
    expect(prisma.case.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      by: ['riskId'],
      where: { tenantId: 'office-a', caseStatus: { in: ['DERDEST', 'ISLEMDE', 'DERKENAR'] } },
    }));
    expect(result.totalActive).toBe(assigned + unassigned);
    expect(result.summary.unassigned).toBe(unassigned);
    expect(result.distribution.find(row => row.code === 'BELIRSIZ')).toMatchObject({
      count: unassigned, percentage,
    });
  });
});
