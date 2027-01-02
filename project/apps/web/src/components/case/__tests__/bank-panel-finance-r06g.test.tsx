// Owner kararı 27.12.2026, soru 51-B ve 58-A: eşleşmemiş hareket ve banka toplamları ayrı izin ister. İzni olmayan kişi hesapları yine
// görür; kapalı bölümde "hareket yok" ya da sıfır değil, nedeni yazar.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ api: { get, post: vi.fn() } }));

import { BankPanel } from "../BankPanel";

const DENIED = "Bu kayıttaki müvekkil mali bilgilerinin tamamını görme izniniz yok.";
const denied = () => Promise.reject(Object.assign(new Error(DENIED), { status: 403, body: { code: "CLIENT_FINANCE_SCOPE_DENIED", message: DENIED } }));
const ACCOUNT = { id: "h1", bankCode: "0001", bankName: "Test Bankası", iban: "TR00", currency: "TRY", ownerName: "Büro", isIntegrated: false, isPrimary: true };
const answer = (over: Record<string, () => Promise<unknown>>) =>
  get.mockImplementation((url: string) => {
    const key = Object.keys(over).find((part) => url.startsWith(part));
    return key ? over[key]() : Promise.resolve({ data: url === "/bank/accounts" ? [ACCOUNT] : url === "/bank/stats" ? { totalAccounts: 1, integratedAccounts: 0, totalTransactions: 1, unmatchedTransactions: 1, totalIncoming: 777.43, totalOutgoing: 0 } : [] });
  });

describe("BankPanel: mali izin", () => {
  beforeEach(() => { get.mockReset(); vi.spyOn(console, "error").mockImplementation(() => undefined); });

  it("izin yoksa hesaplar görünür, toplamlar ve hareketler yerine neden yazar", async () => {
    answer({ "/bank/transactions/unmatched": denied, "/bank/stats": denied });
    render(<BankPanel />);
    expect(await screen.findByText("Test Bankası")).toBeInTheDocument();
    expect(screen.getByText(`Banka toplamları gösterilmiyor. ${DENIED}`)).toBeInTheDocument();
    expect(screen.queryByText("Toplam Gelen")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Eşleşmemiş" }));
    expect(screen.getByText(`Eşleşmemiş hareketler gösterilmiyor. ${DENIED}`)).toBeInTheDocument();
    expect(screen.queryByText("Eşleşmemiş işlem yok")).toBeNull();
  });

  it("izin varsa toplamlar ve boş liste eskisi gibidir", async () => {
    answer({});
    render(<BankPanel />);
    expect(await screen.findByText("Toplam Gelen")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Eşleşmemiş (0)" }));
    expect(screen.getByText("Eşleşmemiş işlem yok")).toBeInTheDocument();
    expect(screen.queryByText(/gösterilmiyor/)).toBeNull();
  });

  it("hesap listesi alınamazsa bölümün tamamı hata gösterir", async () => {
    answer({ "/bank/accounts": denied });
    render(<BankPanel />);
    expect(await screen.findByRole("alert")).toHaveTextContent(DENIED);
  });
});
