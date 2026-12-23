import { describe, expect, it } from "vitest";
import {
  EXPENSE_CASE_BUCKETS_CHUNK,
  caseExpenseBuckets,
  caseExpenseStatuses,
  caseIdChunks,
  caseMatchesExpenseFilter,
  countCaseExpenseBuckets,
  parseCaseExpenseBuckets,
} from "../case-expense-buckets";

/**
 * F07 R03 PR-5 — dosya listesinin masraf kovaları (saf).
 * Kusur (ölçüldü, cases/page.tsx): sayaç dosyanın yalnız SON talebine bakıyor (son kayıt önceki gecikmeyi gizliyor),
 * "Masraf Alındı" yalnız eski RECEIVED değerini sayıyor (ödenmiş talep hiç sayılmıyor), süzgeç listeye uygulanmıyordu.
 * F07 EK-1 (owner kararı: c): kısmi ödenen ve avukatın karşıladığı talep ayrı kovalardır; "alındı" yalnız tam ödenmiş.
 */
describe("caseExpenseBuckets — durum kümesinden kova", () => {
  it("her talep durumu en çok bir kovaya girer; kısmi ödenen ve avukatın karşıladığı kendi kovasında, alındı yalnız PAID", () => {
    // Sunucunun bütün durumları (ExpenseRequestStatus). Boş: hiçbir kova.
    const expected: Record<string, string[]> = {
      PENDING: ["pending"],
      SENT: ["sent"],
      REMINDED: ["sent"],
      OVERDUE: ["overdue"],
      PARTIAL: ["partial"],
      LAWYER_PAID: ["lawyerPaid"],
      PAID: ["received"],
      RECEIVED: [],
      CANCELLED: [],
    };
    for (const [status, buckets] of Object.entries(expected)) expect([status, [...caseExpenseBuckets([status])]]).toEqual([status, buckets]);
  });
  it("eski RECEIVED, CANCELLED ve bilinmeyen değer hiçbir kovaya girmez", () => {
    for (const status of ["RECEIVED", "CANCELLED", "ELSE", ""]) expect(caseExpenseBuckets([status]).size).toBe(0);
  });
  it("aynı durum iki kez gelse de dosya kovaya bir kez girer", () => {
    expect([...caseExpenseBuckets(["OVERDUE", "OVERDUE", "SENT", "REMINDED"])].sort()).toEqual(["overdue", "sent"]);
  });
});

describe("sayaç ve süzgeç aynı kuralı kullanır", () => {
  const cases = [
    { id: "A", expenseRequestStatus: "PENDING" }, // eski gecikmiş + daha yeni bekleyen
    { id: "B", expenseRequestStatus: "OVERDUE" }, // iki gecikmiş
    { id: "C", expenseRequestStatus: "RECEIVED" }, // yalnız eski alındı kaydı
    { id: "D", expenseRequestStatus: "PAID" },
    { id: "E" },
  ];
  const all = new Map<string, string[]>([["A", ["OVERDUE", "PENDING"]], ["B", ["OVERDUE"]], ["C", ["RECEIVED"]], ["D", ["PAID"]]]);

  it("bütün talepler okunduysa: A hem bekleniyor hem süresi geçti; B bir kez; C hiçbir kovada; D alındı", () => {
    expect(countCaseExpenseBuckets(cases, all)).toEqual({ pending: 1, sent: 0, overdue: 2, partial: 0, lawyerPaid: 0, received: 1 });
    expect(cases.filter((c) => caseMatchesExpenseFilter(c, "OVERDUE", all)).map((c) => c.id)).toEqual(["A", "B"]);
    expect(cases.filter((c) => caseMatchesExpenseFilter(c, "PENDING", all)).map((c) => c.id)).toEqual(["A"]);
    expect(cases.filter((c) => caseMatchesExpenseFilter(c, "RECEIVED", all)).map((c) => c.id)).toEqual(["D"]);
    expect(cases.filter((c) => caseMatchesExpenseFilter(c, "SENT", all)).map((c) => c.id)).toEqual([]);
  });

  it("süzgeç 'all' ya da boşken her dosya geçer", () => {
    expect(cases.every((c) => caseMatchesExpenseFilter(c, "all", all))).toBe(true);
    expect(cases.every((c) => caseMatchesExpenseFilter(c, undefined, all))).toBe(true);
  });

  it("okuma yoksa (null): dosyanın son talep durumuna düşülür; eski RECEIVED yine sayılmaz", () => {
    expect(caseExpenseStatuses(cases[0], null)).toEqual(["PENDING"]);
    expect(caseExpenseStatuses(cases[4], null)).toEqual([]);
    expect(countCaseExpenseBuckets(cases, null)).toEqual({ pending: 1, sent: 0, overdue: 1, partial: 0, lawyerPaid: 0, received: 1 });
  });

  it("çok talepli dosya her kovada bir kez sayılır ve her sayaç kendi süzgecinin listelediği dosya sayısına eşittir", () => {
    const files = ["K", "L", "M", "N"].map((id) => ({ id }));
    const byCaseId = new Map<string, string[]>([
      ["K", ["PARTIAL", "PAID", "SENT", "REMINDED"]], // gönderilmiş + hatırlatılmış: gönderildi kovasında bir kez
      ["L", ["LAWYER_PAID", "PARTIAL"]],
      ["M", ["PENDING", "OVERDUE", "CANCELLED", "RECEIVED"]],
      ["N", ["PAID"]],
    ]);
    const counts = countCaseExpenseBuckets(files, byCaseId);
    expect(counts).toEqual({ pending: 1, sent: 1, overdue: 1, partial: 2, lawyerPaid: 1, received: 2 });
    const filterOf = { pending: "PENDING", sent: "SENT", overdue: "OVERDUE", partial: "PARTIAL", lawyerPaid: "LAWYER_PAID", received: "RECEIVED" } as const;
    for (const [bucket, filterValue] of Object.entries(filterOf)) {
      const listed = files.filter((file) => caseMatchesExpenseFilter(file, filterValue, byCaseId));
      expect([bucket, listed.length]).toEqual([bucket, counts[bucket as keyof typeof filterOf]]);
    }
    expect(files.filter((file) => caseMatchesExpenseFilter(file, "PARTIAL", byCaseId)).map((file) => file.id)).toEqual(["K", "L"]);
    expect(files.filter((file) => caseMatchesExpenseFilter(file, "LAWYER_PAID", byCaseId)).map((file) => file.id)).toEqual(["L"]);
  });

  it("okuma var ama dosya yanıtta yoksa dosyanın talebi yoktur (son durum alanına düşülmez)", () => {
    expect(caseExpenseStatuses({ id: "Z", expenseRequestStatus: "OVERDUE" }, all)).toEqual([]);
  });
});

