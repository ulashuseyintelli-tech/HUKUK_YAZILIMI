import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api } from "@/lib/api";
import { PersonAccessInviteCard } from "../person-access-invite-card";

/**
 * FINAL-R03 Y-24 / Y-31 — kişi kartındaki giriş daveti.
 * Y-24: iptal edilmiş davette "Yeni Davet Gönder" yeni davet açar (sunucu iptal edilmiş daveti yeniden göndermez).
 * Y-31: e-postanın teslim sonucu gösterilir; gönderilemeyen ya da belirsiz teslim başarı gibi görünmez, kendiliğinden yinelenmez.
 */
vi.mock("@/lib/api", () => ({
  api: { listInvites: vi.fn(), createInvite: vi.fn(), resendInvite: vi.fn(), revokeInvite: vi.fn() },
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "u1", role: "ADMIN" }, loading: false }) }));

const mocked = api as unknown as Record<"listInvites" | "createInvite" | "resendInvite" | "revokeInvite", ReturnType<typeof vi.fn>>;
const row = (extra: object = {}) => ({
  inviteId: "i1", userId: "u-davet", email: "ki***@example.test", createdAt: "2026-01-05T08:00:00.000Z", expiresAt: "2099-01-08T08:00:00.000Z",
  consumed: false, revoked: false, accountHasPassword: false, ...extra,
});
const show = async (personType: "lawyer" | "staff" = "lawyer", linked = false) => {
  render(<PersonAccessInviteCard personType={personType} personId="k1" firstName="Sentetik" lastName="Kişi" email="kisi@example.test" linked={linked} formDirty={false} />);
  await waitFor(() => expect(screen.queryByText(/yükleniyor/)).toBeNull());
};
const click = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
  await waitFor(() => expect(screen.queryByText(/yükleniyor/)).toBeNull());
};

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  mocked.listInvites.mockResolvedValue([]);
});

describe("Y-24 iptal edilmiş davet", () => {
  it.each([["lawyer", { lawyerId: "k1" }], ["staff", { staffMemberId: "k1" }]] as const)(
    "%s kartında “Yeni Davet Gönder” yeniden gönderme ucunu değil, kartla yeni davet açmayı çağırır", async (type, card) => {
      mocked.listInvites.mockResolvedValueOnce([row({ revoked: true })]).mockResolvedValue([row({ inviteId: "i2" }), row({ revoked: true, createdAt: "2026-01-04T08:00:00.000Z" })]);
      mocked.createInvite.mockResolvedValue({ inviteId: "i2", delivery: "ACCEPTED" });
      await show(type);
      expect(screen.getByText("İptal edildi")).toBeTruthy();
      await click("Yeni Davet Gönder");
      expect(mocked.resendInvite).not.toHaveBeenCalled();
      expect(mocked.createInvite).toHaveBeenCalledTimes(1);
      expect(mocked.createInvite).toHaveBeenCalledWith(expect.objectContaining({ email: "kisi@example.test", role: "USER", ...card }));
      expect(screen.getByText("Cevap bekleniyor")).toBeTruthy();
      expect(screen.getByRole("status")).toHaveTextContent("Davet e-postası gönderildi");
    });

  it("iptalden sonra başka hesaba bağlanan kartta yeni davet önerilmez", async () => {
    mocked.listInvites.mockResolvedValue([row({ revoked: true })]);
    await show("lawyer", true);
    expect(screen.queryByRole("button", { name: "Yeni Davet Gönder" })).toBeNull();
    expect(screen.getByText(/davet gerekmez/)).toBeTruthy();
  });

  it("bu pencerede iptal edilen davette, bağ bilgisi tazelenmese de yeni davet açılabilir", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mocked.listInvites.mockResolvedValueOnce([row()]).mockResolvedValue([row({ revoked: true })]);
    mocked.revokeInvite.mockResolvedValue({});
    await show("lawyer", true);
    await click("İptal Et");
    expect(screen.getByRole("button", { name: "Yeni Davet Gönder" })).toBeEnabled();
  });

  it("bekleyen davette “Tekrar Gönder” yeniden gönderme ucunda kalır", async () => {
    mocked.listInvites.mockResolvedValue([row()]);
    mocked.resendInvite.mockResolvedValue({ inviteId: "i1", delivery: "ACCEPTED" });
    await show();
    await click("Tekrar Gönder");
    expect(mocked.resendInvite).toHaveBeenCalledWith("i1");
    expect(mocked.createInvite).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("eski bağlantı geçersiz");
  });
});

describe("Y-31 teslim sonucu", () => {
  const BAD = [
    ["REJECTED", "e-posta gönderilemedi"],
    ["INDETERMINATE", "ulaşıp ulaşmadığı doğrulanamadı"],
    [undefined, "Teslim sonucu okunamadı"],
  ] as const;

  it.each(BAD)("yeni davette %s başarı gibi gösterilmez, istek yinelenmez", async (delivery, text) => {
    mocked.listInvites.mockResolvedValueOnce([]).mockResolvedValue([row()]);
    mocked.createInvite.mockResolvedValue({ inviteId: "i1", delivery });
    await show();
    await click("Giriş Daveti Gönder");
    expect(screen.getByRole("alert")).toHaveTextContent(text);
    expect(screen.getByRole("alert")).toHaveTextContent("Tekrar Gönder");
    expect(screen.queryByRole("status")).toBeNull();
    expect(mocked.createInvite).toHaveBeenCalledTimes(1);
    expect(mocked.resendInvite).not.toHaveBeenCalled();
    expect(screen.queryByText(/^Gönderildi:/)).toBeNull();
  });

  it.each(BAD)("yeniden göndermede %s başarı gibi gösterilmez, istek yinelenmez", async (delivery, text) => {
    mocked.listInvites.mockResolvedValue([row()]);
    mocked.resendInvite.mockResolvedValue({ inviteId: "i1", delivery });
    await show();
    await click("Tekrar Gönder");
    expect(screen.getByRole("alert")).toHaveTextContent(text);
    expect(screen.queryByRole("status")).toBeNull();
    expect(mocked.resendInvite).toHaveBeenCalledTimes(1);
  });
});
