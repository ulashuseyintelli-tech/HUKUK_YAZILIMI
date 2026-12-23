import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationDeck } from "@/components/case-detail/OperationDeck";

/**
 * F07 R03 PR-5 — OperationDeck "Finans" sekmesi, masraf talebi satırı ve "Masraf Talebi" kartı.
 *
 * Kusur (ölçüldü): satır yalnız PAID / PARTIAL / CANCELLED durumlarını ayırıyor, gönderilmiş / hatırlatılmış / gecikmiş /
 * avukatın karşıladığı / eski "alındı" kayıtlı talepler "Bekliyor" görünüyordu; kalan tutar, vade, son gönderim sonucu
 * yazılmıyor, tutarlar her para biriminde "₺" ile basılıyor, kart toplamı iptal edilmiş talebi ve farklı para
 * birimlerini tek sayıda topluyordu.
 *
 * Ölçülen katman: gerçek OperationDeck + gerçek satır bileşeni (jsdom). Satırın eylem bileşenleri (gönderim, ödeme,
 * ters kayıt, iptal, dağıtım kararı) ikame edilir; bu test onların davranışını ölçmez. Veriler sentetiktir.
 */
vi.mock("@/components/expense/ExpenseSendAction", () => ({ ExpenseSendAction: ({ status, lastSendUncertain, onSent }: { status?: string; lastSendUncertain?: boolean; onSent?: () => void }) => <i data-testid="stub-send" data-status={status} data-uncertain={String(lastSendUncertain)} onClick={onSent} /> }));
vi.mock("@/lib/api", () => ({ api: { createExpenseOverdueTask: vi.fn().mockResolvedValue({ id: "t1" }) } }));
vi.mock("@/components/expense/ExpensePaymentAction", () => ({ ExpensePaymentAction: ({ status }: { status?: string }) => <i data-testid="stub-payment" data-status={status} /> }));
vi.mock("@/components/expense/ExpensePaymentReversalAction", () => ({ ExpensePaymentReversalAction: () => <i data-testid="stub-reversal" /> }));
vi.mock("@/components/expense/ExpenseCancelAction", () => ({ ExpenseCancelAction: () => <i data-testid="stub-cancel" /> }));
vi.mock("@/components/expense/ExpenseDistributionDecision", () => ({
  ExpenseDistributionDecisionRow: () => null,
  useExpenseDistributionDecisions: () => ({}),
}));
vi.mock("@/components/expense/CaseFinanceCard", () => ({ CaseFinanceCard: () => null }));
vi.mock("@/components/scope/ViewScopeBadge", () => ({ ViewScopeBadge: () => null }));

type DeckProps = React.ComponentProps<typeof OperationDeck>;
type FinanceItem = NonNullable<DeckProps["financeItems"]>[number];

const norm = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
const request = (id: string, status: string, extra: Partial<FinanceItem> = {}): FinanceItem => ({
  id, type: "MASRAF_TALEP", amount: 1000, date: "2026-02-01", description: `Talep ${id}`, status, paidAmount: 0, hasPaymentHistory: false,
  currency: "TRY", remaining: "1000.00", remainingAmount: 1000, remainingNeedsReview: false, dueDate: null, pastDue: false,
  hasSendEvidence: false, lastEmailAttempt: null, reminderCount: 0, lastReminderAt: null, ...extra,
});

function openFinance(items: FinanceItem[], props: Partial<DeckProps> = {}) {
  render(<OperationDeck caseId="case-1" financeItems={items} collectionsSource="READY" expenseRequestsSource="READY"
    financeCardsContext={{ canRecordExpensePayment: true } as never} {...props} />);
  const tab = screen.getAllByRole("button").find((b) => /^Finans(\d+)?$/.test(norm(b.textContent)));
  if (!tab) throw new Error("Finans sekmesi yok");
  fireEvent.click(tab);
}
const row = (id: string) => {
  const hit = screen.getAllByTestId("expense-request-row").find((el) => el.getAttribute("data-expense-id") === id);
  if (!hit) throw new Error(`satır yok: ${id}`);
  return within(hit);
};
const badge = (id: string) => norm(row(id).getByTestId("expense-row-status-badge").textContent);

afterEach(() => cleanup());

