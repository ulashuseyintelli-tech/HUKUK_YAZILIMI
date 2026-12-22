import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import PortalFinancialDisclosuresPage from "@/app/portal/financial-disclosures/page";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PORTAL_SESSION_REJECTED_EVENT } from "@/lib/portal-session";

/**
 * CLIENT-P2-U03-TRACK-B-I06 — Portal finansal bildirim sunumu.
 *
 * Canonical sözleşme: charter §35.7 / §35.14.
 *
 * Doğrulananlar:
 *  - §35.14 İKİ AYRI YÜZEY: güncel ve geçmiş AYRI uçlardan gelir, istemcide BİRLEŞTİRİLMEZ
 *  - sunum hiçbir finansal DEĞER TÜRETMEZ (toplam/oran/bakiye/fark HESAPLANMAZ)
 *  - projeksiyonda olmayan hiçbir alan render EDİLMEZ
 *  - yasak alanlar API yanlışlıkla gönderse bile ekrana ÇIKMAZ
 *
 * F09 R03 PR-5 (bilinçli güncelleme): tutarlar artık Türkçe yazımla gösterilir ("2.500,75");
 * [4] ve [8] beklentileri buna göre güncellendi. Amaç AYNI: yalnız sunucunun verdiği değerler
 * görünür, toplam / fark / oran türetilmez. Yeni senaryolar [9]–[20].
 */
const fetchMock = vi.fn();

const CURRENT = {
  surface: "CURRENT",
  items: [
    {
      disclosureId: "d-cur-1",
      version: 2,
      fileNumber: "2026/F09-PR5-A",
      currency: "TRY",
      totalCollected: "2500.75",
      clientNetAmount: "1750.50",
      lines: [
        { type: "CLIENT_PAYABLE", amount: "1750.50" },
        { type: "CONTRACTUAL_FEE_WITHHELD", amount: "750.25" },
      ],
      approvedAt: "2026-07-04T10:00:00.000Z",
      notifiedAt: "2026-07-05T10:00:00.000Z",
      publishedAt: "2026-07-05T10:00:00.000Z",
      isCurrentEffective: true,
      supersedesDisclosureId: "d-his-1",
      supersededByDisclosureId: null,
      isReversed: false,
      correctionReason: null,
      remittanceStatus: "PUBLISHED",
      reversedAt: null,
      isCurrentVersion: true,
    },
  ],
};

const HISTORY = {
  surface: "HISTORY",
  items: [
    {
      disclosureId: "d-his-1",
      version: 1,
      fileNumber: "2026/F09-PR5-A",
      currency: "TRY",
      totalCollected: "2400.00",
      clientNetAmount: "1600.00",
      lines: [{ type: "CLIENT_PAYABLE", amount: "1600.00" }],
      approvedAt: "2026-07-01T10:00:00.000Z",
      notifiedAt: "2026-07-02T10:00:00.000Z",
      publishedAt: "2026-07-02T10:00:00.000Z",
      isCurrentEffective: false,
      supersedesDisclosureId: null,
      supersededByDisclosureId: "d-cur-1",
      isReversed: false,
      correctionReason: "Hatali kesinti orani",
      remittanceStatus: "CORRECTED",
      reversedAt: null,
      isCurrentVersion: false,
    },
  ],
};

function mockSurfaces(current: unknown, history: unknown) {
  fetchMock.mockImplementation((url: string) =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: async () => (String(url).includes("/history") ? history : current),
    }),
  );
}

/** Geri alınmış, yerine yenisi yayımlanmamış bildirim (kökün güncel sürümü hâlâ bu sürüm). */
const REVERSED_ITEM = {
  ...HISTORY.items[0],
  disclosureId: "d-rev-1",
  version: 1,
  fileNumber: "2026/F09-PR5-B",
  publishedAt: "2026-08-03T10:00:00.000Z",
  supersededByDisclosureId: null,
  isReversed: true,
  correctionReason: "Sentetik geri alma aciklamasi",
  remittanceStatus: "REVERSED",
  reversedAt: "2026-08-09T10:00:00.000Z",
  isCurrentVersion: true,
};

type Reply = { status: number; body?: unknown } | Error | "MALFORMED";

