import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const { get, post, getCaseDebtors } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), getCaseDebtors: vi.fn() }));
vi.mock("@/lib/api", async (original) => ({ ...(await original<typeof import("@/lib/api")>()), api: { get, post, getCaseDebtors } }));

import { TebligatPanel } from "../TebligatPanel";

/** owner kararı 27.12.2026, soru 26/A: muhatabı görevli avukat gerekçesiyle belirler; ekran tarih sormaz, elektronik gönderim yapmaz. */
const HEIRS = [
  { id: "m1", name: "Sentetik Mirasçı 1", addressText: "Sentetik Sk. 1 Çankaya Ankara", city: "Ankara" },
  { id: "m2", name: "Sentetik Mirasçı 2", addressText: "Sentetik Sk. 2 Konak İzmir", city: "İzmir" },
];
const ESTATE = { kind: "ESTATE", canDecide: true, caseDebtorId: "cd1", heirs: HEIRS };
const PUBLIC = { kind: "PUBLIC_INSTITUTION", canDecide: true, caseDebtorId: "cd1", heirs: [] };
const row = (over: object = {}) => ({
  id: "t1", caseId: "c1", caseDebtorId: "cd1", tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: "Sentetik Sk. 1", recipientName: "Sentetik Kurum",
  channel: "PTT", status: "MUHTARLIGA_BIRAKILDI", preparedAt: "2026-07-01", pttResult: "MUHTARLIGA_BIRAKILDI", tk21_2ReviewRequired: true, recipientReviewOpen: true, ...over,
});

