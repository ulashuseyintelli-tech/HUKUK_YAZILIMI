import { describe, expect, it } from "vitest";
import {
  EXPENSE_PAST_DUE_TEXT,
  expenseCardTotals,
  expenseLastSendText,
  expenseReminderText,
  expenseRowPastDue,
  expenseStatusBadge,
  formatExpenseAmount,
} from "../expense-status-badge";

/**
 * F07 R03 PR-5 — dosya ekranı masraf satırının rozet tablosu ve yardımcı metinleri (saf).
 * Kusur (ölçüldü, OperationDeck): yalnız PAID / PARTIAL / CANCELLED ayrı yazılıyor, kalan her durum (gönderildi,
 * hatırlatıldı, gecikmiş, avukat karşıladı, eski "alındı" kaydı, bilinmeyen değer) "Bekliyor" görünüyordu.
 */
describe("expenseStatusBadge — sekiz durum ayrı rozet; bilinmeyen değer 'Bekliyor' sayılmaz", () => {
  it.each([
    ["PENDING", "Bekliyor"],
    ["SENT", "Gönderildi"],
    ["REMINDED", "Hatırlatıldı"],
    ["OVERDUE", "Gecikmiş"],
    ["PARTIAL", "Kısmi"],
    ["LAWYER_PAID", "Avukat karşıladı"],
    ["PAID", "Ödendi"],
    ["CANCELLED", "İptal"],
  ])("%s → %s", (status, label) => {
    expect(expenseStatusBadge(status)).toMatchObject({ label, known: true });
  });

  it("sekiz durumun etiketleri birbirinden farklıdır", () => {
    const labels = ["PENDING", "SENT", "REMINDED", "OVERDUE", "PARTIAL", "LAWYER_PAID", "PAID", "CANCELLED"].map((s) => expenseStatusBadge(s).label);
    expect(new Set(labels).size).toBe(8);
  });

  it("eski RECEIVED kaydı: nötr 'Eski alındı kaydı'; 'Ödendi' ya da yeşil değildir", () => {
    const badge = expenseStatusBadge("RECEIVED");
    expect(badge).toMatchObject({ label: "Eski alındı kaydı", tone: "neutral", known: true });
    expect(badge.className).not.toMatch(/emerald|green/);
    expect(expenseStatusBadge("PAID").className).toMatch(/emerald/);
  });

  it.each([["SOMETHING_NEW", "SOMETHING_NEW"], ["", "Durum bilinmiyor"], [undefined, "Durum bilinmiyor"], [null, "Durum bilinmiyor"]])(
    "bilinmeyen durum %j: nötr rozet + ham değer; 'Bekliyor' yazılmaz",
    (status, label) => {
      const badge = expenseStatusBadge(status as string | undefined);
      expect(badge).toMatchObject({ label, tone: "neutral", known: false });
      expect(badge.label).not.toBe("Bekliyor");
    },
  );
});

describe("vade göstergesi yalnız sunucunun 'pastDue' alanından gelir", () => {
  it("pastDue true ise işaret vardır; durum rozetini değiştirmez", () => {
    expect(EXPENSE_PAST_DUE_TEXT).toBe("Vadesi geçti");
    expect(expenseRowPastDue({ pastDue: true }, "SENT")).toBe(true);
    expect(expenseStatusBadge("SENT").label).toBe("Gönderildi");
  });
  it("alan yoksa / false ise işaret yoktur (ekran vadeyi kendi saatiyle hesaplamaz)", () => {
    expect(expenseRowPastDue({ dueDate: "2000-01-01T00:00:00.000Z" }, "SENT")).toBe(false);
    expect(expenseRowPastDue({ pastDue: false, dueDate: "2000-01-01T00:00:00.000Z" }, "OVERDUE")).toBe(false);
  });
  it("ekranda iptal edildiği doğrulanmış satır işaret taşımaz", () => {
    expect(expenseRowPastDue({ pastDue: true }, "CANCELLED")).toBe(false);
  });
});

