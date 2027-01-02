import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThirdPartyPanel } from "@/components/debtor/ThirdPartyPanel";
import { api } from "@/lib/api";

/** Belge indirme yolu (downloadCaseLetter) gerçek kalır; gövde tarayıcının gönderdiği istekte ölçülür. */
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: Object.assign(actual.api, { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }) };
});

/** 89 ihbarnamesi ucu üçüncü kişiyi `name` / `type` / `firstIhbarnameDate` alanlarından okur. Değerler sentetiktir. */
describe("ThirdPartyPanel 89 ihbarname isteği", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sunucunun okuduğu alan adlarını gönderir", async () => {
    const tp = { id: "tp-1", type: "BANKA", name: "Sentetik Banka", address: "Sentetik Sokak", ihbarname89_1_date: "2026-02-01T00:00:00.000Z", ihbarnameStatus: { currentStage: "89_2" } };
    vi.mocked(api.get).mockImplementation((endpoint: string) =>
      Promise.resolve({ data: endpoint.includes("/third-parties/with-status") ? [tp] : [] }) as never,
    );
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, json: async () => ({ message: "dur" }) });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(window, "alert").mockImplementation(() => {});

    render(<ThirdPartyPanel caseDebtorId="cd-1" debtorName="Test Borçlu" caseId="c1" />);
    fireEvent.click(await screen.findByText(/89\/2 Belgesi/));
    expect(screen.queryByLabelText(/Borçlu vekilinin adresi/)).toBeNull(); // kayıtlı vekil yok
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ name: "Sentetik Banka", address: "Sentetik Sokak", type: "BANKA", thirdPartyId: "tp-1", firstIhbarnameDate: "01.02.2026" });
  });

  it.each(["89_1", "89_2", "89_3"])("%s: kayıtlı borçlu vekilinin adresi ve üçüncü kişinin ili isteğe girer", async (stage) => {
    const gun = "2026-02-01T00:00:00.000Z";
    const tp = { id: "tp-1", type: "BANKA", name: "Sentetik Banka", address: "Sentetik Sokak", city: "Sentetikil", ihbarname89_1_date: gun, ihbarname89_2_date: gun, ihbarnameStatus: { currentStage: stage } };
    vi.mocked(api.get).mockImplementation((endpoint: string) =>
      Promise.resolve({ data: endpoint.includes("/third-parties/with-status") ? [tp] : [] }) as never,
    );
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, json: async () => ({ message: "dur" }) });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<ThirdPartyPanel caseDebtorId="cd-1" debtorName="Test Borçlu" caseId="c1" debtorLawyerName="Sentetik Vekil" />);
    fireEvent.change(await screen.findByLabelText(/Borçlu vekilinin adresi/), { target: { value: " Vekil Sokak 77 " } });
    fireEvent.click(screen.getByRole("button", { name: /Belgesi/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ address: "Sentetik Sokak", city: "Sentetikil", debtorLawyerAddress: "Vekil Sokak 77" });
  });

  it("belgedeki yasal metin onay bekliyorsa nedeni belge düğmesinin yanında yazar (S44)", async () => {
    const message = "Bu belge alınamıyor: yasal ihtar metni (sürüm sentetik) onay bekliyor.";
    const tp = { id: "tp-1", type: "BANKA", name: "Sentetik Banka", ihbarname89_1_date: "2026-02-01T00:00:00.000Z", ihbarnameStatus: { currentStage: "89_1" }, noticeText: { approval: "ONAY_BEKLIYOR", message } };
    vi.mocked(api.get).mockImplementation((endpoint: string) =>
      Promise.resolve({ data: endpoint.includes("/third-parties/with-status") ? [tp] : [] }) as never,
    );
    render(<ThirdPartyPanel caseDebtorId="cd-1" debtorName="Test Borçlu" caseId="c1" />);
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /89\/1 Belgesi/ })).toBeDisabled();
  });

  it("metin onaylıysa düğme açıktır, uyarı yazmaz (S44)", async () => {
    const tp = { id: "tp-1", type: "BANKA", name: "Sentetik Banka", ihbarname89_1_date: "2026-02-01T00:00:00.000Z", ihbarnameStatus: { currentStage: "89_1" }, noticeText: { approval: "ONAYLI", message: "Bu belgedeki yasal ihtar metni (sürüm sentetik) onaylı." } };
    vi.mocked(api.get).mockImplementation((endpoint: string) =>
      Promise.resolve({ data: endpoint.includes("/third-parties/with-status") ? [tp] : [] }) as never,
    );
    render(<ThirdPartyPanel caseDebtorId="cd-1" debtorName="Test Borçlu" caseId="c1" />);
    expect(await screen.findByRole("button", { name: /89\/1 Belgesi/ })).toBeEnabled();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("tebliğ günü yoksa nedeni yazar, gün girilip kaydedilince sunucuya gider; sunucunun reddi alanın yanında görünür", async () => {
    const message = "89/1 tebliğ günü girilmemiş: süre başlamadı, 89/2 hazırlanamaz.";
    const tp = { id: "tp-1", type: "BANKA", name: "Sentetik Banka", ihbarname89_1_date: "2026-02-01T00:00:00.000Z", ihbarname89_1_served_on: null as string | null, ihbarnameStatus: { currentStage: "89_1", nextAction: "ENTER_SERVICE_DAY", canProceed: false, message } };
    vi.mocked(api.get).mockImplementation((endpoint: string) =>
      Promise.resolve({ data: endpoint.includes("/third-parties/with-status") ? [{ ...tp }] : [] }) as never,
    );
    vi.mocked(api.post).mockRejectedValueOnce(new Error("89/1 tebliğ günü ihbarname gününden önce olamaz."));
    render(<ThirdPartyPanel caseDebtorId="cd-1" debtorName="Test Borçlu" caseId="c1" />);
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByText(/89\/2 Gönder/)).toBeNull();
    const kaydet = screen.getByRole("button", { name: "Kaydet" });
    expect(kaydet).toBeDisabled();
    fireEvent.change(screen.getByLabelText("89/1 tebliğ günü"), { target: { value: "2026-01-31" } });
    fireEvent.click(kaydet);
    expect(await screen.findByRole("alert")).toHaveTextContent("önce olamaz");
    vi.mocked(api.post).mockImplementationOnce((async () => { tp.ihbarname89_1_served_on = "2026-02-03T00:00:00.000Z"; return { data: {} }; }) as never);
    fireEvent.change(screen.getByLabelText("89/1 tebliğ günü"), { target: { value: "2026-02-03" } });
    fireEvent.click(kaydet);
    await waitFor(() => expect(api.post).toHaveBeenLastCalledWith("/third-parties/tp-1/ihbarname", { ihbarnameType: "89_1", servedOn: "2026-02-03" }));
    await waitFor(() => expect(screen.queryByText(/süre başlamadı\.$/)).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("önceki süre dolmadan çıkmış görünen ihbarname uyarı olarak yazılır, sonraki ihbarname düğmesi çıkmaz (D05-02)", async () => {
    const message = "89/2 günü (16.11.2026), 89/1 süresi 20.11.2026 günü dolmadan önce. Sonraki adım kapalı; günleri kontrol edin, avukat değerlendirsin.";
    const tp = { id: "tp-1", type: "BANKA", name: "Sentetik Banka", ihbarname89_1_date: "2026-11-02T00:00:00.000Z", ihbarname89_1_served_on: "2026-11-13T00:00:00.000Z", ihbarname89_2_date: "2026-11-16T00:00:00.000Z", ihbarnameStatus: { currentStage: "89_2", nextAction: null, canProceed: false, message } };
    vi.mocked(api.get).mockImplementation((endpoint: string) =>
      Promise.resolve({ data: endpoint.includes("/third-parties/with-status") ? [tp] : [] }) as never,
    );
    render(<ThirdPartyPanel caseDebtorId="cd-1" debtorName="Test Borçlu" caseId="c1" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByText(/89\/3 Gönder/)).toBeNull();
  });

  it("tebliğ günü düzeltilince görevlere yazılan uyarının notu panelde görünür (D05-04)", async () => {
    const note = "Dosyadaki 2 açık görevin vadesi değişmedi; görevlere uyarı yazıldı, vadeleri kontrol edin.";
    const tp = { id: "tp-1", type: "BANKA", name: "Sentetik Banka", ihbarname89_1_date: "2026-02-01T00:00:00.000Z", ihbarname89_1_served_on: "2026-02-03T00:00:00.000Z", ihbarnameStatus: { currentStage: "89_1", nextAction: "WAIT_RESPONSE", canProceed: false, message: "89/1 cevap bekleniyor" } };
    vi.mocked(api.get).mockImplementation((endpoint: string) =>
      Promise.resolve({ data: endpoint.includes("/third-parties/with-status") ? [{ ...tp }] : [] }) as never,
    );
    vi.mocked(api.post).mockResolvedValueOnce({ data: { taskWarningNote: note } } as never);
    render(<ThirdPartyPanel caseDebtorId="cd-1" debtorName="Test Borçlu" caseId="c1" />);
    fireEvent.change(await screen.findByLabelText("89/1 tebliğ günü"), { target: { value: "2026-02-05" } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(await screen.findByText(note)).toBeInTheDocument();
  });

  it("önceki ihbarnamenin tarihi yoksa düğme kapalıdır ve hangisinin eksik olduğu yazar (69-A)", async () => {
    const tp = { id: "tp-1", type: "BANKA", name: "Sentetik Banka", ihbarname89_1_date: "2026-02-01T00:00:00.000Z", ihbarnameStatus: { currentStage: "89_3" } };
    vi.mocked(api.get).mockImplementation((endpoint: string) =>
      Promise.resolve({ data: endpoint.includes("/third-parties/with-status") ? [tp] : [] }) as never,
    );
    render(<ThirdPartyPanel caseDebtorId="cd-1" debtorName="Test Borçlu" caseId="c1" />);
    expect(await screen.findByText("89/3 belgesi oluşturulamıyor: 89/2 ihbarnamesinin tarihi girilmemiş.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /89\/3 Belgesi/ })).toBeDisabled();
  });
});
