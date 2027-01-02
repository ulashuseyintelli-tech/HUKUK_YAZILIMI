import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { api } from "@/lib/api";
import { TebligatPanel as CaseTebligatPanel } from "@/components/case/TebligatPanel";
import { keptNoticeDay } from "../service-days";
import { TebligatPanel } from "../TebligatPanel";

/**
 * Owner kararı 27.12.2026, soru 27, 57 ve 71: evrakın günleri ayrı görünür ve ayrı girilir; biri ötekinden doldurulmaz. Tebliğ günü evrakta,
 * gerekçeyle düzeltilir; eski gün geçmişte görünür. Süreyi ekran hesaplamaz, sunucunun yazdığını gösterir.
 */
const row = (over: object = {}) => ({
  id: "t1", caseId: "c1", caseDebtorId: "cd1", tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: "Sentetik Sk. 1", recipientName: "Sentetik Alıcı",
  channel: "PTT", status: "GONDERILDI", preparedAt: "2026-09-01T10:00:00.000Z", createdAt: "2026-09-01T10:00:00.000Z", ...over,
});
const day = (value: string) => `${value}T00:00:00.000Z`;
/** Karar metnindeki örnek: muhtara 07.09, kapıya 08.09, posta sonucu 14.09; son gün 15.09. */
const TK21 = row({
  status: "MUHTARLIGA_BIRAKILDI", pttResult: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_21_1", muhtarlikDate: day("2026-09-07"), ilanDate: day("2026-09-08"),
  pttResultDate: day("2026-09-14"), tebligSayilmaDate: day("2026-09-08"),
  serviceTerm: { status: "OK", serviceDay: "2026-09-08", firstDay: "2026-09-09", lastDay: "2026-09-15", holidayNote: null, tebligatId: "t1", text: "Tebliğ günü 08.09.2026, ilk hesap günü 09.09.2026, son gün 15.09.2026." },
});
const REVIEW_TEXT = "Hesaplanamadı, mazbatayı hemen inceleyin. İhbarnamenin kapıya yapıştırıldığı gün evrakta kayıtlı değil. İnceleme beklemek süreyi durdurmaz.";
const DELIVERED = row({
  status: "TESLIM_EDILDI", pttResult: "TESLIM_EDILDI", pttResultDate: day("2026-12-14"), deliveredAt: day("2026-12-14"),
  serviceTerm: { status: "OK", serviceDay: "2026-12-14", firstDay: "2026-12-15", lastDay: "2026-12-21", holidayNote: null, tebligatId: "t1", text: "" },
});
const SUMMARY = { total: 1, hazirlanan: 0, gonderilen: 1, teslimEdilen: 0, iadeGelen: 0, tebligEdilmisSayilan: 0, bekleyenIslem: 0 };

