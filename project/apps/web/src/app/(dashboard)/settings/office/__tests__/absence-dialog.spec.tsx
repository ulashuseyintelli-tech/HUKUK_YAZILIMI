import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AbsenceDialog } from "../absence-dialog";
import { api } from "@/lib/api";
import { readAbsences, readOnLeave } from "@/lib/office-lifecycle-api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));

const person = { cardType: "STAFF", cardId: "s1", label: "Deniz Test" } as const;
const recipient = { cardType: "LAWYER", cardId: "l1", userId: "u1", label: "Ada Test" };
const period = {
  id: "a1", startsAt: "2026-12-20", endsAt: null, active: true, cancelled: false,
  version: "2026-12-20T11:25:00.000Z", substituteUserId: "u1", substituteLabel: "Ada Test", historyRestricted: false, transfers: [],
};
const previous = { at: "2026-12-20T21:30:00.000Z", transferred: 2, unassigned: 1, addedToCase: 0 };
const details = {
  asOf: "2026-12-20", canManage: true, periods: [period],
  candidates: [recipient, { ...recipient, cardId: "l2", userId: "u2" }, { ...person, userId: "owner" }],
};
const base = "/office-lifecycle/people/STAFF/s1/absences";
const get = vi.mocked(api.get);
const post = vi.mocked(api.post);
const put = vi.mocked(api.put);
beforeEach(() => vi.resetAllMocks());
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("İzin verisinin kapsamı", () => {
  it("genel listeye kişi başına yalnız kart türü ve kart kimliği verir", async () => {
    get.mockResolvedValue({ data: { asOf: "2026-12-20", people: [{ ...person, ...period }] } });
    expect(await readOnLeave()).toEqual({ asOf: "2026-12-20", departureHistory: [], people: [{ cardType: "STAFF", cardId: "s1" }] });
    expect(get).toHaveBeenCalledExactlyOnceWith("/office-lifecycle/people/on-leave");
  });

  it.each([{ asOf: "2026-02-29", people: [] }, { asOf: "2026-12-20" },
    { asOf: "2026-12-20", people: [{ cardType: "USER", cardId: "s1" }] },
  ])("eksik veya hatalı listeyi boş kabul etmez %#", async data => {
    get.mockResolvedValue({ data });
    await expect(readOnLeave()).rejects.toThrow();
  });

  it("kişisel istek için hatalı yönetim yanıtındaki adayları ve devir geçmişini ayıklar", async () => {
    get.mockResolvedValue({ data: { ...details, canReadHistory: true, periods: [{ ...period, transfers: [previous], reason: "PRIVATE" }] } });
    const view = await readAbsences(null);
    expect(view).toEqual({ asOf: details.asOf, canManage: false, candidates: [], periods: [period] });
    expect(get).toHaveBeenCalledExactlyOnceWith("/office-lifecycle/people/me/absences");
  });
});

const onClose = vi.fn();
const onChanged = vi.fn();
const props = { person, onClose, onChanged };
const button = (name: string) => screen.findByRole("button", { name });
const click = async (name: string) => {
  const control = await button(name);
  await act(async () => { fireEvent.click(control); });
};
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const show = (data: unknown = details) => {
  get.mockResolvedValue({ data });
  return render(<AbsenceDialog {...props} />);
};
const task = { id: "job", kind: "TASK", resolution: "TRANSFER", stage: "OPEN" };
const work = {
  periodVersion: period.version, items: [task], fingerprint: "a".repeat(64), canAddToCase: true, restricted: [],
  counts: { total: 1, transfer: 1, info: 0, separate: 0, noEligibleReviewer: 0 },
};
function startTransfer(inventory: unknown = work) {
  get.mockResolvedValueOnce({ data: details }).mockResolvedValueOnce({ data: details })
    .mockResolvedValueOnce({ data: inventory }).mockResolvedValue({ data: details });
  render(<AbsenceDialog {...props} />);
  return click("İşleri devret");
}
const transfer = async () => { await click("Seçimi incele"); await click("Devri onayla"); };

