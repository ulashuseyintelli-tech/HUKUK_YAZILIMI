import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { OperationDeck } from "@/components/case-detail/OperationDeck";

/**
 * Dağıtım satırı, avukatlık ücreti ve sabit ücret sözleşmesi tutarları ortak çözücüden (resolveMoneyInput) geçer.
 * Eskiden "1.234" sessizce 1,23 sayılıyordu; artık tahmin edilmez, neden söylenir ve istek gitmez.
 */
const AMBIGUOUS = /Binlik ayraç kullanmadan yazın/;
const AMBIGUOUS_INPUTS = ["1.234", "1,234", "1.234,56"];
const EQUAL_INPUTS = ["100,00", "100.00", "100"];

function openDeck(props: Record<string, unknown> = {}, total: string | number = 100) {
  render(
    <OperationDeck
      caseId="case-1"
      muhasebeKayitlari={[
        {
          id: "disp-1",
          type: "DAGITIM_BEKLIYOR",
          description: "Tahsilat dağıtım bekliyor",
          amount: Number(total),
          date: "2026-06-25",
          relatedParty: "Alacaklı A",
          status: "BEKLIYOR",
          disposition: {
            id: "disp-1",
            status: "HELD_PENDING_DISTRIBUTION",
            totalAmount: String(total),
            currency: "TRY",
            caseClientId: "case-client-1",
            beneficiaryScope: "SINGLE_CASE_CLIENT",
          },
        } as any,
      ]}
      eligibleDispositionClients={[{ id: "case-client-1", name: "Alacaklı A", role: "ALACAKLI" }]}
      {...props}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Dağıtım & Mutabakat/ }));
}

const openDistribution = () => fireEvent.click(screen.getByRole("button", { name: /Dağıtımı Belirle/ }));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("dağıtım satırı tutarı", () => {
  it.each(AMBIGUOUS_INPUTS)("%s reddedilir, yuvarlanmış tutar kaydedilmez", (value) => {
    const recommend = vi.fn();
    // Toplam 1,23: eski kodda "1.234" bu toplama eşit sayılıp kaydediliyordu.
    openDeck({ onRecommendDisposition: recommend }, "1.23");
    openDistribution();
    type("Dağıtım tutarı", value);

    const save = screen.getByRole("button", { name: /Dağıtım Önerisini Kaydet/ });
    fireEvent.click(save);
    expect(recommend).not.toHaveBeenCalled();
    expect(save).toBeDisabled();
    expect(screen.getByText(AMBIGUOUS)).toBeInTheDocument();
    expect(screen.getByLabelText("Dağıtım tutarı")).toHaveValue(value);
    // Okunamayan satır varken toplam uydurulmaz.
    expect(document.body.textContent).not.toMatch(/NaN/);
    expect(screen.getAllByText("Hesaplanamadı")).toHaveLength(2);
  });

  it.each(EQUAL_INPUTS)("%s aynı 100.00 tutarını gönderir", async (value) => {
    const recommend = vi.fn().mockResolvedValue(undefined);
    openDeck({ onRecommendDisposition: recommend });
    openDistribution();
    type("Dağıtım tutarı", value);
    fireEvent.click(screen.getByRole("button", { name: /Dağıtım Önerisini Kaydet/ }));

    await waitFor(() => expect(recommend).toHaveBeenCalledTimes(1));
    expect(recommend.mock.calls[0][1]).toEqual([{ type: "CLIENT_PAYABLE", amount: "100.00", caseClientId: "case-client-1" }]);
  });
});

