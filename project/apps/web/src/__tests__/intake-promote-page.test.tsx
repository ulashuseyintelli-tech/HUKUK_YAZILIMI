import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import IntakePromotePage from "@/app/(dashboard)/client-intake/[id]/promote/page";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  api: {
    getIntakeSubmission: vi.fn(),
    getCaseDebtors: vi.fn(),
    getCase: vi.fn(),
    promoteSoftField: vi.fn(),
    promoteAddressField: vi.fn(),
    getIntakePromotionCapability: vi.fn(),
  },
}));
const getIntakePromotionCapability = api.getIntakePromotionCapability as unknown as ReturnType<typeof vi.fn>;

const getIntakeSubmission = api.getIntakeSubmission as unknown as ReturnType<typeof vi.fn>;
const getCaseDebtors = api.getCaseDebtors as unknown as ReturnType<typeof vi.fn>;
const getCase = api.getCase as unknown as ReturnType<typeof vi.fn>;
const promoteSoftField = api.promoteSoftField as unknown as ReturnType<typeof vi.fn>;
const promoteAddressField = api.promoteAddressField as unknown as ReturnType<typeof vi.fn>;

function field(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: "f1", submissionId: "s1", category: "INCOME_SOURCE", label: null,
    value: "Müteahhit", note: null, reviewStatus: "APPROVED", reviewNote: null,
    promotedRefType: null, promotedRefId: null, createdAt: "2026-06-18T10:00:00Z",
    ...over,
  };
}
function sub(fields: unknown[]) {
  return {
    id: "s1", tenantId: "t", intakeLinkId: "l", caseId: "c1", clientId: "cl",
    status: "IN_REVIEW", submittedAt: "", claimedById: null, claimedAt: null,
    reviewedById: null, reviewedAt: null, createdAt: "", fields,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getCase.mockResolvedValue({ fileNumber: "2026/1", client: { name: "Acme A.Ş." } });
  // F08 R03 PR-5: aktarım düğmesi sunucu yetenek ucuna bağlıdır.
  getIntakePromotionCapability.mockResolvedValue({ canPromote: true });
  getCaseDebtors.mockResolvedValue({
    summary: {},
    items: [{ id: "d1", caseDebtorId: "cd1", displayName: "Borçlu A" }],
  });
});

