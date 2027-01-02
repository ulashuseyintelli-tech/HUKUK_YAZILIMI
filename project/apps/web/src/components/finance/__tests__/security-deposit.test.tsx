import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const get = vi.fn(), create = vi.fn(), close = vi.fn(), createCollection = vi.fn();
vi.mock("@/lib/api", () => ({ api: { getSecurityDeposits: (...a: unknown[]) => get(...a), createSecurityDeposit: (...a: unknown[]) => create(...a), closeSecurityDeposit: (...a: unknown[]) => close(...a), createCollection: (...a: unknown[]) => createCollection(...a) } }));

import { CollectionModal } from "../CollectionModal";
import { SecurityDepositPanel } from "../SecurityDepositPanel";

const row = { id: "t1", basis: "STAY_OF_EXECUTION", form: "CASH", amount: "45000.00", currency: "TRY", depositedAt: "2025-02-01T00:00:00.000Z", depositorName: "Sentetik Borçlu", heldBy: "Sentetik İcra Dairesi", status: "HELD" };
const payments = [{ id: "o1", status: "CONFIRMED", date: "2025-03-01T00:00:00Z", amount: 777.43, currency: "TRY" }, { id: "o2", status: "CANCELLED", date: "2025-03-01", amount: 5, currency: "TRY" }];

beforeEach(() => { vi.restoreAllMocks(); [get, create, close, createCollection].forEach((f) => f.mockReset()); get.mockResolvedValue([row]); create.mockResolvedValue({}); close.mockResolvedValue({}); createCollection.mockResolvedValue({}); });

describe("SecurityDepositPanel (soru 25-A)", () => {
  it("teminatı ödeme olmadığı yazısıyla ayrı listeler", async () => {
    render(<SecurityDepositPanel caseId="c1" currency="TRY" payments={[]} />);
    expect(await screen.findByText(/45\.000,00 TRY · Duruyor/)).toBeTruthy();
    expect(screen.getByText(/ödeme sayılmaz, borçtan düşülmez/)).toBeTruthy();
    expect(get).toHaveBeenCalledWith("c1");
  });

  it("yeni teminat ödeme ucuna değil teminat ucuna gider", async () => {
    render(<SecurityDepositPanel caseId="c1" currency="TRY" payments={[]} />);
    fireEvent.click(screen.getByText("+ Teminat Ekle"));
    const yaz = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    yaz("Teminat tutarı", "777,43"); yaz("Yatıran", "Sentetik Borçlu"); yaz("Yatırıldığı yer", "Sentetik İcra Dairesi"); yaz("Yatırıldığı gün", "2025-02-01");
    fireEvent.submit(screen.getByRole("form", { name: "Teminat ekle" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create).toHaveBeenCalledWith("c1", { basis: "STAY_OF_EXECUTION", form: "CASH", amount: 777.43, currency: "TRY", depositedAt: "2025-02-01", depositorName: "Sentetik Borçlu", heldBy: "Sentetik İcra Dairesi" });
    expect(createCollection).not.toHaveBeenCalled();
  });

  it("alacaklıya ödenen teminat yazılmış onaylı tahsilat seçilerek kapanır; ret nedeni görünür", async () => {
    close.mockRejectedValue(Object.assign(new Error("x"), { body: { message: "Bu tahsilat başka bir teminata bağlanmış." } }));
    render(<SecurityDepositPanel caseId="c1" currency="TRY" payments={payments} />);
    fireEvent.click(await screen.findByText("Teminatı kapat"));
    fireEvent.change(screen.getByLabelText("Sonuç"), { target: { value: "PAID_TO_CREDITOR" } });
    const secim = screen.getByLabelText(/Bu paranın tahsilat kaydı/) as HTMLSelectElement;
    expect([...secim.options].map((o) => o.value)).toEqual(["", "o1"]);
    fireEvent.change(secim, { target: { value: "o1" } });
    fireEvent.change(screen.getByLabelText("Neden"), { target: { value: "Ödendi" } });
    fireEvent.submit(screen.getByRole("form", { name: "Teminatı kapat" }));
    expect(await screen.findByText(/başka bir teminata bağlanmış/)).toBeTruthy();
    expect(close).toHaveBeenCalledWith("c1", "t1", expect.objectContaining({ outcome: "PAID_TO_CREDITOR", collectionId: "o1", reason: "Ödendi" }));
  });

  it("tahsilatı iptal edilmiş ödeme kaydı yeniden sonuçlandırılabilir; tahsilatı duran kayıt kapalıdır", async () => {
    const paid = (id: string, status: string) => ({ ...row, id, status: "PAID_TO_CREDITOR", collection: { id: `k-${id}`, status, date: "2025-03-01T00:00:00Z", amount: "777.43", currency: "TRY" } });
    get.mockResolvedValue([paid("t1", "CANCELLED"), paid("t2", "CONFIRMED")]);
    render(<SecurityDepositPanel caseId="c1" currency="TRY" payments={payments} />);
    expect(await screen.findByText(/artık geçerli değil/)).toBeTruthy();
    expect(screen.getAllByText("Teminatı kapat")).toHaveLength(1);
  });

  it.each([["hata", () => get.mockRejectedValue(new Error("ağ"))], ["liste olmayan yanıt", () => get.mockResolvedValue({})]])("%s boş liste gibi gösterilmez", async (_ad, kur) => {
    kur();
    render(<SecurityDepositPanel caseId="c1" payments={[]} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByText("Teminat kaydı yok")).toBeNull();
  });
});

describe("Yeni Ödeme: teminat yazan açıklama", () => {
  const kaydet = async (description: string) => {
    render(<CollectionModal isOpen onClose={vi.fn()} caseId="c1" onSuccess={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText("Opsiyonel açıklama"), { target: { value: description } });
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "777.43" } });
    fireEvent.submit(screen.getByPlaceholderText("0.00").closest("form")!);
  };
  it.each(["Tehiri icra TEMİNATI", "TEMINAT YATIRILDI", "TEMİNAT".normalize("NFD"), "teminât", "depo edilen tehiri icra bedeli", "icranın geri bırakılması için depo", "depo kararı bedeli", "T E M İ N A T", "te\u200Bminat"])("%s: onaylanmazsa istek gönderilmez", async (text) => {
    const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
    await kaydet(text);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(createCollection).not.toHaveBeenCalled();
  });
  it("teminat olmadığı onaylanırsa beyan istekle gider; başka açıklamada soru yok", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await kaydet("teminat değil, ödeme");
    await waitFor(() => expect(createCollection).toHaveBeenCalledWith("c1", expect.objectContaining({ confirmedNotSecurityDeposit: true })));
  });
  it.each(["Havale", "Depo kirası borcu", "sistemin ataması"])("teminat geçmeyen ödemede soru sorulmaz: %s", async (text) => {
    const ask = vi.spyOn(window, "confirm");
    await kaydet(text);
    await waitFor(() => expect(createCollection).toHaveBeenCalledTimes(1));
    expect(ask).not.toHaveBeenCalled();
    expect(createCollection.mock.calls[0][1]).not.toHaveProperty("confirmedNotSecurityDeposit");
  });
});
