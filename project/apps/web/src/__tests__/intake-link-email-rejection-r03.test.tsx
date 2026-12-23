import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import IntakeLinksCard from "@/components/case/IntakeLinksCard";
import { buildApiHttpError } from "@/lib/api-error";
import { api } from "@/lib/api";

/**
 * FINAL-R03 K-EK-16 — dosya ekranındaki bağlantı kartı kesin reddi olduğu gibi gösterir: "Link üretildi" ve ölü adres
 * görünmez; sunucunun neden + ne yapılacağını söyleyen iletisi okunur. Z-10: sunucu bağlantıyı oluşturup iptal ettiği için
 * liste retten sonra bir kez yeniden okunur; iptal satırı görünür. Kendiliğinden yeni bağlantı ya da gönderim yapılmaz.
 */
vi.mock("@/lib/api", () => ({ api: { listIntakeLinks: vi.fn(), createIntakeLink: vi.fn(), revokeIntakeLink: vi.fn() } }));

const listIntakeLinks = api.listIntakeLinks as unknown as ReturnType<typeof vi.fn>;
const createIntakeLink = api.createIntakeLink as unknown as ReturnType<typeof vi.fn>;

describe("K-EK-16 — kesin reddedilen form bağlantısı e-postası dosya ekranında", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it("ret iletisi okunur; üretilmiş bağlantı kutusu açılmaz ve form açık kalır", async () => {
    const message =
      "Form bağlantısının e-postası gönderilemedi: e-posta sunucusu tarafından reddedildi; bağlantı iptal edildi. Müvekkilin e-posta adresini ve büronun e-posta ayarlarını kontrol edip yeni bağlantı oluşturun.";
    listIntakeLinks.mockResolvedValue([]);
    createIntakeLink.mockRejectedValue(
      buildApiHttpError({ message, reasonCode: "CLIENT_INTAKE_LINK_EMAIL_REJECTED", intakeLinkRevoked: true }, 503),
    );

    render(<IntakeLinksCard caseId="c1" client={{ id: "cl1", name: "Sentetik Müvekkil", isActive: true }} />);
    await waitFor(() => expect(listIntakeLinks).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /Yeni bilgi formu/i }));
    fireEvent.click(screen.getByLabelText("Adres"));
    fireEvent.click(screen.getByRole("button", { name: /Oluştur/i }));

    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByText(/Link üretildi/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Kopyala/ })).toBeNull();
    expect(screen.getByLabelText("Adres")).toBeTruthy();
    expect(createIntakeLink).toHaveBeenCalledTimes(1);
  });

  const submit = async (error: Error) => {
    createIntakeLink.mockRejectedValue(error);
    render(<IntakeLinksCard caseId="c1" client={{ id: "cl1", name: "Sentetik Müvekkil", isActive: true }} />);
    await waitFor(() => expect(listIntakeLinks).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /Yeni bilgi formu/i }));
    fireEvent.click(screen.getByLabelText("Adres"));
    fireEvent.click(screen.getByRole("button", { name: /Oluştur/i }));
    await screen.findByText(error.message);
  };
  const rejected = () =>
    buildApiHttpError({ message: "Bağlantı iptal edildi.", reasonCode: "CLIENT_INTAKE_LINK_EMAIL_REJECTED", intakeLinkRevoked: true }, 503);

  it("Z-10: ret sonrası liste yenilenir ve iptal edilen bağlantı satırı görünür; ileti ve form kalır, yeniden gönderilmez", async () => {
    listIntakeLinks.mockResolvedValueOnce([]).mockResolvedValue([{
      id: "l1", tenantId: "t", caseId: "c1", clientId: "cl1", status: "REVOKED", scope: ["ADDRESS"],
      expiresAt: null, maxUses: 1, useCount: 0, createdById: "u", createdAt: "2026-06-17T10:00:00Z",
    }]);
    await submit(rejected());

    expect(await screen.findByText("İptal edildi")).toBeTruthy();
    expect(listIntakeLinks).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Bağlantı iptal edildi.")).toBeTruthy();
    expect(screen.getByLabelText("Adres")).toBeTruthy();
    expect(createIntakeLink).toHaveBeenCalledTimes(1);
  });

  it("Z-10: ret sonrası liste okunamazsa ret iletisi kaybolmaz, liste hatası ayrıca yazılır", async () => {
    listIntakeLinks.mockResolvedValueOnce([]).mockRejectedValue(new Error("ağ"));
    await submit(rejected());
    expect(await screen.findByText("Linkler yüklenemedi.")).toBeTruthy();
    expect(screen.getByText("Bağlantı iptal edildi.")).toBeTruthy();
  });

  it("KONTROL: başka bir hatada bağlantı oluşmamıştır; liste yeniden okunmaz", async () => {
    listIntakeLinks.mockResolvedValue([]);
    await submit(buildApiHttpError({ message: "Geçersiz istek" }, 400));
    expect(listIntakeLinks).toHaveBeenCalledTimes(1);
  });
});