const open = async (options: object, rows: object[] = []) => {
  get.mockImplementation(async (url: string) => {
    if (url.startsWith("/tebligat/recipient-options/")) return { data: options };
    if (url.startsWith("/tebligat/summary")) return { data: { total: 0, hazirlanan: 0, gonderilen: 0, teslimEdilen: 0, iadeGelen: 0, tebligEdilmisSayilan: 0, bekleyenIslem: 0 } };
    if (url.startsWith("/tebligat/check-priority")) return { data: { mustUseBilinen: true, canUseMernis: false, message: "Önce bilinen adres", previousAttempts: [] } };
    return { data: rows };
  });
  render(<TebligatPanel caseId="c1" caseDebtorId="cd1" />);
  await screen.findByText("Toplam");
};
const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("soru 26/A — muhatap kararı ekranı", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCaseDebtors.mockResolvedValue({ items: [] });
    post.mockResolvedValue({ data: {} });
    vi.stubGlobal("alert", vi.fn());
  });

  it("terekede mirasçı seçilince ad ve adres gelir, gerekçeyle birlikte gönderilir", async () => {
    await open(ESTATE);
    fireEvent.click(screen.getByRole("button", { name: /Yeni Tebligat/ }));
    fireEvent.change(await screen.findByLabelText(/^Mirasçı \*/), { target: { value: "m2" } });
    type(/Muhatap kararının gerekçesi/, "Mirasçılık belgesi incelendi");
    fireEvent.click(screen.getByRole("button", { name: /^Oluştur$/ }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith("/tebligat", expect.objectContaining({
      caseDebtorId: "cd1", recipientHeirId: "m2", recipientReason: "Mirasçılık belgesi incelendi", recipientName: "Sentetik Mirasçı 2", addressText: "Sentetik Sk. 2 Konak İzmir", channel: "PTT",
    }));
  });

  it("kamu kurumunda elektronik kanal önseçilidir; PTT seçilince neden istenir", async () => {
    await open(PUBLIC);
    fireEvent.click(screen.getByRole("button", { name: /Yeni Tebligat/ }));
    await screen.findByText("Kamu kurumu: muhatap kararı");
    const channel = (await screen.findByDisplayValue(/Elektronik tebligat \(UETS\)/)) as HTMLSelectElement;
    expect(screen.queryByLabelText(/Elektronik tebligat neden yapılamıyor/)).toBeNull();
    expect(screen.getByText(/Program elektronik tebligat göndermez/)).toBeTruthy();
    fireEvent.change(channel, { target: { value: "PTT" } });
    expect(screen.getByLabelText(/Elektronik tebligat neden yapılamıyor/)).toBeTruthy();
    fireEvent.change(channel, { target: { value: "UETS" } });
    fireEvent.change(screen.getByPlaceholderText("Muhatap kurum / birim"), { target: { value: "Sentetik Kurum" } });
    fireEvent.change(screen.getByPlaceholderText("Kurumun elektronik tebligat adresi"), { target: { value: "sentetik-adres" } });
    type(/Muhatap kararının gerekçesi/, "Yetkili birim budur");
    fireEvent.click(screen.getByRole("button", { name: /^Oluştur$/ }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/tebligat", expect.objectContaining({ channel: "UETS", addressType: "KEP", recipientReason: "Yetkili birim budur" })));
  });

  it("görevli olmayan kullanıcı nedenini görür, kaydı gönderemez; gerçek kişide karar alanı ve elektronik kanal yoktur", async () => {
    await open({ ...ESTATE, canDecide: false, heirs: [] });
    fireEvent.click(screen.getByRole("button", { name: /Yeni Tebligat/ }));
    expect(await screen.findByText(/yalnız dosyada görevli avukat belirler/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /^Oluştur$/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("gerçek kişi borçluda form eskisi gibidir", async () => {
    await open({ kind: null, canDecide: false, caseDebtorId: null, heirs: [] });
    fireEvent.click(screen.getByRole("button", { name: /Yeni Tebligat/ }));
    await waitFor(() => expect(get).toHaveBeenCalledWith("/tebligat/recipient-options/c1?caseDebtorId=cd1"));
    expect(screen.queryByLabelText(/Muhatap kararının gerekçesi/)).toBeNull();
    expect(screen.queryByText(/Elektronik tebligat \(UETS\)/)).toBeNull();
    expect((screen.getByRole("button", { name: /^Oluştur$/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("bekleyen inceleme muhatap ve gerekçeyle kapatılır; tarih sorulmaz, hata ekranda kalır", async () => {
    await open(ESTATE, [row()]);
    fireEvent.click(await screen.findByRole("button", { name: "İncelemeyi kapat" }));
    const dialog = await screen.findByRole("dialog", { name: "İncelemeyi kapat" });
    fireEvent.change(await screen.findByLabelText(/^Mirasçı \*/), { target: { value: "m1" } });
    type(/Muhatap kararının gerekçesi/, "Mirasçılık belgesi incelendi");
    expect(dialog.querySelector('input[type="date"]')).toBeNull();
    post.mockRejectedValueOnce(Object.assign(new Error("Bu kararı yalnız dosyada görevli avukat kaydedebilir."), { status: 403 }));
    fireEvent.click(screen.getByRole("button", { name: "Kararı kaydet ve kapat" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Kararı kaydet ve kapat" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(post).toHaveBeenLastCalledWith("/tebligat/t1/recipient-review", { reason: "Mirasçılık belgesi incelendi", recipientHeirId: "m1" });
  });

  it("kayıtlı karar satırda görünür; elektronik evrakta posta sonucu düğmesi yoktur", async () => {
    const decision = { kind: "PUBLIC_INSTITUTION", heirId: null, recipientName: "Sentetik Kurum", reason: "Yetkili birim", electronicNotPossibleReason: null };
    await open(PUBLIC, [row({ status: "GONDERILDI", pttResult: undefined, tk21_2ReviewRequired: false, recipientReviewOpen: false, channel: "UETS", metadata: { recipientDecision: decision } })]);
    expect(await screen.findByText(/Yetkili birim/)).toBeTruthy();
    expect(screen.getByText(/posta sonucu girilmez/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /PTT Sonucu Gir/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "İncelemeyi kapat" })).toBeNull();
    expect(screen.getByText(/TK 7\/a'ya göre hesaplanır/)).toBeTruthy();
  });

  it("KEP iletisinde tebliğ gününün hesaplanacağı yazmaz: günü görevli avukat belirler (soru 57)", async () => {
    const decision = { kind: "PUBLIC_INSTITUTION", heirId: null, recipientName: "Sentetik Kurum", reason: "Yetkili birim", electronicNotPossibleReason: null };
    await open(PUBLIC, [row({ status: "GONDERILDI", pttResult: undefined, tk21_2ReviewRequired: false, recipientReviewOpen: false, channel: "KEP", metadata: { recipientDecision: decision } })]);
    expect(await screen.findByText(/posta sonucu girilmez/)).toBeTruthy();
    expect(screen.getByText(/KEP iletisinde tebliğ gününü program hesaplamaz; tebliğ gününü ve son günü siz belirleyin/)).toBeTruthy();
    expect(screen.queryByText(/7\/a/)).toBeNull();
  });
});
