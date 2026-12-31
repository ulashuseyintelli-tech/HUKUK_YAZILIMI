import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const getCaseDebtorLedgerBalances = vi.fn();
const completeCollectionAllocation = vi.fn();
vi.mock("@/lib/api", () => ({
  api: {
    getCaseDebtorLedgerBalances: (...a: unknown[]) => getCaseDebtorLedgerBalances(...a),
    completeCollectionAllocation: (...a: unknown[]) => completeCollectionAllocation(...a),
  },
}));

import { DebtorLedgerBalanceCard } from "../DebtorLedgerBalanceCard";

const result = {
  kaynak: "KALICI_DEFTER",
  isleyenFaizDahil: false,
  not: "işleyen faiz HARİÇTİR",
  borclular: [
    {
      caseDebtorId: "cd-k",
      debtorId: "k",
      ad: "Keşideci Ali",
      rol: "KESIDECI",
      kalemler: [
        { claimItemId: "p", kalemTuru: "PRINCIPAL", aciklama: "Çek Bedeli", paraBirimi: "TRY", tutar: 10000, tahsilEdilen: 500, kalan: 9500, ortak: true },
        { claimItemId: "t", kalemTuru: "CHECK_PENALTY", aciklama: "Çek Tazminatı", paraBirimi: "TRY", tutar: 1000, tahsilEdilen: 300, kalan: 700, ortak: false },
      ],
      toplamlar: [{ paraBirimi: "TRY", tutar: 11000, tahsilEdilen: 800, kalan: 10200 }],
    },
    {
      caseDebtorId: "cd-c",
      debtorId: "c",
      ad: "Ciranta Ayşe",
      rol: "CIRANTA",
      kalemler: [
        { claimItemId: "p", kalemTuru: "PRINCIPAL", aciklama: "Çek Bedeli", paraBirimi: "TRY", tutar: 10000, tahsilEdilen: 500, kalan: 9500, ortak: true },
      ],
      toplamlar: [{ paraBirimi: "TRY", tutar: 10000, tahsilEdilen: 500, kalan: 9500 }],
    },
  ],
  sorumlusuBulunamayanKalemler: [],
  mahsubuBekleyenTahsilatlar: [{ collectionId: "col-h", tutar: 250, paraBirimi: "TRY", sebep: "ON_BEHALF_DEBTOR_REQUIRED" }],
};

