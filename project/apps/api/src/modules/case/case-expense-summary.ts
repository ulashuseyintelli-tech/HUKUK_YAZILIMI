import { Prisma } from "@prisma/client";
import { expenseCurrencyCode } from "../expense-request/expense-status-view";

/** Dosyanın BİR para birimindeki masraf toplamı (çevirme / birleştirme yok). */
export interface CaseExpenseCurrencyTotal {
  currency: string;
  /** İptal edilmemiş taleplerin tutarı. */
  total: number;
  /** Bu taleplere kayıtlı ödemeler: kısmi ödeme dahil, ters kaydı yapılmış ödeme hariç. */
  collected: number;
}

export interface CaseExpenseSummary {
  /** Dosyanın para biriminde tek toplam; taleplerden biri başka para birimindeyse `null` (tek sayı yazılmaz). */
  totalExpense: number | null;
  /** `totalExpense` ile aynı kural. */
  expenseCollected: number | null;
  /**
   * Para birimi başına toplamlar; iptal edilmemiş talep yoksa boş liste. `null` → toplam okunamıyor: dosyada talep var ama
   * aktörün masraf kapsamı dışında (Y-4; sıfır yazılmaz).
   */
  expenseTotals: CaseExpenseCurrencyTotal[] | null;
}

export interface CaseExpenseSummaryRow {
  id: string;
  /** Dosyanın para birimi (`Case.currency`). */
  currency: string;
}

type CurrencyLines = Map<string, { total: Prisma.Decimal; collected: Prisma.Decimal }>;
type Db = Pick<Prisma.TransactionClient, "expenseRequest">;

/**
 * B02-EK-5 (owner kararı: b) — dosya listesinin ve müvekkilin dosyalarının TEK masraf ölçüsü: iptal edilmiş talep toplam
 * dışındadır; tahsil edilen, taleplerin kayıtlı ödeme toplamıdır (`paidTotal`: her ödemede yazılır, ters kayıtta düşer).
 * Dosya ekranının talep satırları ve kart toplamı aynı alanları aynı kuralla okur (web `expenseCardTotals`). `paidAmount`
 * yalnız tam ödemede yazıldığı için kısmi ödemeyi göstermez; burada OKUNMAZ. Mahsup ve iade tahsilat sayılmaz.
 *
 * Y-4: `scope` verilirse (masraf görünüm bayrağı açık, aktörün büro geneli izni yok) yalnız kapsamdaki talepler toplanır.
 * Kapsamda toplanacak talep yok ama dosyada kapsam dışı talep varsa bütün alanlar `null`'dır.
 *
 * Soru 17: `financeVisible` dosyanın BÜTÜN müvekkillerinin mali bilgisini görebildiği dosyalardır; ötekilerde kısmi toplam da yazılmaz,
 * bütün alanlar `null`'dır.
 *
 * Verilen dosyaların tamamı TEK sorguyla okunur (dosya başına sorgu yok); kapsam varken liste başına iki sayım eklenir. SALT OKUMA.
 *
 * @remarks Çağrıldığı yerler:
 *  - CaseService.findAll → GET /cases
 *  - ClientCasesReadService.listClientCases → GET /clients/:clientId/cases
 */
export async function loadCaseExpenseSummaries(
  db: Db,
  tenantId: string,
  rows: readonly CaseExpenseSummaryRow[],
  scope: Prisma.ExpenseRequestWhereInput | null,
  financeVisible: ReadonlySet<string> | null,
): Promise<(row: CaseExpenseSummaryRow) => CaseExpenseSummary> {
  const byCase = new Map<string, CurrencyLines>();
  if (rows.length > 0) {
    const groups = await db.expenseRequest.groupBy({
      by: ["caseId", "currency"],
      where: { tenantId, caseId: { in: rows.map((row) => row.id) }, status: { not: "CANCELLED" }, ...(scope ? { AND: [scope] } : {}) },
      _sum: { totalAmount: true, paidTotal: true },
    });
    for (const group of groups) {
      const currency = expenseCurrencyCode(group.currency);
      const lines: CurrencyLines = byCase.get(group.caseId) ?? new Map();
      const line = lines.get(currency) ?? { total: new Prisma.Decimal(0), collected: new Prisma.Decimal(0) };
      lines.set(currency, {
        total: line.total.plus(group._sum.totalAmount ?? 0),
        collected: line.collected.plus(group._sum.paidTotal ?? 0),
      });
      byCase.set(group.caseId, lines);
    }
  }
  const unreadable = scope ? await casesWithHiddenRequests(db, tenantId, rows.map((row) => row.id).filter((id) => !byCase.has(id)), scope) : null;
  return (row) => {
    if (unreadable?.has(row.id) || (financeVisible && !financeVisible.has(row.id))) return { totalExpense: null, expenseCollected: null, expenseTotals: null };
    const lines: CurrencyLines = byCase.get(row.id) ?? new Map();
    const expenseTotals = [...lines]
      .map(([currency, line]) => ({ currency, total: line.total.toNumber(), collected: line.collected.toNumber() }))
      .sort((a, b) => (a.currency < b.currency ? -1 : 1));
    const caseCurrency = expenseCurrencyCode(row.currency);
    const single = expenseTotals.every((line) => line.currency === caseCurrency);
    return {
      totalExpense: single ? (expenseTotals[0]?.total ?? 0) : null,
      expenseCollected: single ? (expenseTotals[0]?.collected ?? 0) : null,
      expenseTotals,
    };
  };
}

/**
 * Kapsam dışında en az bir talebi olan dosyalar. Sayım farkıyla bulunur: `NOT: scope` onaylayanı boş (NULL) talebi eşleştirmez,
 * gizli talebi olan dosya "talep yok" sayılıp sıfır yazılırdı.
 */
async function casesWithHiddenRequests(
  db: Db,
  tenantId: string,
  caseIds: string[],
  scope: Prisma.ExpenseRequestWhereInput,
): Promise<Set<string>> {
  if (caseIds.length === 0) return new Set();
  const countByCase = async (visible: Prisma.ExpenseRequestWhereInput[]) => {
    const groups = await db.expenseRequest.groupBy({
      by: ["caseId"],
      where: { tenantId, caseId: { in: caseIds }, AND: visible },
      _count: { _all: true },
    });
    return new Map(groups.map((group) => [group.caseId, group._count._all]));
  };
  const [all, visible] = await Promise.all([countByCase([]), countByCase([scope])]);
  return new Set(caseIds.filter((id) => (all.get(id) ?? 0) > (visible.get(id) ?? 0)));
}