let alerts: ReturnType<typeof vi.spyOn>;
beforeEach(() => { alerts = vi.spyOn(window, "alert").mockImplementation(() => undefined); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

type Panel = readonly [string, (data: object, readOnly?: boolean) => ReturnType<typeof vi.fn>];
const PANELS: Panel[] = [
  ["dosya kartı", (data, readOnly) => {
    vi.spyOn(api, "get").mockImplementation((async (url: string) => ({ data: url.includes("/summary") ? SUMMARY : url.includes("/tebligat/case") ? [data] : null })) as never);
    const save = vi.spyOn(api, "post").mockResolvedValue({ data: { message: "Kaydedildi" } } as never);
    render(<TebligatPanel caseId="c1" readOnly={readOnly} />);
    return save as never;
  }],
  ["dosya sekmesi", (data, readOnly) => {
    vi.spyOn(api, "getTebligatsByCase").mockResolvedValue([data] as never);
    vi.spyOn(api, "getTebligatSummary").mockResolvedValue(SUMMARY as never);
    const save = vi.spyOn(api, "recordPttResult").mockResolvedValue({ message: "Kaydedildi" } as never);
    render(<CaseTebligatPanel caseId="c1" readOnly={readOnly} />);
    return save as never;
  }],
];
const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const NOTICE = /İhbar Yapıştırma Tarihi/;
const MUHTAR = /Muhtarlığa Bırakılma Tarihi/;

describe.each(PANELS)("posta sonucu formu — %s (soru 57)", (_label, open) => {
  const start = async (result: string, over: object = {}) => {
    const save = open(row(over));
    fireEvent.click(await screen.findByRole("button", { name: /PTT Sonucu Gir/ }));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: result } });
    return save;
  };
  const submit = () => fireEvent.click(screen.getByRole("button", { name: /^Kaydet/ }));
  const body = async (save: ReturnType<typeof vi.fn>) => { await waitFor(() => expect(save).toHaveBeenCalled()); return save.mock.calls[0][1]; };

  it("bilinen adreste de kapıya yapıştırma günü ayrı alandır; boşken sürenin başlamayacağı yazar", async () => {
    const save = await start("MUHTARLIGA_BIRAKILDI");
    expect(screen.getByText(/Kapıya yapıştırma günü boş: süre başlamaz, avukat incelemesi açılır/)).toBeInTheDocument();
    type(MUHTAR, "2026-09-07");
    expect(screen.getByLabelText<HTMLInputElement>(NOTICE).value).toBe(""); // muhtara bırakma günü yapıştırma günü olmaz
    type(NOTICE, "2026-09-08");
    type(/^(Sonuç Tarihi|Tarih)/, "2026-09-14");
    expect(screen.queryByText(/süre başlamaz/)).toBeNull();
    submit();
    expect(await body(save)).toMatchObject({ muhtarlikDate: "2026-09-07", ilanDate: "2026-09-08", pttResultDate: "2026-09-14", noticeSameDay: undefined });
    expect(save.mock.calls[0][1]).not.toHaveProperty("tk21Type");
  });

  it("önceki girişin yapıştırma günü yalnız aynı rejimde kalır; iadeden sonra gün boşsa sürenin başlamayacağı yazar (T2)", async () => {
    const before = { ilanDate: day("2026-09-08"), pttResult: "TASINMIS" };
    await start("MUHTARLIGA_BIRAKILDI", { ...before, tk21Type: null });
    expect(screen.queryByText(/kayıtlı yapıştırma günü/)).toBeNull();
    expect(screen.getByText(/Kapıya yapıştırma günü boş: süre başlamaz/)).toBeInTheDocument();
    expect(keptNoticeDay({ status: "MUHTARLIGA_BIRAKILDI", tk21Type: null, ilanDate: "2026-09-08" }, "MUHTARLIGA_BIRAKILDI", "MERNIS")).toBe("2026-09-08");
    expect(keptNoticeDay({ status: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_21_1", ilanDate: "2026-09-08" }, "IMTINA", "BILINEN")).toBe("2026-09-08");
    for (const tk21Type of ["TK_20", "TK_21_2"]) expect(keptNoticeDay({ status: "MUHTARLIGA_BIRAKILDI", tk21Type, ilanDate: "2026-09-08" }, "IMTINA", "BILINEN")).toBeNull();
  });

  it("MERNİS adresinde imtina da muhtar ve yapıştırma gününü sorar; posta sonucu günü zorunlu değildir (T3, TK 21/1)", async () => {
    const save = await start("IMTINA", { addressType: "MERNIS" });
    expect(screen.getByText(/Kapıya yapıştırma günü boş: süre başlamaz/)).toBeInTheDocument();
    type(MUHTAR, "2026-09-08");
    type(NOTICE, "2026-09-08");
    submit();
    expect(await body(save)).toMatchObject({ pttResult: "IMTINA", muhtarlikDate: "2026-09-08", ilanDate: "2026-09-08", pttResultDate: undefined });
  });

  it("aynı gün yalnız kullanıcının işaretiyle doldurulur", async () => {
    const save = await start("IMTINA");
    type(MUHTAR, "2026-09-07");
    fireEvent.click(screen.getByLabelText(/İhbarname aynı gün kapıya yapıştırıldı/));
    expect(screen.getByLabelText<HTMLInputElement>(NOTICE)).toBeDisabled();
    expect(screen.getByLabelText<HTMLInputElement>(NOTICE).value).toBe("2026-09-07");
    submit();
    expect(await body(save)).toMatchObject({ muhtarlikDate: "2026-09-07", ilanDate: undefined, noticeSameDay: true });
  });

  it("muhatap geçici ayrılmışsa (TK 20) tamamlanma biçimi ve günü ayrı sorulur", async () => {
    const save = await start("MUHTARLIGA_BIRAKILDI");
    fireEvent.click(screen.getByLabelText(/TK 20/));
    expect(screen.queryByLabelText(NOTICE)).toBeNull();
    fireEvent.change(screen.getByLabelText(/^Nasıl tamamlandı/), { target: { value: "NOTICE_POSTED" } });
    expect(screen.queryByLabelText(/Teslim alanın sıfatı/)).toBeNull();
    type(/Kapıya yapıştırıldığı gün/, "2026-09-08");
    submit();
    expect(await body(save)).toMatchObject({ tk21Type: "TK_20", tk20CompletionMode: "NOTICE_POSTED", tk20CompletionDate: "2026-09-08", substituteRecipientBasis: undefined, ilanDate: undefined });
  });

  it("TK 20'de evrak yetkili kişiye verilmişse sıfatı da sorulur; başka sonuca geçilince TK 20 gönderilmez", async () => {
    const save = await start("AYNI_KONUTTA_TESLIM");
    fireEvent.click(screen.getByLabelText(/TK 20/));
    fireEvent.change(screen.getByLabelText(/^Nasıl tamamlandı/), { target: { value: "DELIVERED_TO_AUTHORIZED_PERSON" } });
    expect(screen.getByLabelText(/Teslim alanın sıfatı/)).toBeRequired();
    expect(screen.getByLabelText(/Evrakın verildiği gün/)).toBeRequired();
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "TASINMIS" } });
    type(/^(Sonuç Tarihi|Tarih)/, "2026-09-14");
    submit();
    expect(await body(save)).toMatchObject({ pttResult: "TASINMIS", tk20CompletionMode: undefined, tk20CompletionDate: undefined });
    expect(save.mock.calls[0][1]).not.toHaveProperty("tk21Type");
  });

  it.each(["UETS", "KEP", "ILANEN"])("%s tebligatta posta sonucu sorulmaz, sonucu ya da günü evrakta girilir", async (channel) => {
    open(row({ channel }));
    expect(await screen.findByRole("button", { name: channel === "ILANEN" ? /Tebliğ Gününü Gir/ : /Elektronik Sonucu Gir/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /PTT Sonucu Gir/ })).toBeNull();
  });
});

