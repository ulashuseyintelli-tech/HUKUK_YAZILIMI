/**
 * Masraf kapısı uyarısı — "Toplam Bekleyen" satırı sunucu sözleşmesine hizalıdır (nihai kapanış B02, inceleme F-3).
 *
 * Sunucu (GET /expense-requests/case/:caseId/gate-status): bloklayan talepler birden çok para birimindeyse
 * `totalPending` NULL döner ve ayrım `totalPendingByCurrency` alanındadır; yalnız TRY talepte alan yoktur ve
 * `totalPending` TL toplamıdır. Bileşen önceden `totalPending`'i sayı sayıp biçimlendiriyordu: null değerde çiziminde
 * hata veriyor, tek dövizli toplamı da "TL" diye yazıyordu. Yalnız ağ katmanı taklit edilir; bütün değerler sentetiktir.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ExpenseGateWarning } from "../ExpenseGateWarning";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => ({ api: { checkExpenseGate: vi.fn(), canPerformUyapAction: vi.fn() } }));

type GateStatus = Awaited<ReturnType<typeof api.checkExpenseGate>>;
const row = (id: string, totalAmount: number, paidTotal: number) => ({ id, stageCode: "OPENING", totalAmount, paidTotal });
const totalRow = async () => (await screen.findByText("Toplam Bekleyen:")).parentElement as HTMLElement;

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("ExpenseGateWarning — toplam bekleyen (inceleme F-3)", () => {
  it("birden çok para birimi (totalPending null): hata vermez; toplam para birimi başına ayrı yazılır", async () => {
    // Tip sözleşmesi: sunucunun döndürdüğü gövde (null toplam + para birimi ayrımı) istemci tipine uyar.
    const status: GateStatus = {
      isBlocked: true,
      blockingExpenses: [row("f3-try", 1431.1, 0), row("f3-usd", 100, 0)],
      totalPending: null,
      totalPendingByCurrency: [{ currency: "TRY", amount: 1431.1 }, { currency: "USD", amount: 100 }],
      message: "2 adet ödenmemiş masraf talebi var. Toplam: 1431.10 TL + 100.00 USD",
    };
    vi.mocked(api.checkExpenseGate).mockResolvedValue(status);

    render(<ExpenseGateWarning caseId="f3-case" />);

    const total = await totalRow();
    expect(total).toHaveTextContent("1.431,10 TL + 100,00 USD");
    expect(screen.getByText("Masraf Ödenmeden İşlem Yapılamaz")).toBeInTheDocument();
    expect(screen.queryByText("Gate durumu kontrol edilemedi")).toBeNull();
  });

  it("tek dövizli talep: toplam talebin para birimiyle yazılır, \"TL\" yazılmaz", async () => {
    vi.mocked(api.checkExpenseGate).mockResolvedValue({
      isBlocked: true, blockingExpenses: [row("f3-usd", 250, 100)], totalPending: 150,
      totalPendingByCurrency: [{ currency: "USD", amount: 150 }],
    });

    render(<ExpenseGateWarning caseId="f3-case" />);

    const total = await totalRow();
    expect(total).toHaveTextContent("150,00 USD");
    expect(total).not.toHaveTextContent("TL");
  });

  it("karşı örnek — yalnız TRY talep (para birimi ayrımı yok): toplam eskisiyle aynıdır", async () => {
    vi.mocked(api.checkExpenseGate).mockResolvedValue({
      isBlocked: true, blockingExpenses: [row("f3-try-1", 1431.1, 0), row("f3-try-2", 500, 100)], totalPending: 1831.1,
    });

    render(<ExpenseGateWarning caseId="f3-case" />);

    expect(await totalRow()).toHaveTextContent("Toplam Bekleyen:1.831,10 TL");
  });

  it("toplam null ve para birimi ayrımı da yoksa (beklenmeyen gövde): hata vermez, tutar uydurulmaz", async () => {
    vi.mocked(api.checkExpenseGate).mockResolvedValue({ isBlocked: true, blockingExpenses: [row("f3-x", 10, 0)], totalPending: null });

    render(<ExpenseGateWarning caseId="f3-case" />);

    const total = await totalRow();
    expect(total).toHaveTextContent("Toplam Bekleyen:—");
    expect(total).not.toHaveTextContent("0,00");
  });

  it("karşı örnek — kapı açık: uyarı yerine \"işlem yapılabilir\" bildirimi (değişmedi)", async () => {
    vi.mocked(api.checkExpenseGate).mockResolvedValue({ isBlocked: false, blockingExpenses: [], totalPending: 0 });

    render(<ExpenseGateWarning caseId="f3-case" />);

    expect(await screen.findByText("Tüm masraflar ödendi - UYAP işlemleri yapılabilir")).toBeInTheDocument();
    expect(screen.queryByText("Toplam Bekleyen:")).toBeNull();
  });
});