function toResponse(reply: Reply) {
  if (reply instanceof Error) return Promise.reject(reply);
  if (reply === "MALFORMED") {
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token < in JSON");
      },
    });
  }
  return Promise.resolve({
    ok: reply.status >= 200 && reply.status < 300,
    status: reply.status,
    json: async () => reply.body ?? {},
  });
}

/** İki yüzeyi ayrı ayrı yanıtlar; her çağrıda sıradaki yanıt kullanılır (sonuncusu kalıcıdır). */
function mockReplies(current: Reply[], history: Reply[]) {
  const queues = { current: [...current], history: [...history] };
  fetchMock.mockImplementation((url: string) => {
    const queue = String(url).includes("/history") ? queues.history : queues.current;
    const reply = queue.length > 1 ? (queue.shift() as Reply) : queue[0];
    return toResponse(reply);
  });
}

describe("PortalFinancialDisclosuresPage — CLIENT-P2-U03-TRACK-B-I06", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    localStorage.clear();
    localStorage.setItem("portal_token", "t-123");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("[1] güncel yüzey varsayılandır ve YALNIZ current-effective kaydı gösterir", async () => {
    mockSurfaces(CURRENT, HISTORY);
    render(<PortalFinancialDisclosuresPage />);

    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());
    expect(screen.getByText("Tahsilat Bildirimi — v2")).toBeTruthy();
    // Gecmis kaydi varsayilan yuzeyde GORUNMEZ (§35.14 tek birlesik liste DEGIL).
    expect(screen.queryByText("Tahsilat Bildirimi — v1")).toBeNull();
    expect(screen.queryByTestId("surface-history")).toBeNull();
  });

  it("[2] geçmiş sekmesi AYRI yüzeydir ve güncel kaydı taşımaz", async () => {
    mockSurfaces(CURRENT, HISTORY);
    render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());

    fireEvent.click(screen.getByTestId("tab-history"));
    await waitFor(() => expect(screen.getByTestId("surface-history")).toBeTruthy());
    expect(screen.getByText("Tahsilat Bildirimi — v1")).toBeTruthy();
    expect(screen.queryByText("Tahsilat Bildirimi — v2")).toBeNull();
    expect(screen.queryByTestId("surface-current")).toBeNull();
    expect(screen.getByText(/Hatali kesinti orani/)).toBeTruthy();
  });

  it("[3] iki yüzey AYRI uçlardan çekilir — istemci tarafında birleştirme YOK", async () => {
    mockSurfaces(CURRENT, HISTORY);
    render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());

    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.endsWith("/api/portal/financial-disclosures"))).toBe(true);
    expect(urls.some((u) => u.endsWith("/api/portal/financial-disclosures/history"))).toBe(true);
    expect(urls).toHaveLength(2);
  });

  it("[4] sunum hiçbir finansal DEĞER TÜRETMEZ (toplam/oran/fark hesaplanmaz)", async () => {
    mockSurfaces(CURRENT, HISTORY);
    const { container } = render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());

    const text = container.textContent ?? "";
    // Yalniz projeksiyonun verdigi degerler gorunur — Turkce yazimla (F09 R03 PR-5).
    expect(text).toContain("2.500,75 TRY");
    expect(text).toContain("1.750,50 TRY");
    expect(text).toContain("750,25 TRY");
    // Kanonik ham yazim ekranda kalmaz.
    for (const raw of ["2500.75", "1750.50", "750.25"]) {
      expect(text).not.toContain(raw);
    }
    // Turetilmis hicbir deger YOK: 1750.50+750.25 farki, oran, kalan vb.
    for (const derived of [
      "2500.76", "2.500,76", "70", "%", "1000.00", "1.000,00", "1.000,25",
      "4251.25", "4.251,25", "4901.25", "4.901,25",
    ]) {
      expect(text).not.toContain(derived);
    }
  });

  it.each(["CURRENT", "HISTORY"] as const)(
    "[8] %s yüzeyinde altı canonical satır türü Türkçedir; mali değerler aynen korunur",
    async (surface) => {
      const rows = [
        { type: "CLIENT_PAYABLE", label: "Müvekkile Ödenecek", amount: "600.01", shown: "600,01" },
        { type: "CONTRACTUAL_FEE_WITHHELD", label: "Akdi Ücret Kesintisi", amount: "123.45", shown: "123,45" },
        { type: "FIRM_EXPENSE_REIMBURSEMENT", label: "Büro masraf iadesi", amount: "65.43", shown: "65,43" },
        { type: "CLIENT_EXPENSE_REIMBURSEMENT", label: "Müvekkil masraf iadesi", amount: "54.32", shown: "54,32" },
        { type: "OFFSET_CLIENT_ADVANCE", label: "Müvekkil avans mahsubu", amount: "98.76", shown: "98,76" },
        { type: "OTHER", label: "Diğer dağıtım kalemi", amount: "58.03", shown: "58,03" },
      ];
      const financialProjection = {
        currency: "EUR",
        totalCollected: "1000.00",
        clientNetAmount: "600.01",
        lines: rows.map(({ type, amount }) => ({ type, amount })),
      };
      mockSurfaces(
        { surface: "CURRENT", items: [{ ...CURRENT.items[0], ...financialProjection }] },
        { surface: "HISTORY", items: [{ ...HISTORY.items[0], ...financialProjection }] },
      );
      render(<PortalFinancialDisclosuresPage />);
      await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());
      if (surface === "HISTORY") {
        fireEvent.click(screen.getByTestId("tab-history"));
        await waitFor(() => expect(screen.getByTestId("surface-history")).toBeTruthy());
      }

      const card = screen.getByTestId("disclosure-card");
      const renderedRows = within(card).getAllByRole("listitem");
      expect(renderedRows).toHaveLength(rows.length);
      rows.forEach(({ type, label, shown }, index) => {
        expect(within(renderedRows[index]).getByText(label)).toBeTruthy();
        // F09 R03 PR-5: Türkçe yazım; para birimi kodu sunucudan geldiği gibi (simgeye çevrilmez).
        expect(within(renderedRows[index]).getByText(`${shown} EUR`)).toBeTruthy();
        expect(renderedRows[index].textContent).not.toContain(type);
      });
      expect(within(card).getByText("1.000,00 EUR")).toBeTruthy();
      expect(within(card).getAllByText("600,01 EUR")).toHaveLength(2);
    },
  );

  it("[5] projeksiyonda olmayan/yasak alanlar API sızdırsa bile EKRANA ÇIKMAZ", async () => {
    const leaky = {
      surface: "CURRENT",
      items: [
        {
          ...CURRENT.items[0],
          // Sunucu sozlesmesini ihlal edip sizdirsa bile sayfa bunlari OKUMAZ.
          officeApprovedById: "user-SECRET",
          contentApprovedById: "user-SECRET-2",
          snapshotHash: "a".repeat(64),
          notificationContent: "GIZLI BILDIRIM METNI",
          approvedRecipientEmail: "gizli@example.test",
          providerMessageId: "PROVIDER-MSG-SECRET",
          sendFailureDetail: "mailbox unavailable",
          status: "SEND_PENDING",
        },
      ],
    };
    mockSurfaces(leaky, { surface: "HISTORY", items: [] });
    const { container } = render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());

    const text = container.textContent ?? "";
    for (const secret of [
      "user-SECRET",
      "user-SECRET-2",
      "a".repeat(64),
      "GIZLI BILDIRIM METNI",
      "gizli@example.test",
      "PROVIDER-MSG-SECRET",
      "mailbox unavailable",
      "SEND_PENDING",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("[7] portal navigasyonunda Finansal Bildirimler bağlantısı VARDIR (I06-R01)", () => {
    // I06'da sayfa eklendi fakat layout'ta link YOKTU — muvekkil URL'yi elle yazmadan
    // ulasamiyordu. Bu test o regresyonu kalici olarak kapatir.
    const layout = readFileSync(
      join(process.cwd(), "src/app/portal/layout.tsx"),
      "utf8",
    );
    expect(layout).toContain('href="/portal/financial-disclosures"');
    expect(layout).toContain("Finansal Bildirimler");
  });

  it("[6] boş yüzeyler ayrı ayrı boş-durum gösterir", async () => {
    mockSurfaces({ surface: "CURRENT", items: [] }, { surface: "HISTORY", items: [] });
    render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("empty-state")).toBeTruthy());
    expect(screen.getByText(/Henüz yayınlanmış bir finansal bildirim yok/)).toBeTruthy();

    fireEvent.click(screen.getByTestId("tab-history"));
    await waitFor(() =>
      expect(screen.getByText(/Düzeltme veya geri alma kaydı yok/)).toBeTruthy(),
    );
  });

  // ── F09 R03 PR-5 ─────────────────────────────────────────────────────────────

  it("[9] kartta büro dosya numarası görünür", async () => {
    mockSurfaces(CURRENT, HISTORY);
    render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());
    const card = screen.getByTestId("disclosure-card");
    expect(within(card).getByText(/Büro dosya no: 2026\/F09-PR5-A/)).toBeTruthy();
  });

  it("[10] geri alınmış kayıt: geri alma tarihi + 'Geri alma gerekçesi'; 'Düzeltme gerekçesi' DEĞİL", async () => {
    mockSurfaces(CURRENT, { surface: "HISTORY", items: [REVERSED_ITEM, HISTORY.items[0]] });
    render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());
    fireEvent.click(screen.getByTestId("tab-history"));
    await waitFor(() => expect(screen.getByTestId("surface-history")).toBeTruthy());

    const [reversedCard, correctedCard] = screen.getAllByTestId("disclosure-card");
    expect(within(reversedCard).getByText("Geri Alındı")).toBeTruthy();
    expect(within(reversedCard).getByText(/Geri alma: 09\.08\.2026/)).toBeTruthy();
    expect(within(reversedCard).getByText(/Geri alma gerekçesi: Sentetik geri alma aciklamasi/)).toBeTruthy();
    expect(reversedCard.textContent).not.toContain("Düzeltme gerekçesi");
    // Düzeltilmiş kayıt: etiket değişmez, geri alma satırı yoktur.
    expect(within(correctedCard).getByText(/Düzeltme gerekçesi: Hatali kesinti orani/)).toBeTruthy();
    expect(correctedCard.textContent).not.toContain("Geri alma");
  });

  it("[11] yerine yenisi gelmemiş geri alınmış bildirim Güncel sekmesinde AÇIKLANIR; 'bildirim yok' denmez", async () => {
    mockSurfaces({ surface: "CURRENT", items: [] }, { surface: "HISTORY", items: [REVERSED_ITEM] });
    const { container } = render(<PortalFinancialDisclosuresPage />);
    const notice = await screen.findByTestId("reversed-notice");
    expect(notice.textContent).toContain("2026/F09-PR5-B");
    expect(notice.textContent).toContain("03.08.2026");
    expect(notice.textContent).toContain("09.08.2026");
    expect(notice.textContent).toContain("geri alındı");
    expect(notice.textContent).toContain("Yerine henüz yeni bildirim yayımlanmadı");
    // Açıklama kart DEĞİLDİR: tutar, satır ve gerekçe taşımaz; iki yüzey karışmaz.
    expect(screen.queryByTestId("disclosure-card")).toBeNull();
    expect(screen.queryByTestId("surface-history")).toBeNull();
    for (const leaked of ["2.400,00", "1.600,00", "2400.00", "1600.00", "Sentetik geri alma aciklamasi", "TRY"]) {
      expect(notice.textContent).not.toContain(leaked);
    }
    expect(screen.queryByTestId("empty-state")).toBeNull();
    expect(container.textContent).not.toContain("Henüz yayınlanmış bir finansal bildirim yok");
  });

  it("[12] olumsuz: yerine yenisi yayımlanmış geri alınmış kayıt ve düzeltilmiş kayıt açıklama ÜRETMEZ", async () => {
    mockSurfaces(CURRENT, {
      surface: "HISTORY",
      items: [{ ...REVERSED_ITEM, isCurrentVersion: false }, HISTORY.items[0]],
    });
    render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());
    expect(screen.queryByTestId("reversed-notice")).toBeNull();
    expect(screen.getAllByTestId("disclosure-card")).toHaveLength(1);
  });

  it("[13] olumsuz: işaret alanı eksik / bozuk gelirse açıklama ÜRETİLMEZ (tahmin yok)", async () => {
    const { isCurrentVersion: _omitted, ...withoutFlag } = REVERSED_ITEM;
    mockSurfaces(
      { surface: "CURRENT", items: [] },
      { surface: "HISTORY", items: [withoutFlag, { ...REVERSED_ITEM, disclosureId: "d-rev-2", isCurrentVersion: "true" }] },
    );
    render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("empty-state")).toBeTruthy());
    expect(screen.queryByTestId("reversed-notice")).toBeNull();
  });

  it("[14] başka dosyanın güncel bildirimi varken de geri alınmış bildirimin açıklaması görünür", async () => {
    mockSurfaces(CURRENT, { surface: "HISTORY", items: [REVERSED_ITEM] });
    render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());
    expect(screen.getAllByTestId("reversed-notice")).toHaveLength(1);
    expect(screen.getAllByTestId("disclosure-card")).toHaveLength(1);
    expect(screen.getByText("Tahsilat Bildirimi — v2")).toBeTruthy();
  });

  it("[21] tutarsız okuma: aynı sürüm hem Güncel'de 'Yayınlandı' hem Geçmiş'te geri alınmış gelirse açıklama BASILMAZ", async () => {
    // İki yüzey ayrı isteklerle okunur; geri alma iki yanıt arasında işlenirse aynı sürüm iki
    // listede birden görünür. Aynı sürüm için hem "Yayınlandı" kartı hem "geri alındı" notu basılmaz.
    const publishedTwin = {
      ...REVERSED_ITEM,
      isCurrentEffective: true,
      isReversed: false,
      correctionReason: null,
      remittanceStatus: "PUBLISHED",
      reversedAt: null,
    };
    mockSurfaces(
      { surface: "CURRENT", items: [publishedTwin] },
      { surface: "HISTORY", items: [REVERSED_ITEM, { ...REVERSED_ITEM, disclosureId: "d-rev-9", fileNumber: "2026/F09-PR5-C" }] },
    );
    render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());
    expect(screen.getAllByTestId("disclosure-card")).toHaveLength(1);
    // Çelişen sürümün notu yok; Güncel'de bulunmayan başka geri alınmış sürümün notu DURUR.
    const notices = screen.getAllByTestId("reversed-notice");
    expect(notices).toHaveLength(1);
    expect(notices[0].textContent).toContain("2026/F09-PR5-C");
    expect(notices[0].textContent).not.toContain("2026/F09-PR5-B");
  });

  it.each([
    ["500", { status: 500, body: { statusCode: 500, message: "Internal server error" } }],
    ["403", { status: 403, body: { statusCode: 403, code: "DISCLOSURE_PROJECTION_OUT_OF_SCOPE" } }],
    ["404", { status: 404, body: { statusCode: 404 } }],
    ["503", { status: 503, body: { message: "Hizmet geçici olarak kullanılamıyor" } }],
    ["ağ hatası", new TypeError("Failed to fetch")],
    ["bozuk gövde", "MALFORMED"],
    ["items dizi değil", { status: 200, body: { surface: "CURRENT", items: null } }],
  ] as Array<[string, Reply]>)(
    "[15] Güncel okuma hatası (%s) 'bildirim yok' gibi GÖRÜNMEZ; oturum korunur",
    async (_label, failure) => {
      mockReplies([failure], [{ status: 200, body: HISTORY }]);
      const { container } = render(<PortalFinancialDisclosuresPage />);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("Finansal bildirimler yüklenemedi");
      expect(screen.queryByTestId("empty-state")).toBeNull();
      expect(screen.queryByTestId("disclosure-card")).toBeNull();
      expect(container.textContent).not.toContain("Henüz yayınlanmış bir finansal bildirim yok");
      // Sunucunun hata gövdesi ekrana yazılmaz.
      for (const leaked of ["Internal server error", "DISCLOSURE_PROJECTION_OUT_OF_SCOPE", "Failed to fetch", "Unexpected token"]) {
        expect(container.textContent).not.toContain(leaked);
      }
      // 401 dışındaki hata oturum reddi DEĞİLDİR.
      expect(localStorage.getItem("portal_token")).toBe("t-123");
    },
  );

  it("[16] 'Tekrar dene' okumayı yineler; başarıda kart gelir ve hata bandı kalkar", async () => {
    mockReplies(
      [{ status: 500 }, { status: 200, body: CURRENT }],
      [{ status: 200, body: HISTORY }],
    );
    render(<PortalFinancialDisclosuresPage />);
    await screen.findByRole("alert");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: /Tekrar dene/ }));
    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Tahsilat Bildirimi — v2")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("[17] yalnız Geçmiş okuması hata verirse: Güncel kartları görünür, Geçmiş sekmesi hata gösterir", async () => {
    mockReplies([{ status: 200, body: CURRENT }], [{ status: 500 }]);
    const { container } = render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());
    expect(screen.getByText("Tahsilat Bildirimi — v2")).toBeTruthy();
    // Geçmiş okunamadığı için geri alınmış bildirim olup olmadığı BİLİNMİYOR: Güncel sekmesi bunu söyler.
    expect(screen.getByRole("alert").textContent).toContain("Bildirim geçmişi yüklenemedi");

    fireEvent.click(screen.getByTestId("tab-history"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Bildirim geçmişi yüklenemedi"));
    expect(screen.queryByTestId("empty-state")).toBeNull();
    expect(container.textContent).not.toContain("Düzeltme veya geri alma kaydı yok");
  });

  it("[18] Güncel boş + Geçmiş okunamadı: 'bildirim yok' DENMEZ (geri alınmış bildirim olabilir)", async () => {
    mockReplies([{ status: 200, body: { surface: "CURRENT", items: [] } }], [new TypeError("Failed to fetch")]);
    const { container } = render(<PortalFinancialDisclosuresPage />);
    await screen.findByRole("alert");
    expect(screen.queryByTestId("empty-state")).toBeNull();
    expect(container.textContent).not.toContain("Henüz yayınlanmış bir finansal bildirim yok");
  });

  it("[19] 401 oturum reddidir: işaret silinir, çerçeveye haber verilir, boş durum / hata metni BASILMAZ", async () => {
    const rejected = vi.fn();
    window.addEventListener(PORTAL_SESSION_REJECTED_EVENT, rejected);
    try {
      localStorage.setItem("portal_user", JSON.stringify({ clientName: "Sentetik Müvekkil" }));
      mockReplies([{ status: 401, body: { message: "Geçersiz token" } }], [{ status: 401, body: { message: "Geçersiz token" } }]);
      const { container } = render(<PortalFinancialDisclosuresPage />);
      await waitFor(() => expect(rejected).toHaveBeenCalledTimes(1));
      expect(localStorage.getItem("portal_token")).toBeNull();
      expect(localStorage.getItem("portal_user")).toBeNull();
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(screen.queryByTestId("empty-state")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByTestId("disclosure-card")).toBeNull();
      for (const text of ["Henüz yayınlanmış", "Geçersiz token", "yüklenemedi"]) {
        expect(container.textContent).not.toContain(text);
      }
    } finally {
      window.removeEventListener(PORTAL_SESSION_REJECTED_EVENT, rejected);
    }
  });

  it("[20] tanınmayan satır türü ham kodla GÖSTERİLMEZ; tutarı aynen korunur", async () => {
    mockSurfaces(
      {
        surface: "CURRENT",
        items: [{ ...CURRENT.items[0], lines: [{ type: "YENI_SATIR_TURU", amount: "12.30" }] }],
      },
      { surface: "HISTORY", items: [] },
    );
    const { container } = render(<PortalFinancialDisclosuresPage />);
    await waitFor(() => expect(screen.getByTestId("surface-current")).toBeTruthy());
    expect(container.textContent).not.toContain("YENI_SATIR_TURU");
    const row = within(screen.getByTestId("disclosure-card")).getByRole("listitem");
    expect(within(row).getByText("Diğer dağıtım kalemi")).toBeTruthy();
    expect(within(row).getByText("12,30 TRY")).toBeTruthy();
  });
});