describe.each(PANELS)("muhatap incelemesi kapanmış, tebliğ günü yazılmamış evrak — %s (karar 26)", (_label, open) => {
  const closed = (over: object = {}) => row({
    status: "MUHTARLIGA_BIRAKILDI", pttResult: "MUHTARLIGA_BIRAKILDI", muhtarlikDate: day("2026-09-07"), tk21_2ReviewRequired: false,
    metadata: { recipientReview: { kind: "PUBLIC_INSTITUTION", recipientName: "Sentetik Kurum", reason: "Yetkili birim" } }, ...over,
  });
  const button = () => screen.queryByRole("button", { name: /PTT Sonucu Gir/ });

  it("posta sonucu yeniden girilebilir ve o evraka kaydolur", async () => {
    const save = open(closed());
    fireEvent.click(await screen.findByRole("button", { name: /PTT Sonucu Gir/ }));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "TASINMIS" } });
    type(/^(Sonuç Tarihi|Tarih)/, "2026-09-14");
    fireEvent.click(screen.getByRole("button", { name: /^Kaydet/ }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0][0]).toContain("t1");
    expect(save.mock.calls[0][1]).toMatchObject({ pttResult: "TASINMIS", pttResultDate: "2026-09-14" });
  });

  it("tebliğ günü yazılı, incelemesiz, elektronik, iptal ve salt okunur evrakta düğme çıkmaz", async () => {
    for (const over of [{ tk21Type: "TK_21_1", ilanDate: day("2026-09-08") }, { metadata: null }, { channel: "UETS" }, { status: "IPTAL" }]) {
      open(closed(over));
      await screen.findAllByText(/Sentetik/);
      expect(button()).toBeNull();
      cleanup();
    }
    open(closed(), true);
    await screen.findAllByText(/Sentetik/);
    expect(button()).toBeNull();
  });
});

