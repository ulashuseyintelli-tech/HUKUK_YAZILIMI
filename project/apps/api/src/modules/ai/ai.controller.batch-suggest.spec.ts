import type { PrismaService } from '../../prisma/prisma.service';
import { fakeFinanceGrants } from '../../../test/finance-access';
import { CLIENT_FINANCE_SCOPE_DENIED } from '../work-scope-permission/client-finance-scope';
import { AiController } from './ai.controller';

/**
 * Toplu öneri (soru 61-A), dosya kapsamı bayrağı kapalıyken; uç kapısıyla (`ClientFinanceScopeGuard`) aynı kural. Büronun bütün müvekkillerine
 * izinli kişiye olmayan ya da başka büronun dosyası için "izniniz yok" değil "bulunamadı" yazılır. İzni eksik kişi izinsiz, olmayan ve başka
 * büronun dosyasında aynı satırı alır: yanıt dosyanın varlığını söylemez.
 */
describe('AiController.batchSuggest — olmayan dosyanın yanıtı mali izne göre', () => {
  const office = 'buro-1';
  const stored = [
    { id: 'izinli', tenantId: office, clientId: 'm-a' },
    { id: 'izinsiz', tenantId: office, clientId: 'm-b' },
    { id: 'baska-buro', tenantId: 'buro-2', clientId: 'm-a' },
  ];
  // Mali süzgeç `AND` ile gelir; burada dosyanın müvekkilinin izinli olup olmadığına indirgenir. Kuralın kendisi HTTP testlerinde ölçülür.
  const findMany = jest.fn(async ({ where }: any) => stored.filter((row) => where.id.in.includes(row.id)
    && (where.tenantId === undefined || row.tenantId === where.tenantId) && (!where.AND || (row.tenantId === office && where.AND[0].AND[0].AND[0].OR[0].clientId.in.includes(row.clientId)))));
  const getSuggestions = jest.fn(async (_tenant: string, caseId: string) => [`oneri-${caseId}`]);
  const prisma = (views: string[]) => ({
    permissionGrant: fakeFinanceGrants({ tenantId: office, views: { 'kisi-1': views } }),
    case: { findMany }, $queryRaw: jest.fn(async () => []),
    client: { count: jest.fn(async ({ where }: any) => ['m-a', 'm-b'].filter((id) => !where.id.notIn.includes(id)).length) },
  }) as unknown as PrismaService;
  const run = (db?: PrismaService) => new AiController({ getSuggestions } as never, {} as never, undefined, db)
    .batchSuggest({ user: { id: 'kisi-1', tenantId: office } } as never, { caseIds: ['izinli', 'izinsiz', 'baska-buro', 'yok'] } as never) as Promise<any>;
  const rows = (res: any) => (res.data ?? res) as Array<{ caseId: string; error: string | null }>;

  beforeEach(() => getSuggestions.mockClear());

  it('büronun bütün müvekkillerine izinli kişi olmayan ve başka büronun dosyasında aynı "bulunamadı" satırını alır', async () => {
    expect(rows(await run(prisma(['m-a', 'm-b']))).map(({ caseId, error }) => [caseId, error])).toEqual([
      ['izinli', null], ['izinsiz', null], ['baska-buro', 'Case not found'], ['yok', 'Case not found'],
    ]);
    expect(getSuggestions.mock.calls).toEqual([[office, 'izinli'], [office, 'izinsiz']]);
  });

  it('izni eksik kişi izinsiz, olmayan ve başka büronun dosyasında aynı satırı alır', async () => {
    const denied = CLIENT_FINANCE_SCOPE_DENIED.message;
    expect(rows(await run(prisma(['m-a']))).map(({ caseId, error }) => [caseId, error])).toEqual([
      ['izinli', null], ['izinsiz', denied], ['baska-buro', denied], ['yok', denied],
    ]);
    expect(getSuggestions.mock.calls).toEqual([[office, 'izinli']]);
  });
});
