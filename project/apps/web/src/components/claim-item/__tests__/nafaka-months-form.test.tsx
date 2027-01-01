import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NafakaMonthsDialog, NafakaMonthsForm } from "@/components/claim-item/NafakaMonthsForm";
import { api } from "@/lib/api";
import { buildNafakaMonths, isNafakaCase, nafakaClaimProblem, type NafakaMonthsInput } from "@/lib/nafaka-months";

/** S27: nafaka ay ay ayrı kalemdir; faiz istenmiyorsa gerekçesi yazılır. Değerler sentetiktir. */
vi.mock("@/lib/api", () => ({ api: { createDue: vi.fn(), updateDue: vi.fn(), deleteDue: vi.fn() } }));

const INPUT: NafakaMonthsInput = { kind: "TEDBIR", label: "", firstMonth: "2025-12", lastMonth: "2026-02", amount: "777,43", paymentDay: "31", decisionDate: "", noInterest: false, noInterestReason: "" };
const rowsOf = (patch: Partial<NafakaMonthsInput> = {}) => {
  const result = buildNafakaMonths({ ...INPUT, ...patch });
  if ("error" in result) throw new Error(result.error);
  return result.rows;
};
const fill = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => vi.clearAllMocks());

describe("buildNafakaMonths", () => {
  it("yıl sınırını geçer; ödeme günü kısa ayda ayın son gününe çekilir; faiz vadeden başlar", () => {
    expect(rowsOf().map((row) => [row.key, row.dueDate, row.interestStartDate, row.amount])).toEqual([
      ["TEDBIR::2025-12", "2025-12-31", "2025-12-31", 777.43],
      ["TEDBIR::2026-01", "2026-01-31", "2026-01-31", 777.43],
      ["TEDBIR::2026-02", "2026-02-28", "2026-02-28", 777.43],
    ]);
  });

  it("karar tarihine kadar birikmiş aylarda faiz karar tarihinden, sonrakilerde vadeden başlar", () => {
    expect(rowsOf({ decisionDate: "2026-02-10" }).map((row) => row.interestStartDate)).toEqual(["2026-02-10", "2026-02-10", "2026-02-28"]);
  });

  it.each<[Partial<NafakaMonthsInput>, string]>([
    [{ firstMonth: "" }, "İlk ve son ayı seçin."],
    [{ lastMonth: "2025-11" }, "Son ay, ilk aydan önce olamaz."],
    [{ amount: "0" }, "Aylık tutarı kuruşuyla yazın."],
    [{ paymentDay: "0" }, "Ödeme gününü 1 ile 31 arasında yazın."],
    [{ noInterest: true, noInterestReason: " " }, "Faiz istenmiyorsa gerekçesini yazın."],
  ])("eksik girdide kalem üretilmez: %j", (patch, error) => {
    expect(buildNafakaMonths({ ...INPUT, ...patch })).toEqual({ error });
  });

  it("listede olan ay ikinci kez eklenmez", () => {
    expect(buildNafakaMonths(INPUT, ["TEDBIR::2026-01"])).toEqual({ error: "Ocak 2026 için bu nafaka zaten listede." });
  });
});

it("nafakaClaimProblem: tek toplam ve vadeden önce faiz reddedilir; başka kaleme karışılmaz", () => {
  expect(nafakaClaimProblem({ kalemTuru: "NAFAKA_CARI" })).toContain("tek kalem olarak yazılmaz");
  expect(nafakaClaimProblem({ kalemTuru: "NAFAKA_BIRIKIMIS", nafakaAnahtari: "TEDBIR::2026-01", vadeTarihi: "2026-01-31", nafakaFaizBaslangici: "2026-01-30" })).toContain("vadesinden önce");
  expect(nafakaClaimProblem({ kalemTuru: "FATURA" })).toBeNull();
});

it("isNafakaCase: alt kategori ya da takip türü nafaka olan dosya", () => {
  expect([{ subCategory: "NAFAKA" }, { subCategory: "GENEL", takipTuru: { code: "NAFAKA" } }, { subCategory: "GENEL" }].map(isNafakaCase)).toEqual([true, true, false]);
});

