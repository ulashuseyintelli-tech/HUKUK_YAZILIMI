import type { PrismaService } from '../../prisma/prisma.service';
import { fakeFinanceGrants } from '../../../test/finance-access';
import { CLIENT_FINANCE_SCOPE_DENIED } from '../work-scope-permission/client-finance-scope';
import { AiController } from './ai.controller';

/**
 * Toplu öneri (soru 61-A): mali izin nedeni yalnız BÜRODA VAR OLAN dosyada yazılır. Dosya kapsamı bayrağı kapalıyken olmayan ya da başka
 * büronun dosyası "izniniz yok" değil "bulunamadı" satırı alır.
 */
describe('AiController.batchSuggest — olmayan dosya mali izin iletisi almaz', () => {
  const office = 'buro-1';
  const stored = [
    { id: 'izinli', tenantId: office, clientId: 'm-a' },
    { id: 'izinsiz', tenantId: office, clientId: 'm-b' },
    { id: 'baska-buro', tenantId: 'buro-2', clientId: 'm-a' },
  ];
  // Mali süzgeç `AND` ile gelir; burada dosyanın müvekkilinin izinli olup olmadığına indirgenir. Kuralın kendisi HTTP testlerinde ölçülür.
  const findMany = jest.fn(async ({ where }: any) => stored.filter((row) => where.id.in.includes(row.id)
    && (where.tenantId === undefined || row.tenantId === where.tenantId) && (!where.AND || (row.tenantId === office && row.clientId === 'm-a'))));
  const getSuggestions = jest.fn(async (_tenant: string, caseId: string) => [`oneri-${caseId}`]);
  const prisma = {
    permissionGrant: fakeFinanceGrants({ tenantId: office, views: { 'kisi-1': ['m-a'] } }),
    case: { findMany }, client: { count: jest.fn(async () => 1), findMany: jest.fn(async () => [{ id: 'm-a' }]) }, $queryRaw: jest.fn(async () => []),
  } as unknown as PrismaService;
  const run = (db?: PrismaService) => new AiController({ getSuggestions } as never, {} as never, undefined, db)
    .batchSuggest({ user: { id: 'kisi-1', tenantId: office } } as never, { caseIds: ['izinli', 'izinsiz', 'baska-buro', 'yok'] } as never) as Promise<any>;
  const rows = (res: any) => (res.data ?? res) as Array<{ caseId: string; error: string | null }>;

  beforeEach(() => getSuggestions.mockClear());

  it('var olan izinsiz dosya izin nedenini, olmayan ve başka büronun dosyası aynı "bulunamadı" satırını alır', async () => {
    expect(rows(await run(prisma)).map(({ caseId, error }) => [caseId, error])).toEqual([
      ['izinli', null], ['izinsiz', CLIENT_FINANCE_SCOPE_DENIED.message], ['baska-buro', 'Case not found'], ['yok', 'Case not found'],
    ]);
    expect(getSuggestions.mock.calls).toEqual([[office, 'izinli']]);
  });
});