describe("okuma yardımcıları", () => {
  it("kimlikler tekilleştirilir ve en çok 100'lük parçalara bölünür", () => {
    expect(EXPENSE_CASE_BUCKETS_CHUNK).toBe(100);
    const ids = Array.from({ length: 250 }, (_, i) => `c${i}`);
    const chunks = caseIdChunks([...ids, "c0", ""]);
    expect(chunks.map((chunk) => chunk.length)).toEqual([100, 100, 50]);
    expect(caseIdChunks([])).toEqual([]);
  });
  it("yanıt gövdesi sözleşmeye karşı doğrulanır; bozuk gövde null döner (boş liste sayılmaz)", () => {
    expect(parseCaseExpenseBuckets([{ caseId: "A", statuses: ["OVERDUE", "PENDING"], overdue: true }])).toEqual(new Map([["A", ["OVERDUE", "PENDING"]]]));
    expect(parseCaseExpenseBuckets([])).toEqual(new Map());
    expect(parseCaseExpenseBuckets(undefined)).toBeNull();
    expect(parseCaseExpenseBuckets({ data: [] })).toBeNull();
    expect(parseCaseExpenseBuckets([{ caseId: "A", overdue: false }])).toBeNull();
    expect(parseCaseExpenseBuckets([{ caseId: "A", statuses: [1], overdue: false }])).toBeNull();
  });
  it("F07 EK-2: sunucunun gecikme işareti dosyayı 'süresi geçti' kovasına koyar; talep kendi durum kovasında kalır", () => {
    const parsed = parseCaseExpenseBuckets([
      { caseId: "A", statuses: ["SENT"], overdue: true }, // vadesi geçmiş, işaretlenmemiş
      { caseId: "B", statuses: ["OVERDUE"], overdue: true },
      { caseId: "C", statuses: ["SENT"], overdue: false },
    ]);
    expect(parsed).toEqual(new Map([["A", ["SENT", "OVERDUE"]], ["B", ["OVERDUE"]], ["C", ["SENT"]]]));
    const files = ["A", "B", "C"].map((id) => ({ id }));
    expect(countCaseExpenseBuckets(files, parsed)).toEqual({ pending: 0, sent: 2, overdue: 2, partial: 0, lawyerPaid: 0, received: 0 });
    expect(files.filter((file) => caseMatchesExpenseFilter(file, "OVERDUE", parsed)).map((file) => file.id)).toEqual(["A", "B"]);
  });
  it("F07 EK-2: gecikme işareti eksik ya da bozuksa gövde bozuktur (gecikme sessizce düşmez)", () => {
    expect(parseCaseExpenseBuckets([{ caseId: "A", statuses: ["SENT"] }])).toBeNull();
    expect(parseCaseExpenseBuckets([{ caseId: "A", statuses: ["SENT"], overdue: "true" }])).toBeNull();
  });
});
