/**
 * K-19 / K-27: dosya kalemi penceresi faiz türünü sunucudaki listeden seçtirir ve sunucunun kabul ettiği alanlarla gönderir.
 * Önceden "TICARI_DEGISEN", "TICARI_SABIT" ve "OZEL" sunucuda olmayan değerlerdi (istek hep reddedilirdi). Veri sentetiktir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { faizTuruKatalogu } from "@/test-utils/faiz-turu-katalogu";

vi.mock("@/lib/api", () => ({ api: { createDue: vi.fn(), updateDue: vi.fn(), deleteDue: vi.fn() } }));
vi.mock("@/lib/api/client", () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));

import { api } from "@/lib/api";
import { apiClient } from "@/lib/api/client";
import { DueModal, dueFormFromRecord } from "../DueModal";

const ac = (props: Record<string, unknown> = {}) => render(<DueModal isOpen onClose={vi.fn()} caseId="dosya-1" onSuccess={vi.fn()} {...props} />);
const faizAlani = () => screen.getAllByRole("combobox").find((s) => Array.from((s as HTMLSelectElement).options).some((o) => o.value === "AKDI")) as HTMLSelectElement;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(apiClient.get).mockResolvedValue({ data: faizTuruKatalogu } as never);
  vi.mocked(api.createDue).mockResolvedValue({} as never);
});
afterEach(cleanup);

const tutarYaz = () => fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "1000" } });

describe("DueModal faiz türü", () => {
  it("avans faizi sunucunun türüyle gider", async () => {
    ac();
    await waitFor(() => expect(faizAlani()).toBeTruthy());
    tutarYaz();
    fireEvent.change(faizAlani(), { target: { value: "TICARI_DEGISEN" } });
    fireEvent.click(screen.getByRole("button", { name: "Ekle" }));
    await waitFor(() => expect(api.createDue).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.createDue).mock.calls[0][1]).toMatchObject({ interestTypeCode: "COMMERCIAL_AVANS_3095_2_2", interestType: "TICARI", interestRate: null });
  });

  it("sözleşme faizinde oran yazılmadan istek gitmez; yazılınca yüzde olarak gider", async () => {
    ac();
    await waitFor(() => expect(faizAlani()).toBeTruthy());
    tutarYaz();
    fireEvent.change(faizAlani(), { target: { value: "AKDI" } });
    fireEvent.click(screen.getByRole("button", { name: "Ekle" }));
    expect(await screen.findByText(/sıfırdan büyük geçerli bir oran/)).toBeTruthy();
    expect(api.createDue).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Yıllık oran (%)"), { target: { value: "42.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Ekle" }));
    await waitFor(() => expect(api.createDue).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.createDue).mock.calls[0][1]).toMatchObject({ interestTypeCode: "CONTRACTUAL", interestRate: 42.5 });
  });

  it("dövizli yeni kalemde tür kendiliğinden seçilmez", async () => {
    ac({ defaultCurrency: "USD" });
    await waitFor(() => expect(faizAlani()).toBeTruthy());
    expect(faizAlani().value).toBe("");
    expect(Array.from(faizAlani().options).map((o) => o.value)).toEqual(["", "TICARI_SABIT", "AKDI"]);
    tutarYaz();
    fireEvent.click(screen.getByRole("button", { name: "Ekle" }));
    expect(await screen.findByText("Asıl alacağın faiz türünü seçin.")).toBeTruthy();
    expect(api.createDue).not.toHaveBeenCalled();
  });

  it("kayıttaki tür formda kendisi olarak açılır; karşılığı kesin olmayan eski tür çevrilmez", () => {
    expect(dueFormFromRecord({ type: "PRINCIPAL", interestTypeCode: "TTK_1530" }).interestType).toBe("TTK_1530");
    expect(dueFormFromRecord({ type: "PRINCIPAL", interestType: "TICARI" }).interestType).toBe("TICARI_DEGISEN");
    expect(dueFormFromRecord({ type: "PRINCIPAL", interestType: "TEMERRUT" }).interestType).toBe("TEMERRUT");
  });
});
