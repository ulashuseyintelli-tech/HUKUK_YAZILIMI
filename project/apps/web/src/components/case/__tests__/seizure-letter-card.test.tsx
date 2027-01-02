import { readFileSync } from "node:fs";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SeizureLetterCard } from "@/components/case/SeizureLetterCard";
import { api } from "@/lib/api";
import { buildApiHttpError } from "@/lib/api-error";

/** Haciz müzekkeresi ve satış talebi belgeleri dosya sayfasından alınır. Kişiler sentetiktir. */
const borclu = (id: string, name: string, lifecycleStatus = "ACTIVE") => ({ id, lifecycleStatus, debtor: { name } });
const ac = () => fireEvent.click(screen.getByRole("button", { name: /Haciz Müzekkeresi ve Satış Talebi/ }));
const indir = vi.spyOn(api, "downloadCaseLetter");

describe("dosya sayfasında haciz müzekkeresi ve satış talebi", () => {
  beforeEach(() => {
    indir.mockReset().mockResolvedValue(new Blob(["x"]));
    URL.createObjectURL = vi.fn(() => "blob:sentetik");
    URL.revokeObjectURL = vi.fn();
    HTMLAnchorElement.prototype.click = vi.fn();
  });

  it("dosya sayfasına dosyanın borçlularıyla bağlıdır", () => {
    expect(readFileSync("src/app/(dashboard)/cases/[id]/page.tsx", "utf8")).toContain("<SeizureLetterCard key={`haciz-${caseData.id}`} caseId={caseData.id} debtors={caseDebtorLinks} />");
  });

  it.each([
    ["Banka haczi", "Banka adı", "Sentetik Banka", "seizure-notice", { targetType: "BANK", targetDetails: { bankName: "Sentetik Banka" } }, /^Haciz müzekkeresi$/],
    ["Araç haczi", "Araç plakası", "00 SNT 01", "seizure-notice", { targetType: "VEHICLE", targetDetails: { plate: "00 SNT 01" } }, /^Haciz müzekkeresi$/],
    ["Maaş haczi", "İşverenin adı", "Sentetik İşveren", "seizure-notice", { targetType: "SALARY", targetDetails: { employer: "Sentetik İşveren" } }, /^Haciz müzekkeresi$/],
    ["Satış talebi", /Satışı istenen mallar/, "Birinci mal\n\n İkinci mal ", "sale-request", { assetDetails: { items: ["Birinci mal", "İkinci mal"], assetKind: "DIGER", expensesPaid: false } }, /^Satış talebi$/],
  ])("%s: bilgi yazılmadan düğmeler kapalıdır; PDF ve Word aynı bilgiyle istenir", async (tur, alan, deger, belge, govde, dugme) => {
    render(<SeizureLetterCard caseId="c1" debtors={[borclu("cd-1", "Sentetik Borçlu"), borclu("cd-9", "Pasif Borçlu", "PASSIVE")]} />);
    ac();
    fireEvent.change(screen.getByLabelText("Belge"), { target: { value: { "Banka haczi": "BANK", "Araç haczi": "VEHICLE", "Maaş haczi": "SALARY", "Satış talebi": "SALE" }[tur] } });
    expect(screen.getByRole("button", { name: "Word" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText(alan), { target: { value: deger } });
    if (tur === "Satış talebi") fireEvent.change(screen.getByLabelText("Malın türü"), { target: { value: "DIGER" } });
    for (const [name, format] of [[dugme, "pdf"], ["Word", "docx"]] as const) {
      fireEvent.click(screen.getByRole("button", { name }));
      await waitFor(() => expect(indir).toHaveBeenLastCalledWith("c1", belge, { ...govde, caseDebtorId: "cd-1" }, format, false));
      await waitFor(() => expect(screen.getByRole("button", { name: "Word" })).toBeEnabled());
    }
  });

  it("satışta malın türü seçilmeden belge istenmez; gider bildirimi yalnız işaretlenince gider ve tür değişince silinir", async () => {
    render(<SeizureLetterCard caseId="c1" debtors={[borclu("cd-1", "Sentetik Borçlu")]} />);
    ac();
    fireEvent.change(screen.getByLabelText("Belge"), { target: { value: "SALE" } });
    fireEvent.change(screen.getByLabelText(/Satışı istenen mallar/), { target: { value: "00 SNT 01" } });
    expect(screen.getByRole("button", { name: "Word" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Malın türü"), { target: { value: "DIGER" } });
    fireEvent.click(screen.getByLabelText(/^Kıymet takdiri ve satış giderlerinin tamamı peşin yatırıldı/));
    fireEvent.change(screen.getByLabelText("Malın türü"), { target: { value: "ARAC" } });
    const kutu = screen.getByLabelText(/^Muhafaza, kıymet takdiri ve satış giderlerinin tamamı peşin yatırıldı/);
    expect(kutu).not.toBeChecked();
    fireEvent.click(kutu);
    fireEvent.click(screen.getByRole("button", { name: "Word" }));
    await waitFor(() => expect(indir).toHaveBeenCalledWith("c1", "sale-request", { assetDetails: { items: ["00 SNT 01"], assetKind: "ARAC", expensesPaid: true }, caseDebtorId: "cd-1" }, "docx", false));
  });

  it("taşınmazda açıklama isteğe bağlıdır; birden çok borçluda seçim yapılmadan belge istenmez", async () => {
    render(<SeizureLetterCard caseId="c1" debtors={[borclu("cd-1", "Birinci Sentetik"), borclu("cd-2", "İkinci Sentetik")]} />);
    ac();
    fireEvent.change(screen.getByLabelText("Belge"), { target: { value: "PROPERTY" } });
    expect(screen.getByRole("button", { name: "Word" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Borçlu"), { target: { value: "cd-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Word" }));
    await waitFor(() => expect(indir).toHaveBeenCalledWith("c1", "seizure-notice", { targetType: "PROPERTY", targetDetails: {}, caseDebtorId: "cd-2" }, "docx", false));
  });

  it("metin onay bekliyorsa neden yazılır, yalnız taslak düğmeleri belge verir; bilgi değişince taslak düğmeleri kapanır", async () => {
    render(<SeizureLetterCard caseId="c1" debtors={[borclu("cd-1", "Sentetik Borçlu")]} />);
    ac();
    fireEvent.change(screen.getByLabelText("Banka adı"), { target: { value: "Sentetik Banka" } });
    indir.mockRejectedValueOnce(buildApiHttpError({ code: "RESMI_METIN_ONAY_BEKLIYOR", message: "Metin onay bekliyor." }, 400, "x"));
    fireEvent.click(screen.getByRole("button", { name: "Word" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Metin onay bekliyor.");
    fireEvent.click(await screen.findByRole("button", { name: "PDF taslağı gör" }));
    await waitFor(() => expect(indir).toHaveBeenLastCalledWith("c1", "seizure-notice", expect.objectContaining({ targetType: "BANK" }), "pdf", true));
    fireEvent.change(screen.getByLabelText("Banka adı"), { target: { value: "Başka Banka" } });
    expect(screen.queryByRole("button", { name: /taslağı/ })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("başka bir ret nedeninde taslak düğmesi çıkmaz; aktif borçlu yoksa neden yazılır", async () => {
    const { unmount } = render(<SeizureLetterCard caseId="c1" debtors={[borclu("cd-1", "Sentetik Borçlu")]} />);
    ac();
    fireEvent.change(screen.getByLabelText("Banka adı"), { target: { value: "Sentetik Banka" } });
    indir.mockRejectedValueOnce(buildApiHttpError({ code: "CLIENT_FINANCE_SCOPE_DENIED", message: "Mali izniniz yok." }, 403, "x"));
    fireEvent.click(screen.getByRole("button", { name: "Word" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Mali izniniz yok.");
    expect(screen.queryByRole("button", { name: /taslağı/ })).toBeNull();
    unmount();
    render(<SeizureLetterCard caseId="c1" debtors={[borclu("cd-1", "Pasif", "PASSIVE")]} />);
    ac();
    expect(screen.getByText(/aktif borçlu yok/)).toBeInTheDocument();
  });
});