/** K3-L Faz 1c — borçlu detayında kalem bazlı borç (faiz hariç). */
describe("DebtorLedgerBalanceCard (K3-L)", () => {
  beforeEach(() => {
    getCaseDebtorLedgerBalances.mockReset().mockResolvedValue(result);
    completeCollectionAllocation.mockReset();
  });

  it("ciranta yalnız ortak bedeli görür; keşideciye ait tazminat listelenmez", async () => {
    render(<DebtorLedgerBalanceCard caseId="case-1" caseDebtorId="cd-c" />);
    await waitFor(() => expect(screen.getAllByTestId("debtor-ledger-line")).toHaveLength(1));
    expect(screen.queryByText(/Çek Tazminatı/)).toBeNull();
    expect(screen.getByTestId("debtor-ledger-total").textContent).toContain("9.500,00 TRY");
  });

  it("keşideci kendi tazminatını 'yalnız bu borçlu grubuna ait' etiketiyle görür", async () => {
    render(<DebtorLedgerBalanceCard caseId="case-1" caseDebtorId="cd-k" />);
    await waitFor(() => expect(screen.getAllByTestId("debtor-ledger-line")).toHaveLength(2));
    expect(screen.getByText(/yalnız bu borçlu grubuna ait/)).toBeTruthy();
    expect(screen.getByTestId("debtor-ledger-total").textContent).toContain("10.200,00 TRY");
    expect(screen.getByText(/işleyen faiz hariç/i)).toBeTruthy();
    expect(screen.getByTestId("debtor-ledger-held").textContent).toContain("250,00 TRY");
  });

  it("YR-4: mahsubun faiz ayrımı doğrulanamıyorsa kalan ve toplam yerine 'doğrulanamadı' ve nedeni yazar; bekleyen tahsilat görünür kalır", async () => {
    getCaseDebtorLedgerBalances.mockResolvedValue({
      ...result,
      mahsupDogrulanamadi: true,
      mahsupNotu: "Bu dosyadaki tahsilatların anapara ve faiz ayrımı doğrulanamadı.",
      borclular: result.borclular.map((b) => ({ ...b, toplamlar: [], toplamDurumu: "BELIRLENEMEDI", kalemler: b.kalemler.map((k) => ({ ...k, tahsilEdilen: null, kalan: null })) })),
    });
    render(<DebtorLedgerBalanceCard caseId="case-1" caseDebtorId="cd-k" />);
    await waitFor(() => expect(screen.getAllByTestId("debtor-ledger-line")).toHaveLength(2));
    for (const line of screen.getAllByTestId("debtor-ledger-line")) {
      expect(line.textContent).toContain("doğrulanamadı");
      expect(line.textContent).not.toMatch(/\d/);
    }
    expect(screen.getByTestId("debtor-ledger-unverified").textContent).toContain("anapara ve faiz ayrımı doğrulanamadı");
    expect(screen.queryByTestId("debtor-ledger-total")).toBeNull();
    expect(screen.getByTestId("debtor-ledger-held").textContent).toContain("250,00 TRY");
  });

  it("YR-4: işleyen faiz nedeniyle bekletilen tahsilatın nedeni sade Türkçe yazılır", async () => {
    getCaseDebtorLedgerBalances.mockResolvedValue({
      ...result,
      mahsubuBekleyenTahsilatlar: [{ collectionId: "col-h", tutar: 250, paraBirimi: "TRY", sebep: "ACCRUED_INTEREST_NOT_COVERED" }],
    });
    render(<DebtorLedgerBalanceCard caseId="case-1" caseDebtorId="cd-k" />);
    const held = await screen.findByTestId("debtor-ledger-held");
    expect(held.textContent).toMatch(/işleyen faizin alacak kalemlerinde karşılandığı doğrulanamadı/);
    expect(held.textContent).not.toMatch(/ACCRUED_INTEREST/);
  });

  it("S7-A: kuru bekleyen TL ödemede yanlış düğme yoktur; kurun nerede yazılacağı söylenir", async () => {
    getCaseDebtorLedgerBalances.mockResolvedValue({
      ...result,
      mahsubuBekleyenTahsilatlar: [{ collectionId: "col-h", tutar: 777.43, paraBirimi: "TRY", sebep: "PAYMENT_RATE_PENDING" }],
    });
    render(<DebtorLedgerBalanceCard caseId="case-1" caseDebtorId="cd-k" />);
    expect((await screen.findByTestId("debtor-ledger-held")).textContent).toMatch(/777,43 TRY — ödeme günü kuru yazılmadı.*Ödemeler bölümünde/);
    expect(screen.queryByTestId("debtor-ledger-complete-hold")).toBeNull();
  });

  it("K3-L tamamlama: 'Bu borçlu hesabına mahsup et' AÇIK borçlu kimliğiyle sunucuya gider; sonuç sonrası bakiye yeniden okunur", async () => {
    completeCollectionAllocation.mockResolvedValue({
      collectionId: "col-h",
      allocationHoldId: "hold-1",
      status: "RELEASED",
      replayed: false,
      onBehalfCaseDebtorId: "cd-k",
      ledgerEntryId: "le-1",
      allocatedAmount: 250,
      heldOverpaymentAmount: 0,
      ledgerAllocationCount: 1,
    });
    render(<DebtorLedgerBalanceCard caseId="case-1" caseDebtorId="cd-k" />);
    await waitFor(() => expect(screen.getByTestId("debtor-ledger-complete-hold")).toBeTruthy());
    expect(getCaseDebtorLedgerBalances).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("debtor-ledger-complete-hold"));
    await waitFor(() => expect(completeCollectionAllocation).toHaveBeenCalledTimes(1));
    expect(completeCollectionAllocation).toHaveBeenCalledWith("case-1", "col-h", { caseDebtorId: "cd-k", confirmationToken: undefined });
    await waitFor(() => expect(screen.getByTestId("debtor-ledger-completion-message").textContent).toContain("Mahsup tamamlandı"));
    expect(getCaseDebtorLedgerBalances).toHaveBeenCalledTimes(2);
  });

  it("K3-L tamamlama: tekrar (replayed) yanıtı 'yeni kayıt üretilmedi' olarak gösterilir", async () => {
    completeCollectionAllocation.mockResolvedValue({
      collectionId: "col-h",
      allocationHoldId: "hold-1",
      status: "RELEASED",
      replayed: true,
      onBehalfCaseDebtorId: "cd-k",
      ledgerEntryId: "le-1",
      allocatedAmount: 250,
      heldOverpaymentAmount: 0,
      ledgerAllocationCount: 1,
    });
    render(<DebtorLedgerBalanceCard caseId="case-1" caseDebtorId="cd-k" />);
    await waitFor(() => expect(screen.getByTestId("debtor-ledger-complete-hold")).toBeTruthy());
    fireEvent.click(screen.getByTestId("debtor-ledger-complete-hold"));
    await waitFor(() => expect(screen.getByTestId("debtor-ledger-completion-message").textContent).toContain("yeni kayıt üretilmedi"));
  });
});