describe("masraf satırı — sekiz durum ayrı rozet", () => {
  it.each([
    ["PENDING", "Bekliyor"], ["SENT", "Gönderildi"], ["REMINDED", "Hatırlatıldı"], ["OVERDUE", "Gecikmiş"],
    ["PARTIAL", "Kısmi"], ["LAWYER_PAID", "Avukat karşıladı"], ["PAID", "Ödendi"], ["CANCELLED", "İptal"],
  ])("%s → %s", (status, label) => {
    openFinance([request("r1", status)]);
    expect(badge("r1")).toBe(label);
    expect(row("r1").getByTestId("expense-row-status-badge").getAttribute("data-status")).toBe(status);
  });

  it("eski RECEIVED kaydı nötr 'Eski alındı kaydı' görünür; 'Ödendi' değildir ve ödeme eylemi sunulmaz", () => {
    openFinance([request("r1", "RECEIVED")]);
    expect(badge("r1")).toBe("Eski alındı kaydı");
    expect(row("r1").getByTestId("expense-row-status-badge").className).not.toMatch(/emerald|green/);
    expect(row("r1").queryByTestId("stub-payment")).toBeNull();
  });

  it("tanınmayan durum 'Bekliyor' görünmez: nötr rozette ham değer", () => {
    openFinance([request("r1", "SOMETHING_NEW")]);
    expect(badge("r1")).toBe("SOMETHING_NEW");
  });

  it("açık talepte ödeme eylemi satırın gösterilen durumuyla sunulur", () => {
    openFinance([request("r1", "OVERDUE")]);
    expect(row("r1").getByTestId("stub-payment").getAttribute("data-status")).toBe("OVERDUE");
  });
});