describe("dağıtım önerisindeki avukatlık ücreti", () => {
  const recommendation = { suggestedLines: [], warnings: [], expenseModule: { candidates: [] } };

  it.each([...AMBIGUOUS_INPUTS, "abc", "-5"])("%s ile öneri istenmez, neden gösterilir", async (value) => {
    const prepare = vi.fn().mockResolvedValue(recommendation);
    openDeck({ onRecommendDisposition: vi.fn(), onPrepareDistributionRecommendation: prepare });
    openDistribution();
    type("Avukatlık ücreti", value);
    fireEvent.click(screen.getByRole("button", { name: /Dağıtım Önerisi Hazırla/ }));

    expect(prepare).not.toHaveBeenCalled();
    expect(await screen.findByText(value.includes("234") ? AMBIGUOUS : /Geçerli bir tutar girin/)).toBeInTheDocument();
  });

  it.each(EQUAL_INPUTS)("%s aynı 100.00 tutarını gönderir", async (value) => {
    const prepare = vi.fn().mockResolvedValue(recommendation);
    openDeck({ onRecommendDisposition: vi.fn(), onPrepareDistributionRecommendation: prepare });
    openDistribution();
    type("Avukatlık ücreti", value);
    fireEvent.click(screen.getByRole("button", { name: /Dağıtım Önerisi Hazırla/ }));

    await waitFor(() => expect(prepare).toHaveBeenCalledWith("disp-1", { attorneyFee: { mode: "AMOUNT", amount: "100.00" } }));
  });

  it("boş bırakılırsa ücretsiz öneri istenir (mevcut davranış)", async () => {
    const prepare = vi.fn().mockResolvedValue(recommendation);
    openDeck({ onRecommendDisposition: vi.fn(), onPrepareDistributionRecommendation: prepare });
    openDistribution();
    fireEvent.click(screen.getByRole("button", { name: /Dağıtım Önerisi Hazırla/ }));

    await waitFor(() => expect(prepare).toHaveBeenCalledWith("disp-1", {}));
  });
});

describe("sabit ücret sözleşmesi tutarı", () => {
  const agreement = (flatAmount: string) => ({ id: "cfa-1", feeType: "FLAT_AMOUNT", flatAmount, percentageBps: null, status: "ACTIVE" });

  async function openCreateForm(create: ReturnType<typeof vi.fn>) {
    openDeck({ onFetchActiveFeeAgreement: vi.fn().mockResolvedValue(null), onCreateFeeAgreement: create });
    await screen.findByText("Aktif ücret sözleşmesi yok.");
    fireEvent.click(screen.getByRole("button", { name: /Yeni Sözleşme/ }));
  }

  it.each(AMBIGUOUS_INPUTS)("%s ile sözleşme oluşturulmaz, neden gösterilir", async (value) => {
    const create = vi.fn().mockResolvedValue(agreement("1.23"));
    await openCreateForm(create);
    type("Ücret tutarı", value);
    fireEvent.click(screen.getByRole("button", { name: /^Oluştur$/ }));

    expect(create).not.toHaveBeenCalled();
    expect(await screen.findByText(AMBIGUOUS)).toBeInTheDocument();
  });

  it.each(EQUAL_INPUTS)("%s aynı 100.00 tutarını gönderir", async (value) => {
    const create = vi.fn().mockResolvedValue(agreement("100.00"));
    await openCreateForm(create);
    type("Ücret tutarı", value);
    fireEvent.click(screen.getByRole("button", { name: /^Oluştur$/ }));

    await waitFor(() => expect(create).toHaveBeenCalledWith("case-client-1", { feeType: "FLAT_AMOUNT", flatAmount: "100.00", note: undefined }));
  });
});

it("üç tutar alanı da metin girişidir (sayı alanı virgüllü girişi sessizce boşaltabilir)", async () => {
  openDeck({
    onRecommendDisposition: vi.fn(),
    onPrepareDistributionRecommendation: vi.fn(),
    onFetchActiveFeeAgreement: vi.fn().mockResolvedValue(null),
    onCreateFeeAgreement: vi.fn(),
  });
  await screen.findByText("Aktif ücret sözleşmesi yok.");
  fireEvent.click(screen.getByRole("button", { name: /Yeni Sözleşme/ }));
  openDistribution();
  for (const label of ["Dağıtım tutarı", "Avukatlık ücreti", "Ücret tutarı"]) {
    expect(screen.getByLabelText(label)).toHaveAttribute("inputmode", "decimal");
    expect(screen.getByLabelText(label)).not.toHaveAttribute("type", "number");
  }
});