/** Kayıttan SONRA görünürlük: borçlu adına izlenen fazla ödeme (sunucu tutarı; istemci hesap yapmaz). */
describe("DebtorLedgerBalanceCard — borçlu adına izlenen fazla ödeme", () => {
  const overpaymentNote =
    "Borçlu adına izlenen fazla ödeme, borçlunun sorumluluğunu aşan ve mahsup edilemeyen tutardır: borçtan düşülmez, başka borçluya aktarılmaz ve tahsilat iptaliyle kapanır. İade ve başka borca mahsup komutları bu sürümde yoktur.";
  const withOverpayment = {
    ...result,
    mahsubuBekleyenTahsilatlar: [],
    fazlaOdemeNotu: overpaymentNote,
    borclular: [
      { ...result.borclular[0], borcluAdinaFazlaOdeme: [{ paraBirimi: "TRY", tutar: 600, tahsilatSayisi: 1 }] },
      result.borclular[1],
    ],
  };

  beforeEach(() => {
    getCaseDebtorLedgerBalances.mockReset().mockResolvedValue(withOverpayment);
    completeCollectionAllocation.mockReset();
  });

  it("atfedildiği borçluda tutar, tahsilat sayısı ve sunucu notuyla görünür; kalan rakamı DEĞİŞMEZ", async () => {
    render(<DebtorLedgerBalanceCard caseId="case-1" caseDebtorId="cd-k" />);
    const box = await screen.findByTestId("debtor-ledger-overpayment");
    expect(box.textContent).toContain("Bu borçlu adına izlenen fazla ödeme");
    expect(screen.getByTestId("debtor-ledger-overpayment-amount").textContent).toBe("600,00 TRY (1 tahsilat)");
    expect(box.textContent).toContain("borçtan düşülmez");
    expect(box.textContent).toContain("İade ve başka borca mahsup komutları bu sürümde yoktur");
    // Fazla ödeme kalana eklenmez / kalandan düşülmez.
    expect(screen.getByTestId("debtor-ledger-total").textContent).toContain("10.200,00 TRY");
  });

  it("başka borçlunun kartında GÖRÜNMEZ", async () => {
    render(<DebtorLedgerBalanceCard caseId="case-1" caseDebtorId="cd-c" />);
    await waitFor(() => expect(screen.getAllByTestId("debtor-ledger-line")).toHaveLength(1));
    expect(screen.queryByTestId("debtor-ledger-overpayment")).toBeNull();
  });

  it("birden çok para birimi ayrı yazılır; sunucu alanı yoksa kutu hiç çizilmez", async () => {
    getCaseDebtorLedgerBalances.mockResolvedValue({
      ...withOverpayment,
      borclular: [
        {
          ...result.borclular[0],
          borcluAdinaFazlaOdeme: [
            { paraBirimi: "EUR", tutar: 20, tahsilatSayisi: 1 },
            { paraBirimi: "TRY", tutar: 750.5, tahsilatSayisi: 2 },
          ],
        },
        result.borclular[1],
      ],
    });
    const { unmount } = render(<DebtorLedgerBalanceCard caseId="case-1" caseDebtorId="cd-k" />);
    expect((await screen.findByTestId("debtor-ledger-overpayment-amount")).textContent).toBe("20,00 EUR (1 tahsilat) + 750,50 TRY (2 tahsilat)");
    unmount();

    getCaseDebtorLedgerBalances.mockResolvedValue(result);
    render(<DebtorLedgerBalanceCard caseId="case-1" caseDebtorId="cd-k" />);
    await waitFor(() => expect(screen.getAllByTestId("debtor-ledger-line")).toHaveLength(2));
    expect(screen.queryByTestId("debtor-ledger-overpayment")).toBeNull();
  });
});
