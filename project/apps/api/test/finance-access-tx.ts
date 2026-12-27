import { FakeFinanceAccess, fakeFinanceGrants } from './finance-access';

export type FakeFinanceCase = { id: string; tenantId: string; clientId: string };

/**
 * Taklit işlem istemcisine mali izin okuması ekler: para yazan yollar izni işlemin içinde yeniden okur (owner kararı 27.12.2026, soru 17-B).
 * İzin yalnız `access` içinde adı verilen kişi ve müvekkil içindir; `cases` içinde olmayan dosya yoktur, izni olmayan dosya sayılmaz.
 * Kuralın kendisi gerçek veritabanı testlerinde ölçülür (`finance-permission-recheck-under-lock`).
 */
export function withFakeFinance(tx: any, access: FakeFinanceAccess, cases: readonly FakeFinanceCase[] = []): void {
  tx.permissionGrant = fakeFinanceGrants(access);
  const count = async ({ where }: any): Promise<number> => {
    const [first, second] = where.AND;
    // Toplam: AND [{ tenantId }, { id }]. Görülebilen: AND [toplam, mali süzgeç]; mali süzgecin ilk maddesi dosyanın müvekkilidir.
    const [{ tenantId }, { id }] = first.AND ?? where.AND;
    const ids: string[] | undefined = first.AND ? second.AND[0].OR[0].clientId.in : undefined;
    return cases.filter((row) => row.id === id && row.tenantId === tenantId && (!ids || ids.includes(row.clientId))).length;
  };
  tx.case = { ...tx.case, count: jest.fn(count) };
  tx.$queryRaw ??= jest.fn().mockResolvedValue([]); // sahibi okunamayan pay yok
}

/** Taklit işlemde sırayla alınan danışma kilitlerinin anahtarları; para yazımında ilki `finance-authority:<büro>` olmalıdır. */
export const lockKeys = (tx: any): unknown[] => tx.$executeRaw.mock.calls.map(([, key]: unknown[]) => key);