describe.each(PANELS)("evrakın günleri — %s", (_label, open) => {
  const days = async () => within(await screen.findByLabelText("Evrakın günleri"));

  it("muhtar, kapı, posta sonucu, tebliğ günü, ilk gün ve son gün ayrı ayrı görünür", async () => {
    open(TK21);
    const box = await days();
    const value = (label: string) => box.getByText(label).nextElementSibling?.textContent;
    expect([
      value("Muhtara / kolluğa bırakıldı"), value("Kapıya yapıştırıldı"), value("Posta sonucu"), value("Hukuki tebliğ günü"), value("Sürenin ilk günü"), value("Kanuni son gün"),
    ]).toEqual(["07.09.2026", "08.09.2026", "14.09.2026", "08.09.2026", "09.09.2026", "15.09.2026"]);
  });

  it("itiraz süresinde son gün 'İtiraz için kanuni son gün' adıyla görünür (T7)", async () => {
    open({ ...TK21, serviceTerm: { ...TK21["serviceTerm" as never] as object, objection: true } });
    const box = await days();
    expect(box.getByText("İtiraz için kanuni son gün").nextElementSibling).toHaveTextContent("15.09.2026");
    expect(box.queryByText("Kanuni son gün")).toBeNull();
  });

  it("büro içi güvenli işlem günü ile kanuni son gün iki ayrı satırdır (S35-A)", async () => {
    open({ ...TK21, serviceTerm: { ...TK21["serviceTerm" as never] as object, safeDay: "2026-09-14" } });
    const box = await days();
    expect(box.getByText("Büro içi güvenli işlem günü").nextElementSibling).toHaveTextContent("14.09.2026");
    expect(box.getByText("Kanuni son gün").nextElementSibling).toHaveTextContent("15.09.2026");
  });

  it("süre belirlenemiyorsa inceleme uyarısı çıkar, son gün gösterilmez (soru 27)", async () => {
    open({ ...TK21, ilanDate: null, tebligSayilmaDate: null, serviceTerm: { status: "REVIEW", serviceDay: null, firstDay: null, lastDay: null, holidayNote: null, tebligatId: "t1", text: REVIEW_TEXT } });
    const box = await days();
    expect(box.getByRole("status")).toHaveTextContent(REVIEW_TEXT);
    expect(box.getByText("Hukuki tebliğ günü").nextElementSibling).toHaveTextContent("Belirlenemedi");
    expect(box.getByText("Kapıya yapıştırıldı").nextElementSibling).toHaveTextContent("Yazılmamış");
    expect(box.queryByText("Kanuni son gün")).toBeNull();
  });

  it("son gün tatile rastlıyorsa ayrıca yazar (soru 27)", async () => {
    const note = "Son gün 13.09.2026 pazar gününe rastladığı için süre 14.09.2026 günü biter.";
    open({ ...TK21, serviceTerm: { ...TK21["serviceTerm" as never] as object, lastDay: "2026-09-14", holidayNote: note } });
    expect((await days()).getByText(note)).toBeInTheDocument();
  });

  it("düzeltilmiş evrakta eski gün, yeni gün ve gerekçe görünür (soru 71)", async () => {
    open({ ...DELIVERED, serviceDateCorrections: [{ at: "2026-12-20T09:00:00.000Z", by: "kullanici-1", reason: "Mazbata okundu", from: { teblig: "2026-12-15", teslim: "2026-12-15" }, to: { teblig: "2026-12-14", teslim: "2026-12-14" } }] });
    const box = await days();
    expect(box.getByText(/20\.12\.2026/)).toHaveTextContent("Mazbata okundu");
    expect(box.getByText(/Tebliğ günü: 15\.12\.2026 → 14\.12\.2026/)).toBeInTheDocument();
    expect(screen.queryByText(/kullanici-1/)).toBeNull();
  });
});