it("form: faiz istenmiyorsa gerekçe yazılmadan eklenemez", async () => {
  const onSubmit = vi.fn(() => true);
  render(<NafakaMonthsForm onSubmit={onSubmit} />);
  fill("İlk ay", "2026-01");
  fill("Son ay", "2026-01");
  fill("Aylık tutar (TL)", "777,43");
  fireEvent.click(screen.getByLabelText("Faiz istenmiyor"));
  expect(screen.getByRole("button", { name: "Ayları ekle" })).toBeDisabled();
  expect(screen.getByText("Faiz istenmiyorsa gerekçesini yazın.")).toBeInTheDocument();
  fill("Faiz istenmeme gerekçesi", "Müvekkil faiz istemiyor");
  fireEvent.click(screen.getByRole("button", { name: "1 ayı ekle" }));
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith([expect.objectContaining({ interestStartDate: null, noInterestReason: "Müvekkil faiz istemiyor" })]));
});

it("açık dosya: her ay ayrı onaya gider; reddedilen ay nedeniyle gösterilir", async () => {
  vi.mocked(api.createDue)
    .mockResolvedValueOnce({ approvalRequired: true, message: "onaya gönderildi" } as never)
    .mockRejectedValueOnce(new Error("2026-02 nafakası dosyada zaten kayıtlı."));
  render(<NafakaMonthsDialog caseId="case-1" onClose={vi.fn()} onChanged={vi.fn()} />);
  fill("İlk ay", "2026-01");
  fill("Son ay", "2026-02");
  fill("Aylık tutar (TL)", "777,43");
  fireEvent.click(screen.getByRole("button", { name: "2 ayı ekle" }));
  expect(await screen.findByRole("status")).toHaveTextContent("1 ay onaya gönderildi.");
  expect(screen.getByRole("alert")).toHaveTextContent("Tedbir nafakası - Şubat 2026: 2026-02 nafakası dosyada zaten kayıtlı.");
  expect(vi.mocked(api.createDue).mock.calls[0]).toEqual(["case-1", {
    type: "PRINCIPAL", description: "Tedbir nafakası - Ocak 2026", amount: 777.43, dueDate: "2026-01-01", currency: "TRY",
    nafakaPeriodKey: "TEDBIR::2026-01", interestTypeCode: "LEGAL_3095", interestStartDate: "2026-01-01",
  }]);
});

it("açık dosya: talebi zaten bekleyen ya da doğrudan eklenen ay onaya gönderildi diye yazılmaz", async () => {
  vi.mocked(api.createDue)
    .mockResolvedValueOnce({ approvalRequired: true, alreadyPending: true, message: "zaten bekliyor" } as never)
    .mockResolvedValueOnce({ approvalRequired: true, message: "onaya gönderildi" } as never)
    .mockResolvedValueOnce({ id: "due-1" } as never);
  const onChanged = vi.fn();
  render(<NafakaMonthsDialog caseId="case-1" onClose={vi.fn()} onChanged={onChanged} />);
  fill("İlk ay", "2026-01");
  fill("Son ay", "2026-03");
  fill("Aylık tutar (TL)", "777,43");
  fireEvent.click(screen.getByRole("button", { name: "3 ayı ekle" }));
  const status = await screen.findByRole("status");
  expect(status).toHaveTextContent("1 ay onaya gönderildi.");
  expect(status).toHaveTextContent("1 ayın talebi zaten onay bekliyor; yeni talep açılmadı: Tedbir nafakası - Ocak 2026.");
  expect(status).toHaveTextContent("1 ay dosyaya eklendi.");
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it("açık dosya: bütün ayların talebi zaten bekliyorsa gönderildi denmez", async () => {
  vi.mocked(api.createDue).mockResolvedValue({ approvalRequired: true, alreadyPending: true, message: "zaten bekliyor" } as never);
  render(<NafakaMonthsDialog caseId="case-1" onClose={vi.fn()} onChanged={vi.fn()} />);
  fill("İlk ay", "2026-01");
  fill("Son ay", "2026-02");
  fill("Aylık tutar (TL)", "777,43");
  fireEvent.click(screen.getByRole("button", { name: "2 ayı ekle" }));
  const status = await screen.findByRole("status");
  expect(status).toHaveTextContent("2 ayın talebi zaten onay bekliyor; yeni talep açılmadı");
  expect(status).not.toHaveTextContent("gönderildi");
});

it("açık dosya: 24 aydan uzun aralık gönderilmez", async () => {
  render(<NafakaMonthsDialog caseId="case-1" onClose={vi.fn()} onChanged={vi.fn()} />);
  fill("İlk ay", "2024-01");
  fill("Son ay", "2026-01");
  fill("Aylık tutar (TL)", "777,43");
  fireEvent.click(screen.getByRole("button", { name: "25 ayı ekle" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("en çok 24 ay");
  expect(api.createDue).not.toHaveBeenCalled();
});