describe("IntakePromotePage (field-level promote)", () => {
  it("APPROVED soft alan → Aktar → onay modalı → promoteSoftField(fieldId, debtorId)", async () => {
    getIntakeSubmission.mockResolvedValue(sub([field()]));
    promoteSoftField.mockResolvedValue({ result: "PROMOTED", clientIntelStatementId: "cis1", submissionStatus: "COMPLETED" });
    render(<IntakePromotePage params={{ id: "s1" }} />);
    await waitFor(() => expect(getIntakeSubmission).toHaveBeenCalledWith("s1"));
    await waitFor(() => screen.getByRole("button", { name: /^Aktar$/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Aktar$/ }));
    await waitFor(() => screen.getByRole("button", { name: /Kalıcı olarak aktar/i }));
    fireEvent.click(screen.getByRole("button", { name: /Kalıcı olarak aktar/i }));
    await waitFor(() => expect(promoteSoftField).toHaveBeenCalledWith("f1", "d1"));
  });

  it("ADDRESS → Adres olarak aktar → street/city → promoteAddressField", async () => {
    getIntakeSubmission.mockResolvedValue(sub([field({ id: "fa", category: "ADDRESS", value: "X Sok 1 Kadıköy" })]));
    promoteAddressField.mockResolvedValue({ result: "PROMOTED", debtorAddressId: "da1", submissionStatus: "COMPLETED" });
    render(<IntakePromotePage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByRole("button", { name: /Adres olarak aktar/i }));
    fireEvent.click(screen.getByRole("button", { name: /Adres olarak aktar/i }));
    await waitFor(() => screen.getByLabelText("Sokak"));
    fireEvent.change(screen.getByLabelText("Sokak"), { target: { value: "X Sok 1" } });
    fireEvent.change(screen.getByLabelText("İl"), { target: { value: "İstanbul" } });
    fireEvent.click(screen.getByRole("button", { name: /Kalıcı olarak aktar/i }));
    await waitFor(() => expect(promoteAddressField).toHaveBeenCalled());
    const [fid, input] = promoteAddressField.mock.calls[0];
    expect(fid).toBe("fa");
    expect(input).toMatchObject({ debtorId: "d1", street: "X Sok 1", city: "İstanbul" });
  });

  it("ADDRESS → street/city boş → promote ÇAĞRILMAZ (validasyon)", async () => {
    getIntakeSubmission.mockResolvedValue(sub([field({ id: "fa", category: "ADDRESS", value: "ham adres" })]));
    render(<IntakePromotePage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByRole("button", { name: /Adres olarak aktar/i }));
    fireEvent.click(screen.getByRole("button", { name: /Adres olarak aktar/i }));
    await waitFor(() => screen.getByRole("button", { name: /Kalıcı olarak aktar/i }));
    fireEvent.click(screen.getByRole("button", { name: /Kalıcı olarak aktar/i }));
    await waitFor(() => screen.getByText(/sokak ve il/i));
    expect(promoteAddressField).not.toHaveBeenCalled();
  });

  it("ASSET → 'aktarılamaz' DISABLED, promote çağrısı yok", async () => {
    getIntakeSubmission.mockResolvedValue(sub([field({ id: "fas", category: "ASSET", value: "Araç" })]));
    render(<IntakePromotePage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByRole("button", { name: /aktarılamaz/i }));
    const btn = screen.getByRole("button", { name: /aktarılamaz/i }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(promoteSoftField).not.toHaveBeenCalled();
    expect(promoteAddressField).not.toHaveBeenCalled();
  });

  it("promotedRefId dolu → 'Aktarıldı' rozet, Aktar butonu YOK", async () => {
    getIntakeSubmission.mockResolvedValue(sub([field({ promotedRefType: "ClientIntelStatement", promotedRefId: "cis-old" })]));
    render(<IntakePromotePage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText(/Aktarıldı/));
    expect(screen.queryByRole("button", { name: /^Aktar$/ })).toBeNull();
  });

  it("APPROVED olmayan alan → Aktar butonu YOK ('önce onaylanmalı')", async () => {
    getIntakeSubmission.mockResolvedValue(sub([field({ reviewStatus: "PENDING" })]));
    render(<IntakePromotePage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText(/önce onaylanmalı/i));
    expect(screen.queryByRole("button", { name: /^Aktar$/ })).toBeNull();
  });

  it("toplu/submission-level aktar kontrolü YOK (yalnız field-level)", async () => {
    getIntakeSubmission.mockResolvedValue(sub([field(), field({ id: "f2", category: "STRATEGY", value: "Plan" })]));
    render(<IntakePromotePage params={{ id: "s1" }} />);
    await waitFor(() => screen.getAllByRole("button", { name: /^Aktar$/ }));
    expect(screen.queryByRole("button", { name: /tümünü aktar|gönderimi aktar|toplu/i })).toBeNull();
  });
});

describe("F08 R03 PR-5 — aktarım ekranı yeteneği ve gönderim durumunu okur (§3.12, §3.13)", () => {
  const approvedAddress = () => field({ id: "fa", category: "ADDRESS", value: "Sentetik Sokak 1" });

  it("yetenek ucu gönderim kimliğiyle okunur", async () => {
    getIntakeSubmission.mockResolvedValue(sub([field()]));
    render(<IntakePromotePage params={{ id: "s1" }} />);
    await screen.findByRole("button", { name: /^Aktar$/ });
    expect(getIntakePromotionCapability).toHaveBeenCalledWith("s1");
    expect(screen.queryByTestId("promotion-lock-notice")).toBeNull();
  });

  it.each([
    ["yetki yok", () => getIntakePromotionCapability.mockResolvedValue({ canPromote: false }), /aktarım yetkiniz yok/],
    ["okuma hatası", () => getIntakePromotionCapability.mockRejectedValue(new Error("ağ")), /Aktarım yetkiniz doğrulanamadı/],
    ["bozuk yanıt", () => getIntakePromotionCapability.mockResolvedValue({ canPromote: "evet" }), /aktarım yetkiniz yok/],
  ])("%s: onaylı alan olsa da aktarım düğmesi ÇIKMAZ, açıklama görünür", async (_label, arrange, text) => {
    arrange();
    getIntakeSubmission.mockResolvedValue(sub([field(), approvedAddress()]));
    render(<IntakePromotePage params={{ id: "s1" }} />);
    expect((await screen.findByTestId("promotion-lock-notice")).textContent).toMatch(text);
    expect(screen.queryByRole("button", { name: /^Aktar$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Adres olarak aktar/ })).toBeNull();
  });

  it.each([
    ["REJECTED", /reddedilmiştir; aktarım yapılamaz/],
    ["COMPLETED", /tamamlanmıştır/],
    ["CLIENT_SUBMITTED", /henüz incelemeye alınmamıştır/],
  ])("gönderim %s: yetki olsa da onaylı alanda aktarım düğmesi ÇIKMAZ", async (status, text) => {
    getIntakeSubmission.mockResolvedValue({ ...sub([field(), approvedAddress()]), status });
    render(<IntakePromotePage params={{ id: "s1" }} />);
    expect((await screen.findByTestId("promotion-lock-notice")).textContent).toMatch(text);
    expect(screen.queryByRole("button", { name: /^Aktar$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Adres olarak aktar/ })).toBeNull();
    expect(promoteSoftField).not.toHaveBeenCalled();
  });

  it("kısmen aktarılmış gönderimde kalan onaylı alan aktarılabilir", async () => {
    getIntakeSubmission.mockResolvedValue({ ...sub([field({ id: "f0", promotedRefId: "ref" }), field({ id: "f1" })]), status: "PARTIALLY_PROMOTED" });
    render(<IntakePromotePage params={{ id: "s1" }} />);
    expect(await screen.findAllByRole("button", { name: /^Aktar$/ })).toHaveLength(1);
  });

  async function promoteAddress(result: Record<string, unknown>, after = sub([approvedAddress()])) {
    getIntakeSubmission.mockResolvedValue(after).mockResolvedValueOnce(sub([approvedAddress()]));
    promoteAddressField.mockResolvedValue(result);
    render(<IntakePromotePage params={{ id: "s1" }} />);
    fireEvent.click(await screen.findByRole("button", { name: /Adres olarak aktar/ }));
    const boxes = await screen.findAllByRole("textbox");
    fireEvent.change(boxes[0], { target: { value: "Sentetik Sokak 1" } });
    fireEvent.change(boxes[1], { target: { value: "Sentetik İl" } });
    fireEvent.click(screen.getByRole("button", { name: /Kalıcı olarak aktar/i }));
    await waitFor(() => expect(promoteAddressField).toHaveBeenCalledTimes(1));
  }

  it("F08 K7 mükerrer adres: sonuç açık metinle gösterilir; alan mevcut adrese bağlanıp kapanır", async () => {
    await promoteAddress(
      { result: "DUPLICATE_ADDRESS", debtorAddressId: "da-1", submissionStatus: "COMPLETED" },
      { ...sub([field({ id: "fa", category: "ADDRESS", value: "Sentetik Sokak 1", promotedRefType: "DebtorAddress", promotedRefId: "da-1" })]), status: "COMPLETED" },
    );
    const notice = await screen.findByTestId("duplicate-address-notice");
    expect(notice.textContent).toContain("zaten kayıtlı");
    // Bildirim hangi borçlu ve hangi beyan için verildiğini SABİT olarak söyler.
    expect(notice.textContent).toContain('"Borçlu A" borçlusunda');
    expect(notice.textContent).toContain('Beyan: "Sentetik Sokak 1"');
    expect(notice.textContent).toContain("Yeni adres kaydı oluşturulmadı; alan mevcut adrese bağlandı ve aktarımı tamamlandı.");
    expect(screen.getByText(/^Aktarıldı/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Adres olarak aktar/ })).toBeNull();
    expect(screen.getByTestId("promotion-lock-notice").textContent).toMatch(/tamamlanmıştır/);
  });

  it("OLUMLU: gerçek aktarımda mükerrer adres bildirimi çıkmaz", async () => {
    await promoteAddress({ result: "PROMOTED", debtorAddressId: "da-2", submissionStatus: "COMPLETED" });
    await waitFor(() => expect(getIntakeSubmission).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("duplicate-address-notice")).toBeNull();
  });
});
