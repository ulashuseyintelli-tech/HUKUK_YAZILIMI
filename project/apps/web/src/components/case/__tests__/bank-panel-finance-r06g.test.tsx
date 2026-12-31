// Owner kararı 27.12.2026, soru 51-B ve 58-A: eşleşmemiş hareket ve banka toplamları ayrı izin ister. İzni olmayan kişi hesapları yine
// görür; kapalı bölümde "hareket yok" ya da sıfır değil, nedeni yazar.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { get, post } }));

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

  it("soru 25-A: açıklaması teminat olan hareket sorulmadan eşleştirilmez; onay isteğe eklenir", async () => {
    const row = { id: "h9", transactionDate: "2026-10-01", amount: 777.43, currency: "TRY", transactionType: "INCOMING", description: "TEHİRİ İCRA TEMİNATI", isMatched: false };
    answer({ "/bank/transactions/unmatched": () => Promise.resolve({ data: [row] }) });
    post.mockResolvedValue({ data: { transaction: row, collection: { id: "c1" } } });
    vi.spyOn(window, "alert").mockImplementation(() => undefined);
    const ask = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    render(<BankPanel caseId="case-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Eşleşmemiş (1)" }));
    fireEvent.click(screen.getByRole("button", { name: /Eşleştir/ }));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Eşleştir/ }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith("/bank/transactions/h9/match", { caseId: "case-1", confirmedNotSecurityDeposit: true, confirmationToken: undefined });
  });
});