describe("masraf satırı — vade, hatırlatma, son gönderim sonucu durumdan ayrı", () => {
  it("'Vadesi geçti' işareti yalnız sunucunun pastDue alanıyla çıkar; rozet kayıtlı durumda kalır", () => {
    openFinance([
      request("due", "SENT", { dueDate: "2026-01-10T00:00:00.000Z", pastDue: true, hasSendEvidence: true }),
      request("old-date-no-flag", "SENT", { dueDate: "2000-01-01T00:00:00.000Z", pastDue: false }),
      request("overdue-no-date", "OVERDUE", { dueDate: null, pastDue: false }),
    ]);
    expect(badge("due")).toBe("Gönderildi");
    expect(norm(row("due").getByTestId("expense-row-past-due").textContent)).toBe("Vadesi geçti");
    expect(norm(row("due").getByTestId("expense-row-due-date").textContent)).toMatch(/^Vade: /);
    expect(row("old-date-no-flag").queryByTestId("expense-row-past-due")).toBeNull();
    expect(badge("overdue-no-date")).toBe("Gecikmiş");
    expect(row("overdue-no-date").queryByTestId("expense-row-past-due")).toBeNull();
    expect(row("overdue-no-date").queryByTestId("expense-row-due-date")).toBeNull();
  });

  it("EK-3: vadesiz 'Gecikmiş' kayıtta rozet kalır, yanında 'vade tanımlı değil' yazar; diğer satırlarda not yoktur", () => {
    openFinance([
      request("no-date", "OVERDUE", { dueDate: null }),
      request("old-response", "OVERDUE", { dueDate: undefined }),
      request("dated", "OVERDUE", { dueDate: "2026-01-10T00:00:00.000Z", pastDue: true, hasSendEvidence: true }),
      request("open", "SENT", { dueDate: null }),
    ]);
    expect(badge("no-date")).toBe("Gecikmiş");
    expect(norm(row("no-date").getByTestId("expense-row-no-due-date").textContent)).toBe("vade tanımlı değil");
    for (const id of ["old-response", "dated", "open"]) expect(row(id).queryByTestId("expense-row-no-due-date")).toBeNull();
  });

  it("EK-4: gönderim kanıtı olmayan vadesi geçmiş talepte ayrı metin; gönderilmiş talepte mevcut metin", () => {
    const due = { dueDate: "2026-01-10T00:00:00.000Z", pastDue: true };
    const at = "2026-03-04T09:00:00.000Z";
    openFinance([
      request("never", "PENDING", due),
      request("failed", "PENDING", { ...due, lastEmailAttempt: { result: "NOT_SENT", at } }),
      request("uncertain", "PENDING", { ...due, lastEmailAttempt: { result: "UNCERTAIN", at } }),
      request("sent", "SENT", { ...due, hasSendEvidence: true }),
      request("old-response", "SENT", { ...due, hasSendEvidence: undefined }),
    ]);
    const mark = (id: string) => norm(row(id).getByTestId("expense-row-past-due").textContent);
    expect([mark("never"), mark("failed")]).toEqual(["Gönderilmedi; vadesi geçti", "Gönderilmedi; vadesi geçti"]);
    // Sonucu bilinmeyen gönderim "gönderilmedi" diye kesinleştirilmez.
    expect(mark("uncertain")).toBe("Gönderim doğrulanmadı; vadesi geçti");
    expect([mark("sent"), mark("old-response")]).toEqual(["Vadesi geçti", "Vadesi geçti"]);
    expect(badge("never")).toBe("Bekliyor");
  });

  it("K6 / Y-6: gecikmiş işaretleme yalnız yazma yetkisi olan kullanıcıya sunulur; işaretleme ve gönderim satırları yeniden okutur", async () => {
    const items = [request("due", "SENT", { dueDate: "2026-01-10T00:00:00.000Z", pastDue: true, hasSendEvidence: true })];
    openFinance(items);
    expect(row("due").queryByRole("button", { name: "Gecikmiş olarak işaretle" })).toBeNull();
    cleanup();
    const onRetryExpenseRequests = vi.fn();
    openFinance(items, { canCancelExpenseRequests: true, onRetryExpenseRequests });
    await act(async () => { fireEvent.click(row("due").getByRole("button", { name: "Gecikmiş olarak işaretle" })); });
    expect(onRetryExpenseRequests).toHaveBeenCalledTimes(1);
    fireEvent.click(row("due").getByTestId("stub-send"));
    expect(onRetryExpenseRequests).toHaveBeenCalledTimes(2);
  });

  it("son gönderim sonucu ayrı satırdır: gönderilemeyen deneme rozeti değiştirmez; deneme yoksa 'Gönderim kaydı yok'", () => {
    openFinance([
      request("failed", "PARTIAL", { paidAmount: 400, remaining: "600.00", remainingAmount: 600,
        lastEmailAttempt: { result: "NOT_SENT", at: "2026-03-04T09:00:00.000Z", reasonCode: "PAYMENT_IBAN_MISSING", message: "Sentetik neden." } }),
      request("sent", "SENT", { lastEmailAttempt: { result: "SENT", at: "2026-03-04T09:00:00.000Z" } }),
      request("none", "PENDING"),
    ]);
    expect(badge("failed")).toBe("Kısmi");
    const failed = row("failed").getByTestId("expense-row-last-send");
    expect(failed.getAttribute("data-send-result")).toBe("NOT_SENT");
    expect(norm(failed.textContent)).toMatch(/^Son gönderim: gönderilemedi \(.+\) — Sentetik neden\.$/);
    expect(row("sent").getByTestId("expense-row-last-send").getAttribute("data-send-result")).toBe("SENT");
    expect(norm(row("none").getByTestId("expense-row-last-send").textContent)).toBe("Gönderim kaydı yok");
    expect(row("none").getByTestId("expense-row-last-send").getAttribute("data-send-result")).toBe("NONE");
  });

  it("yalnız sonucu belirsiz son gönderim gönderim eylemine bildirilir (F07 K2)", () => {
    const at = "2026-03-04T09:00:00.000Z";
    openFinance([
      request("uncertain", "PENDING", { lastEmailAttempt: { result: "UNCERTAIN", at } }),
      request("not-sent", "PENDING", { lastEmailAttempt: { result: "NOT_SENT", at } }),
      request("sent", "SENT", { lastEmailAttempt: { result: "SENT", at } }),
      request("none", "PENDING"),
    ]);
    const flags = ["uncertain", "not-sent", "sent", "none"].map((id) => row(id).getByTestId("stub-send").getAttribute("data-uncertain"));
    expect(flags).toEqual(["true", "false", "false", "false"]);
  });

  it("hatırlatma sayısı ve tarihi yazılır", () => {
    openFinance([request("r1", "REMINDED", { reminderCount: 2, lastReminderAt: "2026-03-04T09:00:00.000Z" }), request("r2", "SENT")]);
    expect(norm(row("r1").getByTestId("expense-row-reminder").textContent)).toMatch(/^2 hatırlatma · son: /);
    expect(row("r2").queryByTestId("expense-row-reminder")).toBeNull();
  });
});

