import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import IntakeSubmissionDetailPage from "@/app/(dashboard)/client-intake/[id]/page";
import { api } from "@/lib/api";
import { bulkReviewIntakeFieldsExpecting, getIntakeReviewCapability, reviewIntakeFieldExpecting } from "@/lib/intake-api";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock("@/lib/api", () => ({
  api: {
    getIntakeSubmission: vi.fn(),
    getCase: vi.fn(),
    claimIntakeSubmission: vi.fn(),
    reviewIntakeField: vi.fn(),
    bulkReviewIntakeFields: vi.fn(),
    rejectIntakeSubmission: vi.fn(),
  },
}));

// F08 R03 PR-5: ekran kullanıcının kendi inceleme yetkisini okur; yalnız bu okuma taklit edilir.
vi.mock("@/lib/intake-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/intake-api")>()),
  getIntakeReviewCapability: vi.fn(),
  // Alan kararları ekranın gördüğü durumla birlikte bu iki yardımcıdan gider (§3.9).
  reviewIntakeFieldExpecting: vi.fn(),
  bulkReviewIntakeFieldsExpecting: vi.fn(),
}));
const reviewCapability = getIntakeReviewCapability as unknown as ReturnType<typeof vi.fn>;

const getIntakeSubmission = api.getIntakeSubmission as unknown as ReturnType<typeof vi.fn>;
const getCase = api.getCase as unknown as ReturnType<typeof vi.fn>;
const claimIntakeSubmission = api.claimIntakeSubmission as unknown as ReturnType<typeof vi.fn>;
const reviewIntakeField = reviewIntakeFieldExpecting as unknown as ReturnType<typeof vi.fn>;
const bulkReviewIntakeFields = bulkReviewIntakeFieldsExpecting as unknown as ReturnType<typeof vi.fn>;
const rejectIntakeSubmission = api.rejectIntakeSubmission as unknown as ReturnType<typeof vi.fn>;

function field(over: Record<string, unknown> = {}) {
  return {
    id: "f1",
    submissionId: "s1",
    category: "INCOME_SOURCE",
    label: null,
    value: "Müteahhit",
    note: null,
    reviewStatus: "PENDING",
    reviewNote: null,
    promotedRefType: null,
    promotedRefId: null,
    createdAt: "2026-06-17T10:00:00Z",
    ...over,
  };
}

function detail(over: Record<string, unknown> = {}) {
  return {
    id: "s1",
    tenantId: "t",
    intakeLinkId: "l1",
    caseId: "c1",
    clientId: "cl1",
    status: "IN_REVIEW",
    submittedAt: "2026-06-17T10:00:00Z",
    claimedById: null,
    claimedAt: null,
    reviewedById: null,
    reviewedAt: null,
    createdAt: "2026-06-17T10:00:00Z",
    fields: [field()],
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getCase.mockResolvedValue({ fileNumber: "2025/1", client: { name: "Acme" } });
  reviewCapability.mockResolvedValue({ canReview: true });
});