describe.each(PANELS)("tebliğ tarihini düzelt — %s (soru 71)", (_label, open) => {
  const start = async (data: object, button = /Tebliğ Tarihini Düzelt/) => {
    open(data);
    const save = vi.spyOn(api, "correctServiceDate").mockResolvedValue({ message: "Tebliğ tarihi düzeltildi; eski gün geçmişte." } as never);
    fireEvent.click(await screen.findByRole("button", { name: button }));
    return save;
  };
  const submit = () => fireEvent.click(screen.getByRole("button", { name: /^Kaydet/ }));

  it("gerekçe ister; yalnız değişen gün gönderilir ve sonuç bildirilir", async () => {
    const save = await start(DELIVERED);
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByLabelText(/^Gerekçe/)).toBeRequired();
    expect(dialog.getByLabelText<HTMLInputElement>(/^Teslim günü/).value).toBe("2026-12-14");
    type(/^Teslim günü/, "2026-12-13");
    type(/^Gerekçe/, "Mazbata okundu");
    submit();
    await waitFor(() => expect(save).toHaveBeenCalledWith("t1", { deliveredDate: "2026-12-13", reason: "Mazbata okundu" }));
    await waitFor(() => expect(alerts).toHaveBeenCalledWith(expect.stringContaining("eski gün geçmişte")));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("sunucu reddederse pencere açık kalır ve nedeni yazar", async () => {
    const save = await start(DELIVERED);
    save.mockRejectedValue(new Error("Evrak bu sırada değişti. Listeyi yenileyip yeniden deneyin."));
    type(/^Teslim günü/, "2026-12-13");
    type(/^Gerekçe/, "Mazbata okundu");
    submit();
    expect(await screen.findByRole("alert")).toHaveTextContent("Evrak bu sırada değişti");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("TK 21'de muhtar, kapı ve posta sonucu günleri ayrıdır", async () => {
    const save = await start(TK21);
    expect(screen.queryByLabelText(/^Teslim günü/)).toBeNull();
    type(/^Kapıya yapıştırma günü/, "2026-09-09");
    type(/^Gerekçe/, "Kapıdaki gün düzeltildi");
    submit();
    await waitFor(() => expect(save).toHaveBeenCalledWith("t1", { ilanDate: "2026-09-09", reason: "Kapıdaki gün düzeltildi" }));
  });

  it("usulsüz tebliğde (TK 32) mazbata günleri kapanır, yalnız beyan edilen öğrenme günü sorulur", async () => {
    const save = await start(DELIVERED);
    fireEvent.click(screen.getByLabelText(/Tebliğ usulsüz/));
    expect(screen.queryByLabelText(/^Teslim günü/)).toBeNull();
    expect(screen.getByText(/Beyan yoksa boş bırakın: süre başlamaz, avukat incelemesi açılır/)).toBeInTheDocument();
    type(/^Muhatabın beyan ettiği öğrenme günü/, "2026-12-18");
    type(/^Gerekçe/, "Usulsüzlük şikâyeti");
    submit();
    await waitFor(() => expect(save).toHaveBeenCalledWith("t1", { irregular: true, declaredDate: "2026-12-18", reason: "Usulsüzlük şikâyeti" }));
  });

  it("yanlış gönderim günü aynı pencereden düzeltilir; TK 32'de de sorulur, gönderim günü yazılmamış evrakta sorulmaz (T1)", async () => {
    const save = await start({ ...TK21, sentAt: day("2026-09-20") });
    type(/^Gönderim günü/, "2026-09-01");
    type(/^Gerekçe/, "Barkod kaydı");
    submit();
    await waitFor(() => expect(save).toHaveBeenCalledWith("t1", { sentDate: "2026-09-01", reason: "Barkod kaydı" }));
    cleanup();
    const irregular = await start({ ...TK21, sentAt: day("2026-09-20") });
    fireEvent.click(screen.getByLabelText(/Tebliğ usulsüz/));
    type(/^Gönderim günü/, "2026-09-01");
    type(/^Gerekçe/, "Barkod kaydı");
    submit();
    await waitFor(() => expect(irregular).toHaveBeenCalledWith("t1", { irregular: true, sentDate: "2026-09-01", reason: "Barkod kaydı" }));
    cleanup();
    await start(TK21);
    expect(screen.queryByLabelText(/^Gönderim günü/)).toBeNull();
  });

  it("elektronik tebligatta ulaşma günü belge ve gerekçeyle girilir; gün önerilmez, beşinci gün kuralı ve kimin yazabileceği görünür (soru 26/A)", async () => {
    const save = await start(row({ channel: "UETS", sentAt: day("2026-12-01") }), /Elektronik Sonucu Gir/);
    expect(screen.getByLabelText(/^Elektronik adrese ulaştığı gün/)).toHaveValue("");
    for (const label of [/^Elektronik adrese ulaştığı gün/, /^Dayanak belge/, /^Gerekçe/]) expect(screen.getByLabelText(label)).toBeRequired();
    expect(screen.getByText(/izleyen beşinci günün sonunda/)).toBeInTheDocument();
    expect(screen.getByText(/yalnız dosyada görevli avukat/)).toBeInTheDocument();
    expect(screen.getByText(/Dosyada görevli avukat yoksa önce dosyaya avukat atayın/)).toBeInTheDocument();
    type(/^Elektronik adrese ulaştığı gün/, "2026-12-07");
    type(/^Dayanak belge/, " Teslim kaydı 1 ");
    type(/^Gerekçe/, "Teslim kaydı incelendi");
    submit();
    await waitFor(() => expect(save).toHaveBeenCalledWith("t1", { deliveredDate: "2026-12-07", evidence: "Teslim kaydı 1", reason: "Teslim kaydı incelendi" }));
  });

  it("KEP'te beşinci gün kuralı söylenmez; tebliğ gününü avukatın belirleyeceği yazar (T9)", async () => {
    await start(row({ channel: "KEP" }), /Elektronik Sonucu Gir/);
    expect(screen.queryByText(/beşinci gün/)).toBeNull();
    expect(screen.getByText(/KEP iletisinde tebliğ gününü program hesaplamaz/)).toBeInTheDocument();
  });

  it("elektronik tebligat ulaşmadıysa sonuç günü yazılır, ulaşma günü gönderilmez; sonradan yeniden sonuç girilebilir (soru 26/A)", async () => {
    const save = await start(row({ channel: "KEP" }), /Elektronik Sonucu Gir/);
    type(/^Elektronik adrese ulaştığı gün/, "2026-12-07");
    fireEvent.click(screen.getByLabelText(/^Ulaşmadı/));
    expect(screen.queryByLabelText(/^Elektronik adrese ulaştığı gün/)).toBeNull();
    expect(screen.getByText(/Tebliğ yapılmış sayılmaz/)).toBeInTheDocument();
    type(/^Sonuç günü/, "2026-12-08");
    type(/^Dayanak belge/, "Teslim kaydı 1");
    type(/^Gerekçe/, "Adres kapalı");
    submit();
    await waitFor(() => expect(save).toHaveBeenCalledWith("t1", { notDeliveredDate: "2026-12-08", evidence: "Teslim kaydı 1", reason: "Adres kapalı" }));
    cleanup();
    await start(row({ channel: "KEP", status: "IADE_GELDI" }), /Elektronik Sonucu Gir/);
  });

  it("ulaşma günü düzeltilirken de belge istenir; ilanen tebligatın ilk girişinde istenmez", async () => {
    const save = await start(row({ channel: "UETS", status: "TESLIM_EDILDI", deliveredAt: day("2026-12-07") }));
    expect(screen.queryByLabelText(/^Ulaşmadı/)).toBeNull();
    type(/^Elektronik adrese ulaştığı gün/, "2026-12-08");
    type(/^Dayanak belge/, "Teslim kaydı 2");
    type(/^Gerekçe/, "Kayıt yanlış okunmuş");
    submit();
    await waitFor(() => expect(save).toHaveBeenCalledWith("t1", { deliveredDate: "2026-12-08", evidence: "Teslim kaydı 2", reason: "Kayıt yanlış okunmuş" }));
    cleanup();
    const publish = await start(row({ channel: "ILANEN" }), /Tebliğ Gününü Gir/);
    expect(screen.queryByLabelText(/^Dayanak belge|^Gerekçe/)).toBeNull();
    expect(screen.getByText(/Birden çok ilan yapıldıysa sonuncusunun gününü yazın/)).toBeInTheDocument();
    type(/^Son ilan günü/, "2026-12-07");
    submit();
    await waitFor(() => expect(publish).toHaveBeenCalledWith("t1", { ilanDate: "2026-12-07" }));
  });

  it("ilanen tebligatta merciin uzun süresi kararıyla yazılır, evrakta görünür; en çok on beş gündür (TK 31)", async () => {
    const save = await start(row({ channel: "ILANEN" }), /Tebliğ Gününü Gir/);
    type(/^Son ilan günü/, "2026-12-07");
    const length = screen.getByLabelText(/^Süre \(gün\)/);
    expect([length, length.getAttribute("min"), length.getAttribute("max")]).toEqual([expect.objectContaining({ value: "7" }), "7", "15"]);
    expect(screen.queryByLabelText(/^Merciin süre kararı/)).toBeNull();
    type(/^Süre \(gün\)/, "15");
    expect(screen.getByLabelText(/^Merciin süre kararı/)).toBeRequired();
    type(/^Merciin süre kararı/, " Sentetik karar 1 ");
    submit();
    await waitFor(() => expect(save).toHaveBeenCalledWith("t1", { ilanDate: "2026-12-07", publicationDays: 15, evidence: "Sentetik karar 1" }));
    cleanup();
    open(row({ channel: "ILANEN", status: "TEBLIG_EDILMIS_SAYILDI", ilanDate: day("2026-12-07"), metadata: { service: { publication: { days: 15, evidence: "Sentetik karar 1" } } } }));
    expect(await screen.findByText(/Merci ilan süresini 15 gün belirledi\. Karar: Sentetik karar 1/)).toBeInTheDocument();
  });

  it("yazılmış elektronik sonuçlar günü, belgesi ve gerekçesiyle evrakta görünür", async () => {
    const result = (over: object) => ({ at: "2026-12-10T10:00:00.000Z", by: "u1", evidence: "Teslim kaydı 1", reason: "İncelendi", ...over });
    open(row({
      channel: "UETS", status: "IADE_GELDI",
      metadata: { service: { electronicResults: [result({ outcome: "NOT_DELIVERED", day: "2026-12-08" })] } },
    }));
    const section = await screen.findByLabelText("Evrakın günleri");
    expect(within(section).getByText(/Elektronik adrese ulaşmadı \(08\.12\.2026\)\. Belge: Teslim kaydı 1\. İncelendi/)).toBeInTheDocument();
    expect(within(section).getByText(/Tebliğ yapılmış sayılmaz/)).toBeInTheDocument();
  });

  it("salt okunur dosyada ve tebliğ kaydı olmayan evrakta düğme yoktur", async () => {
    open(DELIVERED, true);
    await screen.findByLabelText("Evrakın günleri");
    expect(screen.queryByRole("button", { name: /Tebliğ Tarihini Düzelt/ })).toBeNull();
    cleanup();
    open(row());
    await screen.findByRole("button", { name: /PTT Sonucu Gir/ });
    expect(screen.queryByRole("button", { name: /Tebliğ Tarihini Düzelt|Tebliğ Gününü Gir/ })).toBeNull();
  });
});

describe("evrak satırındaki aşama şeridi (soru 27 ve 57)", () => {
  const strip = async (over: object) => {
    PANELS[0][1](row(over));
    return (await screen.findByText(/^Tebliğ$|^Tebliğ gününü|^Tebliğ:/)).closest("div")!;
  };
  const review = (serviceDay: string | null) => ({ status: "REVIEW", serviceDay, firstDay: null, lastDay: null, objection: false, holidayNote: null, tebligatId: "t1", text: "Hesaplanamadı." });

  it.each([
    ["KEP ulaşma günü", { channel: "KEP", status: "TESLIM_EDILDI", deliveredAt: day("2026-09-07"), serviceTerm: review(null) }, "07.09.2026"],
    ["çelişkili yapıştırma günü", { ...TK21, ilanDate: day("2025-09-08"), tebligSayilmaDate: day("2025-09-08"), serviceTerm: review(null) }, "08.09.2025"],
  ])("%s tebliğ günü diye gösterilmez", async (_ad, over, wrong) => {
    const step = await strip(over);
    expect(step.textContent).toBe("Tebliğ: günü belirlenemedi");
    expect(step.textContent).not.toContain(wrong);
    expect(step.className).toContain("amber");
  });

  it("tebliğ günü belliyse sunucunun belirlediği gün görünür", async () => {
    expect((await strip(TK21)).textContent).toBe("Tebliğ: 08.09.2026");
    cleanup();
    expect((await strip({ ...DELIVERED, serviceTerm: review("2026-12-14") })).textContent).toBe("Tebliğ: 14.12.2026"); // tereke: gün belli, süre incelemede
  });
});