describe("son gönderim sonucu ödeme durumundan ayrı bir metindir", () => {
  it("deneme yok → 'Gönderim kaydı yok'", () => {
    expect(expenseLastSendText(null)).toBe("Gönderim kaydı yok");
    expect(expenseLastSendText(undefined)).toBe("Gönderim kaydı yok");
  });
  it("SENT / NOT_SENT / UNCERTAIN ayrı metinler; neden cümlesi sunucudan gelir", () => {
    const at = "2026-03-04T09:00:00.000Z";
    expect(expenseLastSendText({ result: "SENT", at })).toMatch(/^Son gönderim: gönderildi \(/);
    const failed = expenseLastSendText({ result: "NOT_SENT", at, message: "Sentetik neden." });
    expect(failed).toMatch(/^Son gönderim: gönderilemedi \(/);
    expect(failed).toContain("Sentetik neden.");
    expect(expenseLastSendText({ result: "UNCERTAIN", at })).toMatch(/^Son gönderim: sonuç belirsiz \(/);
  });
  it("tanınmayan sonuç 'gönderildi' sayılmaz", () => {
    expect(expenseLastSendText({ result: "ELSE" as never, at: "2026-03-04T09:00:00.000Z" })).toBe("Son gönderim sonucu okunamadı");
  });
});

describe("hatırlatma sayısı ve tarihi", () => {
  it("sayı 0 / yok → metin yok", () => {
    expect(expenseReminderText(0, null)).toBeNull();
    expect(expenseReminderText(undefined, undefined)).toBeNull();
  });
  it("sayı + son tarih", () => {
    expect(expenseReminderText(2, "2026-03-04T09:00:00.000Z")).toMatch(/^2 hatırlatma · son: /);
    expect(expenseReminderText(1, null)).toBe("1 hatırlatma");
  });
});

describe("tutar talebin kendi para birimiyle yazılır", () => {
  it("TRY eskisiyle aynı; diğerlerinde ISO kodu", () => {
    expect(formatExpenseAmount(750, "TRY")).toBe("750 ₺");
    expect(formatExpenseAmount(750, undefined)).toBe("750 ₺");
    expect(formatExpenseAmount(1250.5, "USD")).toBe("1.250,5 USD");
  });
});

describe("kart toplamı: para birimi başına ayrı; iptal edilmiş talep toplamda yok", () => {
  const row = (id: string, amount: number, paidAmount: number, currency: string | undefined, status: string) => ({ id, amount, paidAmount, currency, status });
  it("tek para birimi → tek satır", () => {
    expect(expenseCardTotals([row("a", 1000, 400, "TRY", "PARTIAL"), row("b", 500, 0, undefined, "SENT")])).toEqual([{ currency: "TRY", total: 1500, paid: 400 }]);
  });
  it("karışık para birimi → para birimi başına bir satır; tutarlar birleştirilmez", () => {
    expect(expenseCardTotals([row("a", 1000, 0, "TRY", "SENT"), row("b", 200, 50, "USD", "PARTIAL"), row("c", 300, 0, "USD", "PENDING")]))
      .toEqual([{ currency: "TRY", total: 1000, paid: 0 }, { currency: "USD", total: 500, paid: 50 }]);
  });
  it("iptal edilmiş talep (sunucudan ya da ekranda doğrulanmış) toplama girmez", () => {
    const items = [row("a", 1000, 0, "TRY", "SENT"), row("b", 300, 0, "TRY", "CANCELLED"), row("c", 200, 0, "TRY", "PENDING")];
    expect(expenseCardTotals(items)).toEqual([{ currency: "TRY", total: 1200, paid: 0 }]);
    expect(expenseCardTotals(items, ["c"])).toEqual([{ currency: "TRY", total: 1000, paid: 0 }]);
  });
  it("hiç talep yok → boş liste", () => {
    expect(expenseCardTotals([])).toEqual([]);
  });
});