describe("IntakeSubmissionDetailPage (REVIEW-ONLY)", () => {
  it("IN_REVIEW: alanları + Onayla/Reddet gösterir; Onayla → reviewIntakeField", async () => {
    getIntakeSubmission.mockResolvedValue(detail());
    reviewIntakeField.mockResolvedValue(detail({ fields: [field({ reviewStatus: "APPROVED" })] }));
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => expect(screen.getByText("Müteahhit")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Onayla" }));
    await waitFor(() => expect(reviewIntakeField).toHaveBeenCalledWith("f1", "APPROVE", "PENDING"));
  });

  it("CLIENT_SUBMITTED: 'İncelemeyi üstlen' var; claim çağrılır", async () => {
    getIntakeSubmission.mockResolvedValue(detail({ status: "CLIENT_SUBMITTED" }));
    claimIntakeSubmission.mockResolvedValue(detail({ status: "IN_REVIEW" }));
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Müteahhit"));

    // claim öncesi alan review butonu YOK
    expect(screen.queryByRole("button", { name: "Onayla" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /İncelemeyi üstlen/ }));
    await waitFor(() => expect(claimIntakeSubmission).toHaveBeenCalledWith("s1"));
  });

  it("toplu onay: alan seç → bulkReviewIntakeFields", async () => {
    getIntakeSubmission.mockResolvedValue(detail());
    bulkReviewIntakeFields.mockResolvedValue(detail({ fields: [field({ reviewStatus: "APPROVED" })] }));
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Müteahhit"));

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Seçili alanları onayla/ }));
    await waitFor(() => expect(bulkReviewIntakeFields).toHaveBeenCalledWith("s1", ["f1"], "APPROVE", "PENDING"));
  });

  // F08 R03 PR-5 (§3.10): ret artık gerekçeyle gönderilir; gerekçe girilmeden istek gitmez.
  it("gönderimi reddet → gerekçe girilir → rejectIntakeSubmission(id, gerekçe)", async () => {
    getIntakeSubmission.mockResolvedValue(detail());
    rejectIntakeSubmission.mockResolvedValue(detail({ status: "REJECTED" }));
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Müteahhit"));
    await waitFor(() => expect((screen.getByRole("button", { name: /Gönderimi reddet/ }) as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(screen.getByRole("button", { name: /Gönderimi reddet/ }));
    expect(rejectIntakeSubmission).not.toHaveBeenCalled();
    const confirm = screen.getByRole("button", { name: "Reddi onayla" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Ret gerekçesi"), { target: { value: "   " } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Ret gerekçesi"), { target: { value: "  Beyan dosyayla ilgili değil  " } });
    fireEvent.click(confirm);
    await waitFor(() => expect(rejectIntakeSubmission).toHaveBeenCalledWith("s1", "Beyan dosyayla ilgili değil"));
    await waitFor(() => expect(screen.queryByTestId("reject-reason-panel")).toBeNull());
  });

  it("ret gerekçesi: vazgeçilince istek gitmez ve gerekçe silinir", async () => {
    getIntakeSubmission.mockResolvedValue(detail());
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Müteahhit"));
    await waitFor(() => expect((screen.getByRole("button", { name: /Gönderimi reddet/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /Gönderimi reddet/ }));
    fireEvent.change(screen.getByLabelText("Ret gerekçesi"), { target: { value: "taslak" } });
    fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
    expect(screen.queryByTestId("reject-reason-panel")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Gönderimi reddet/ }));
    expect((screen.getByLabelText("Ret gerekçesi") as HTMLTextAreaElement).value).toBe("");
    expect(rejectIntakeSubmission).not.toHaveBeenCalled();
  });

  it("MİMARİ SINIR: promote/aktarım kontrolü EKRANDA YOK", async () => {
    getIntakeSubmission.mockResolvedValue(detail());
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Müteahhit"));

    expect(screen.queryByRole("button", { name: /promote|aktar|kanon/i })).toBeNull();
    expect(screen.queryByText(/promote|kanoniğe aktar/i)).toBeNull();
  });
});

describe("F08 R03 PR-5 — ekran inceleme yetkisini önceden gösterir (§3.12)", () => {
  const buttons = (name: RegExp | string) => screen.getAllByRole("button", { name }) as HTMLButtonElement[];

  it.each([
    ["izin yok", () => reviewCapability.mockResolvedValue({ canReview: false }), /inceleme izniniz yok/],
    ["okuma hatası", () => reviewCapability.mockRejectedValue(new Error("ağ")), /İnceleme yetkiniz doğrulanamadı/],
    ["bozuk yanıt", () => reviewCapability.mockResolvedValue({ canReview: "evet" }), /inceleme izniniz yok/],
  ])("IN_REVIEW + %s: karar / ret düğmeleri ve seçim kutusu KAPALI, açıklama görünür", async (_label, arrange, text) => {
    arrange();
    getIntakeSubmission.mockResolvedValue(detail());
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    expect((await screen.findByTestId("review-capability-notice")).textContent).toMatch(text);

    for (const name of ["Onayla", "Reddet", /Seçili alanları onayla/, /Seçili alanları reddet/, /Gönderimi reddet/]) {
      for (const button of buttons(name)) expect(button.disabled).toBe(true);
    }
    expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Onayla" }));
    fireEvent.click(screen.getByRole("button", { name: /Gönderimi reddet/ }));
    expect(reviewIntakeField).not.toHaveBeenCalled();
    expect(screen.queryByTestId("reject-reason-panel")).toBeNull();
  });

  it("CLIENT_SUBMITTED + izin yok: 'İncelemeyi üstlen' KAPALI ve istek gitmez", async () => {
    reviewCapability.mockResolvedValue({ canReview: false });
    getIntakeSubmission.mockResolvedValue(detail({ status: "CLIENT_SUBMITTED" }));
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await screen.findByTestId("review-capability-notice");
    const claim = screen.getByRole("button", { name: /İncelemeyi üstlen/ }) as HTMLButtonElement;
    expect(claim.disabled).toBe(true);
    fireEvent.click(claim);
    expect(claimIntakeSubmission).not.toHaveBeenCalled();
  });

  it("yetki okuması sürerken düğmeler KAPALI; açık `true` gelince açılır ve uyarı çıkmaz", async () => {
    let resolve!: (value: { canReview: boolean }) => void;
    reviewCapability.mockReturnValue(new Promise((r) => { resolve = r; }));
    getIntakeSubmission.mockResolvedValue(detail());
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Müteahhit"));
    expect((screen.getByRole("button", { name: "Onayla" }) as HTMLButtonElement).disabled).toBe(true);
    resolve({ canReview: true });
    await waitFor(() => expect((screen.getByRole("button", { name: "Onayla" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByTestId("review-capability-notice")).toBeNull();
  });

  it("karar verilecek bir şey yoksa (reddedilmiş gönderim) izin uyarısı gösterilmez", async () => {
    reviewCapability.mockResolvedValue({ canReview: false });
    getIntakeSubmission.mockResolvedValue(detail({ status: "REJECTED", fields: [field({ reviewStatus: "REJECTED" })] }));
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Müteahhit"));
    await waitFor(() => expect(reviewCapability).toHaveBeenCalled());
    expect(screen.queryByTestId("review-capability-notice")).toBeNull();
    expect(screen.queryByRole("button", { name: "Onayla" })).toBeNull();
  });

  it("kısmen aktarılmış gönderimde kalan alan kararlanabilir; aktarılmış alan düzenlenemez (§3.11)", async () => {
    getIntakeSubmission.mockResolvedValue(detail({
      status: "PARTIALLY_PROMOTED",
      fields: [field({ id: "f1", reviewStatus: "APPROVED", promotedRefId: "ref-1" }), field({ id: "f2", value: "Kalan alan" })],
    }));
    reviewIntakeField.mockResolvedValue(detail({ status: "PARTIALLY_PROMOTED" }));
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Kalan alan"));
    await waitFor(() => expect((screen.getByRole("button", { name: "Reddet" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getAllByRole("button", { name: "Onayla" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Reddet" }));
    await waitFor(() => expect(reviewIntakeField).toHaveBeenCalledWith("f2", "REJECT", "PENDING"));
    // Kısmen aktarılmış gönderim bütün olarak reddedilemez (kural değişmedi).
    expect(screen.queryByRole("button", { name: /Gönderimi reddet/ })).toBeNull();
  });

  it("toplu karar: uygulanamayan alan sessizce geçilmez, sayım gösterilir (§3.9)", async () => {
    // Sunucunun gerçekten ürettiği biçim: en az bir alan uygulanmıştır (hiçbiri uygulanamazsa 409 döner).
    const two = () => [field({ id: "f1" }), field({ id: "f2", value: "İkinci alan" })];
    getIntakeSubmission.mockResolvedValue(detail({ fields: two() }));
    bulkReviewIntakeFields.mockResolvedValue({
      ...detail({ fields: two() }),
      bulkResult: { applied: 1, rejectedFields: [{ fieldId: "f2", reason: "STATUS_CONFLICT" }] },
    });
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("İkinci alan"));
    await waitFor(() => expect((screen.getAllByRole("checkbox")[0] as HTMLInputElement).disabled).toBe(false));
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: /Seçili alanları onayla/ }));
    expect((await screen.findByTestId("bulk-review-notice")).textContent).toContain("1 alana karar uygulandı; 1 alana uygulanamadı");
    expect(bulkReviewIntakeFields).toHaveBeenCalledWith("s1", ["f1", "f2"], "APPROVE", "PENDING");
  });

  it("toplu karar: hiçbir alana uygulanamadıysa (409) sunucunun açıklaması gösterilir, sayım bildirimi çıkmaz ve güncel durum yeniden okunur", async () => {
    getIntakeSubmission.mockResolvedValue(detail());
    bulkReviewIntakeFields.mockRejectedValue(Object.assign(new Error("Seçili alanların durumu değişmiş."), { status: 409 }));
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Müteahhit"));
    await waitFor(() => expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Seçili alanları onayla/ }));
    expect(await screen.findByText("Seçili alanların durumu değişmiş.")).toBeTruthy();
    expect(screen.queryByTestId("bulk-review-notice")).toBeNull();
    expect(getIntakeSubmission).toHaveBeenCalledTimes(2);
  });

  it("toplu karar: seçim karışık durumdaysa ortak durum gönderilmez", async () => {
    const mixed = () => [field({ id: "f1" }), field({ id: "f2", value: "Onaylı alan", reviewStatus: "APPROVED" })];
    getIntakeSubmission.mockResolvedValue(detail({ fields: mixed() }));
    bulkReviewIntakeFields.mockResolvedValue(detail({ fields: mixed() }));
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Onaylı alan"));
    await waitFor(() => expect((screen.getAllByRole("checkbox")[0] as HTMLInputElement).disabled).toBe(false));
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: /Seçili alanları reddet/ }));
    await waitFor(() => expect(bulkReviewIntakeFields).toHaveBeenCalledWith("s1", ["f1", "f2"], "REJECT", undefined));
  });

  it("yazma ucu 403 dönerse yetki yeniden okunur: düğmeler kapanır ve izin açıklaması çıkar", async () => {
    getIntakeSubmission.mockResolvedValue(detail());
    reviewIntakeField.mockRejectedValue(Object.assign(new Error("Bu işlem için inceleme izniniz yok."), { status: 403 }));
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Müteahhit"));
    await waitFor(() => expect((screen.getByRole("button", { name: "Onayla" }) as HTMLButtonElement).disabled).toBe(false));
    reviewCapability.mockResolvedValue({ canReview: false }); // izin oturum içinde geri alındı
    fireEvent.click(screen.getByRole("button", { name: "Onayla" }));
    expect(await screen.findByTestId("review-capability-notice")).toBeTruthy();
    expect(screen.getByText("Bu işlem için inceleme izniniz yok.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Onayla" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Reddet" }) as HTMLButtonElement).disabled).toBe(true);
    expect(reviewCapability).toHaveBeenCalledTimes(2);
  });

  it("alan kararı 409 dönerse (alan o arada değişmiş) açıklama gösterilir ve güncel durum yüklenir", async () => {
    getIntakeSubmission.mockResolvedValueOnce(detail());
    getIntakeSubmission.mockResolvedValue(detail({ fields: [field({ reviewStatus: "APPROVED" })] }));
    reviewIntakeField.mockRejectedValue(Object.assign(new Error("Alanın durumu değişmiş."), { status: 409 }));
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Müteahhit"));
    await waitFor(() => expect((screen.getByRole("button", { name: "Reddet" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Reddet" }));
    expect(await screen.findByText("Alanın durumu değişmiş.")).toBeTruthy();
    expect(reviewIntakeField).toHaveBeenCalledWith("f1", "REJECT", "PENDING");
    expect(getIntakeSubmission).toHaveBeenCalledTimes(2);
  });

  it("ret gerekçesi alanı zorunlu olarak işaretlidir ve açıklamasına bağlıdır", async () => {
    getIntakeSubmission.mockResolvedValue(detail());
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Müteahhit"));
    await waitFor(() => expect((screen.getByRole("button", { name: /Gönderimi reddet/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /Gönderimi reddet/ }));
    const box = screen.getByLabelText("Ret gerekçesi");
    expect(box.getAttribute("aria-required")).toBe("true");
    expect(document.getElementById(box.getAttribute("aria-describedby") ?? "")?.textContent).toContain("Gerekçe zorunludur");
  });

  it("toplu karar: hepsi uygulandıysa uyarı yoktur", async () => {
    getIntakeSubmission.mockResolvedValue(detail());
    bulkReviewIntakeFields.mockResolvedValue({ ...detail(), bulkResult: { applied: 1, rejectedFields: [] } });
    render(<IntakeSubmissionDetailPage params={{ id: "s1" }} />);
    await waitFor(() => screen.getByText("Müteahhit"));
    await waitFor(() => expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Seçili alanları onayla/ }));
    await waitFor(() => expect(bulkReviewIntakeFields).toHaveBeenCalled());
    expect(screen.queryByTestId("bulk-review-notice")).toBeNull();
  });
});