describe("İzin yönetimi", () => {
  it.each([403, 404, 503])("okuma hatasında boş bilgi veya yazım sunmaz (%s)", async status => {
    get.mockRejectedValue({ status, body: { message: "PRIVATE" } });
    render(<AbsenceDialog {...props} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(status === 403 ? /yetki/i : status === 404 ? /bulunamadı/ : /yüklenemedi/);
    expect(document.body).not.toHaveTextContent(/PRIVATE|İzin kaydı yok/);
    expect(screen.queryByRole("button", { name: "İzin ekle" })).toBeNull();
    get.mockResolvedValue({ data: { ...details, periods: [] } });
    await click("Yenile");
    expect(document.body).toHaveTextContent("İzin kaydı yok");
  });

  it("kişinin kendisi yalnız takvim ve vekil bilgisini görür", async () => {
    get.mockResolvedValue({ data: { ...details, canReadHistory: true, periods: [{ ...period, transfers: [previous], reason: "PRIVATE" }] } });
    render(<AbsenceDialog {...props} person={null} />);
    const modal = await screen.findByRole("dialog", { name: "İzinlerim" });
    await screen.findByText("İzinli");
    expect(modal).toHaveTextContent(/Ada Test/);
    expect(modal).toHaveTextContent(/20.12.2026/);
    expect(modal).not.toHaveTextContent(/Düzenle|İzni iptal et|İşleri devret|İzin ekle|Önceki devirler|PRIVATE/);
    expect(post).not.toHaveBeenCalled();
  });

  it("yönetim yetkisi olmayan kart okumasında tarih gösterebilir ama yazamaz", async () => {
    show({ ...details, canManage: false });
    await screen.findByText("İzinli");
    expect(document.body).not.toHaveTextContent(/İzin ekle|Düzenle|İzni iptal et|İşleri devret/);
  });

  it("salt okuma izninde geçmişi gösterir, düzenleme ve aday seçimi açmaz", async () => {
    show({ ...details, canManage: false, canReadHistory: true,
      periods: [{ ...period, active: false, transfers: [previous], historyRestricted: true }] });
    await screen.findByText("Önceki devirler");
    expect(document.body).toHaveTextContent(/1 iş devredildi, 1 görev atamasız bırakıldı/);
    expect(document.body).toHaveTextContent(/Devir geçmişi kısıtlı/);
    expect(document.body).not.toHaveTextContent(/İzin ekle|Düzenle|İzni iptal et|İşleri devret/);
    expect(post).not.toHaveBeenCalled();
  });

  it("başlangıç dahil ve dönüş hariçtir, çift tık tek tarih kaydı oluşturur", async () => {
    show({ ...details, periods: [] });
    await click("İzin ekle");
    expect(screen.getByLabelText("Vekil (öneri)")).toHaveValue("");
    expect(screen.getByRole("option", { name: /Ada Test.*l2/ })).toHaveValue("u2");
    expect(screen.queryByRole("option", { name: /Deniz Test/ })).toBeNull();
    change("Başlangıç", "2027-01-05");
    change("İşe dönüş", "2027-01-05");
    expect(await button("Kaydet")).toBeDisabled();
    change("İşe dönüş", "2027-01-06");
    change("Vekil (öneri)", "u2");
    get.mockResolvedValue({ data: details });
    post.mockResolvedValue({ data: { id: "a1" } });
    const save = await button("Kaydet");
    await act(async () => { fireEvent.click(save); fireEvent.click(save); });
    expect(post).toHaveBeenCalledExactlyOnceWith(base, {
      startsAt: "2027-01-05", endsAt: "2027-01-06", substituteUserId: "u2",
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenLastCalledWith(base);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("açık uçlu dönem kaydeder, yenileme başarısız olsa da yazımı tekrarlamaz", async () => {
    show();
    await click("İzin ekle");
    change("Başlangıç", "2027-01-05");
    post.mockResolvedValue({ data: { id: "new" } });
    get.mockRejectedValue({ status: 503 });
    await click("Kaydet");
    expect(post).toHaveBeenCalledExactlyOnceWith(base, {
      startsAt: "2027-01-05", endsAt: null, substituteUserId: null,
    });
    expect(document.body).toHaveTextContent(/kaydedildi/);
    expect(await screen.findByRole("alert")).toHaveTextContent(/yüklenemedi/);
    await click("Yenile");
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("düzenlemede güncel sürümü yollar ve vekil seçimini kaldırabilir", async () => {
    show();
    await click("Düzenle");
    expect(screen.getByLabelText("Vekil (öneri)")).toHaveValue("u1");
    change("Vekil (öneri)", "");
    change("İşe dönüş", "2026-12-22");
    put.mockResolvedValue({ data: { id: period.id } });
    await click("Kaydet");
    expect(put).toHaveBeenCalledExactlyOnceWith(base + "/a1", {
      startsAt: period.startsAt, endsAt: "2026-12-22", substituteUserId: null, version: period.version,
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("iptal açık onay ve okunan sürümü ister, kapanmış dönemde devir yapılmaz", async () => {
    show();
    await click("İzni iptal et");
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValue({ data: { id: "a1" } });
    get.mockResolvedValue({ data: { ...details, periods: [{ ...period, active: false, cancelled: true }] } });
    await click("İptali onayla");
    expect(post).toHaveBeenCalledExactlyOnceWith(base + "/a1/cancel", { version: period.version });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(document.body).toHaveTextContent("İptal edildi");
    expect(document.body).not.toHaveTextContent(/İşleri devret|İzni iptal et|Düzenle/);
  });

  it.each(["ABSENCE_STALE", "ABSENCE_OVERLAP"])("409 %s üzerine dönemleri yeniler ve eski formu kaldırır", async code => {
    show();
    await click("Düzenle");
    put.mockRejectedValue({ status: 409, body: { code, message: "PRIVATE" } });
    await click("Kaydet");
    expect(await screen.findByRole("alert")).toHaveTextContent(code === "ABSENCE_STALE" ? /değişti/ : /çakış/);
    expect(document.body).not.toHaveTextContent(/PRIVATE|Kaydet/);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("belirsiz tarih yazımı yeniden gönderilemez, kullanıcı durumunu okur", async () => {
    show();
    await click("Düzenle");
    put.mockRejectedValue({ status: 503 });
    await click("Kaydet");
    expect(await screen.findByRole("alert")).toHaveTextContent(/doğrulanamadı/);
    expect(screen.queryByRole("button", { name: "Kaydet" })).toBeNull();
    await click("Yenile");
    expect(put).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("kayıp yanıtın ardından dönemler doğrulanınca kişi etiketlerini de yeniler", async () => {
    show();
    await click("İzni iptal et");
    post.mockRejectedValue({ status: 503 });
    await click("İptali onayla");
    get.mockResolvedValue({ data: { ...details, periods: [{ ...period, active: false, cancelled: true }] } });
    await click("Yenile");
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("önceki kişinin gecikmiş yanıtı yeni karta taşınmaz", async () => {
    let finish!: (x: { data: unknown }) => void;
    get.mockReturnValueOnce(new Promise(r => { finish = r; })).mockResolvedValue({ data: { ...details, periods: [] } });
    const view = render(<AbsenceDialog {...props} />);
    view.rerender(<AbsenceDialog {...props} person={{ ...person, cardId: "other", label: "Ece Test" }} />);
    await screen.findByText(/İzin kaydı yok/);
    await act(async () => { finish({ data: details }); });
    expect(document.body).toHaveTextContent("Ece Test");
    expect(document.body).not.toHaveTextContent(/Deniz Test|İşleri devret|Ada Test/);
  });
});

describe("İzin sırasında iş devri", () => {
  it("vekil önerilir, seçim boştur ve kapatma olmadan yalnız izin devri yapılır", async () => {
    await startTransfer();
    expect(get).toHaveBeenLastCalledWith(base + "/a1/open-work");
    const select = await screen.findByRole("combobox", { name: "Devralan" });
    expect(select).toHaveValue("");
    expect(within(select).getByRole("option", { name: /Ada Test.*l2/ })).toHaveValue("LAWYER:l2");
    expect(post).not.toHaveBeenCalled();
    change("Devralan", "LAWYER:l2");
    post.mockResolvedValue({ data: { transferred: 1, unassigned: 0, addedToCase: 0, warnings: [] } });
    get.mockResolvedValue({ data: { ...details, periods: [{ ...period, transfers: [previous] }] } });
    await transfer();
    expect(post).toHaveBeenCalledExactlyOnceWith(base + "/a1/transfer", {
      target: { cardType: "LAWYER", cardId: "l2" }, fingerprint: work.fingerprint, requestId: expect.any(String),
    });
    expect(get).toHaveBeenLastCalledWith(base);
    expect(document.body).toHaveTextContent("Önceki devirler");
    expect(document.body).toHaveTextContent("21.12.2026");
    expect(document.body).not.toHaveTextContent(/Erişimi kapat|Pasifleştir/);
  });

  it("yanıt kaybında aynı seçimle aynı devir anahtarını kullanır", async () => {
    await startTransfer();
    change("Devralan", "LAWYER:l1");
    post.mockRejectedValue({ status: 503 });
    await transfer();
    await transfer();
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);
    change("Devralan", "LAWYER:l2");
    await transfer();
    expect(post.mock.calls[2][1].requestId).not.toEqual(post.mock.calls[0][1].requestId);
  });

  it("iki okuma arasında değişen dönemle devir sunmaz", async () => {
    await startTransfer({ ...work, periodVersion: "2026-12-20T12:55:00.000Z" });
    expect(await screen.findByRole("alert")).toHaveTextContent(/dönemi değişti/);
    expect(screen.queryByLabelText("Devralan")).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it("gün hesabını okuma tarihine bağlar ve kısıtlı geçmişi belirtir", async () => {
    show({ ...details, periods: [{ ...period, active: false, startsAt: "2026-12-21", historyRestricted: true }] });
    expect(await screen.findByText("Planlandı")).toBeInTheDocument();
    expect(document.body).toHaveTextContent(/Devir geçmişi kısıtlı/);
  });

  it.each([
    ["SUBSTITUTE_ON_LEAVE", /İzinli devralan/],
    ["TASK_REVIEW_NO_ELIGIBLE_REVIEWER", /kontrolcü/],
    ["NO_ELIGIBLE_REVIEWER", /kontrolcü/],
    ["REPLACEMENT_NOT_ASSIGNED_TO_CASES", /üyeliği/],
  ] as const)("409 nedenini ayırır %s", async (code, expected) => {
    await startTransfer();
    change("Devralan", "LAWYER:l1");
    post.mockRejectedValue({ status: 409, body: { code } });
    get.mockResolvedValueOnce({ data: details }).mockResolvedValueOnce({ data: work });
    await transfer();
    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
  });

  it("409 sonrası yeni envanter yüklenir, seçim ve teyit sıfırlanır", async () => {
    await startTransfer();
    change("Devralan", "LAWYER:l1");
    post.mockRejectedValue({ status: 409 });
    get.mockResolvedValueOnce({ data: details }).mockResolvedValueOnce({ data: { ...work, fingerprint: "b".repeat(64) } });
    await transfer();
    expect(get).toHaveBeenLastCalledWith(base + "/a1/open-work");
    expect(await screen.findByRole("alert")).not.toHaveTextContent(/İzinli devralan/);
    expect(await screen.findByRole("combobox", { name: "Devralan" })).toHaveValue("");
    expect(await button("Seçimi incele")).toBeDisabled();
  });

  it("devir yetkisi kaybolduğunda kişisel bilgiler, geçmiş ve seçimler temizlenir", async () => {
    await startTransfer();
    change("Devralan", "LAWYER:l1");
    post.mockRejectedValue({ status: 403, body: { message: "PRIVATE" } });
    await transfer();
    expect(await screen.findByRole("alert")).toHaveTextContent(/yetki/);
    expect(document.body).not.toHaveTextContent(/Ada Test|PRIVATE|İşleri devret|20.12.2026/);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("işlem öncesi dönem kapanmışsa artık envanter ve devralan sunmaz", async () => {
    show();
    await button("İşleri devret");
    get.mockResolvedValue({ data: { ...details, periods: [{ ...period, active: false, cancelled: true }] } });
    await click("İşleri devret");
    expect(get).toHaveBeenLastCalledWith(base);
    expect(document.body).toHaveTextContent("İptal edildi");
    expect(screen.queryByRole("combobox", { name: "Devralan" })).toBeNull();
  });

  it("eksik envanteri boş saymaz", async () => {
    await startTransfer({ ...work, items: [] });
    expect(await screen.findByRole("alert")).toHaveTextContent(/yüklenemedi/);
    expect(document.body).not.toHaveTextContent(/Devredilecek iş yok/);
  });

  it("kısıtlı envanterde yalnızca görülebilen kayıtlar hakkında bilgi verir", async () => {
    await startTransfer({ ...work, restricted: ["INVITE"], items: [], counts: { ...work.counts, transfer: 0, total: 0 } });
    expect(document.body).toHaveTextContent(/kısıtlı/);
    expect(document.body).not.toHaveTextContent(/Devredilecek iş yok|INVITE/);
  });
});
