import { CalcPreviewService } from '../calc-preview.service';

/** Masraf tarifesi yokken yanıt tarife yılı bildirmez, izleme kaydı eksik toplam yazmaz (KAYNAK-2027 taraması). */
function setup(fee: object) {
  const trace = new Proxy({ setResult: jest.fn() } as Record<string, jest.Mock>, { get: (target, key: string) => (target[key] ??= jest.fn()) });
  const interest = { previewCalculation: jest.fn().mockResolvedValue({
    success: true, data: { estimatedInterest: 777.43, segments: [] }, versions: { engineVersion: 'e', ruleVersion: 'r' },
  }) };
  const service = new CalcPreviewService(interest as never, { previewCalculation: jest.fn().mockReturnValue(fee) } as never);
  Object.assign(service, { getTraceContext: () => trace });
  const run = () => service.preview({ tenantId: 't', principalAmount: 1000, startDate: '2026-01-01', endDate: '2026-02-01', interestType: 'LEGAL_3095', caseType: 'ILAMSIZ', debtorCount: 1 } as never);
  return { run, trace };
}

describe('CalcPreviewService — masraf tarifesi yok', () => {
  it('tarife yılı / sürümü ve toplam üretilmez', async () => {
    const { run, trace } = setup({ success: false, error: { code: 'TARIFF_NOT_FOUND', message: 'tarife yok' } });
    const response = await run();
    expect(response.fee ?? null).toBeNull();
    expect([response.versions.tariffVersion, response.versions.tariffYear]).toEqual([undefined, undefined]);
    expect(trace.setResult.mock.calls.at(-1)[0].totals).toEqual({ interest: 777.43, fees: undefined, total: undefined });
  });

  it('masraf hesaplandıysa kullanılan tarife ve toplam aynen döner', async () => {
    const { run, trace } = setup({ success: true, data: { estimatedFees: 100, tariffYear: 2026 }, versions: { tariffVersion: '2026.1', tariffYear: 2026 } });
    expect((await run()).versions).toMatchObject({ tariffVersion: '2026.1', tariffYear: 2026 });
    expect(trace.setResult.mock.calls.at(-1)[0].totals.total).toBe(877.43);
  });
});