describe("masraf satırı — kalan ve para birimi", () => {
  it("kalan sunucunun ortak kalanıdır (toplam − ödenen değil); fazla uygulamada inceleme notu çıkar", () => {
    openFinance([
      request("r1", "SENT", { amount: 1000, paidAmount: 0, remaining: "500.00", remainingAmount: 500 }),
      request("r2", "SENT", { amount: 1000, paidAmount: 0, remaining: "0.00", remainingAmount: 0, remainingNeedsReview: true }),
    ]);
    expect(norm(row("r1").getByTestId("expense-row-remaining").textContent)).toBe("Kalan: 500 ₺");
    expect(row("r1").queryByTestId("expense-row-remaining-review")).toBeNull();
    expect(norm(row("r2").getByTestId("expense-row-remaining").textContent)).toBe("Kalan: 0 ₺");
    expect(norm(row("r2").getByTestId("expense-row-remaining-review").textContent)).toMatch(/inceleme gerekir/i);
  });

  it("USD talep: satırdaki hiçbir tutar '₺' ile yazılmaz", () => {
    openFinance([request("usd", "PARTIAL", { currency: "USD", amount: 250, paidAmount: 100, remaining: "150.00", remainingAmount: 150,
      items: [{ code: "X", label: "Sentetik kalem", finalAmount: 250 }] })]);
    const text = norm(screen.getAllByTestId("expense-request-row")[0].textContent);
    expect(text).toContain("250 USD");
    expect(text).toContain("(100 USD ödendi)");
    expect(text).toContain("Kalan: 150 USD");
    expect(text).not.toContain("₺");
  });

  it("yeni alanları taşımayan satır (eski yanıt) eskisi gibi çizilir: TRY, kalan satırı yok, son gönderim satırı yok", () => {
    openFinance([{ id: "old", type: "MASRAF_TALEP", amount: 750, date: "2026-02-01", description: "Eski", status: "PENDING", paidAmount: 0 }]);
    expect(badge("old")).toBe("Bekliyor");
    expect(norm(screen.getAllByTestId("expense-request-row")[0].textContent)).toContain("750 ₺");
    expect(row("old").queryByTestId("expense-row-remaining")).toBeNull();
    expect(row("old").queryByTestId("expense-row-last-send")).toBeNull();
  });
});

describe("'Masraf Talebi' kartı — iptal toplamda yok; para birimi başına ayrı", () => {
  it("iptal edilmiş talep satır olarak görünür ama kart toplamına ve 'Ödenen'e girmez", () => {
    openFinance([request("open", "SENT", { amount: 1000 }), request("gone", "CANCELLED", { amount: 300 })]);
    expect(badge("gone")).toBe("İptal");
    expect(norm(screen.getByTestId("finance-expense-request-total").textContent)).toBe("1.000 ₺");
  });

  it("tek para birimi USD: toplam USD ile yazılır", () => {
    openFinance([request("a", "PARTIAL", { currency: "USD", amount: 250, paidAmount: 100 })]);
    expect(norm(screen.getByTestId("finance-expense-request-total").textContent)).toBe("250 USD");
    expect(norm(screen.getByTestId("finance-expense-request-paid").textContent)).toBe("Ödenen: 100 USD");
  });

  it("karışık para birimi: para birimi başına bir satır; tek toplam yazılmaz", () => {
    openFinance([request("a", "SENT", { amount: 1000 }), request("b", "PARTIAL", { currency: "USD", amount: 250, paidAmount: 100 })]);
    const total = screen.getByTestId("finance-expense-request-total");
    expect(Array.from(total.children).map((line) => norm(line.textContent))).toEqual(["1.000 ₺", "250 USD"]);
    expect(norm(total.textContent)).not.toContain("1.250");
    expect(norm(screen.getByTestId("finance-expense-request-paid").textContent)).toBe("Ödenen: 0 ₺ · 100 USD");
  });
});
