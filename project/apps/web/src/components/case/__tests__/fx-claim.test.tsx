/** K-20: döviz talep biçimi seçilmeden varsayılan yazılmaz; eski kayıt "belirlenmedi" görünür; aynen ödeme uyarı verir. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { FxClaimCard } from "../FxClaimCard";
import { EMPTY_FX_CLAIM, fxClaimGap, fxClaimPayload } from "@/lib/fx-claim";
import { apiClient } from "@/lib/api/client";
import { api } from "@/lib/api";
import { faizTuruKatalogu } from "@/test-utils/faiz-turu-katalogu";

vi.mock("@/lib/api/client", () => ({ apiClient: { get: vi.fn() } }));
vi.mock("@/lib/api", () => ({ api: { updateCase: vi.fn() } }));

describe("döviz talebi", () => {
  beforeEach(() => {
    vi.mocked(apiClient.get).mockResolvedValue({ data: faizTuruKatalogu } as never);
    vi.mocked(api.updateCase).mockReset().mockResolvedValue({} as never);
  });

  it("Türk Lirası dosyada görünmez", () => {
    const { container } = render(<FxClaimCard caseId="c" currency="TRY" record={{}} onSaved={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("alan eklenmeden önce açılmış dosyada bütün alanlar belirlenmedi görünür ve TL karşılığı uyarısı verilir", async () => {
    render(<FxClaimCard caseId="c" currency="USD" record={{ fxClaimForm: null }} onSaved={vi.fn()} />);
    expect(screen.getAllByText("belirlenmedi")).toHaveLength(5);
    expect(await screen.findByText(/Türk Lirası karşılığı yazılmazsa takip iptal edilebilir/)).toBeInTheDocument();
  });

  it("aynen ödeme seçilince takip iptali riski uyarısı çıkar; kayıt yalnız yazılanı gönderir", async () => {
    const onSaved = vi.fn();
    render(<FxClaimCard caseId="c1" currency="USD" record={{}} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole("button", { name: "Düzenle" }));
    const bicim = screen.getByLabelText(/Döviz talep biçimi/);
    expect(bicim).toHaveValue("");
    expect(screen.getByLabelText("Kur günü")).toHaveValue("");
    await within(bicim).findByRole("option", { name: "Aynen (döviz olarak) ödeme" });

    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(screen.getByRole("alert")).toHaveTextContent("döviz talep biçimini seçin");
    expect(api.updateCase).not.toHaveBeenCalled();

    fireEvent.change(bicim, { target: { value: "AYNEN_ODEME" } });
    expect(screen.getByTestId("doviz-talep-uyarisi")).toHaveTextContent("Takip iptali riski");
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateCase).toHaveBeenCalledWith("c1", {
      fxClaimForm: "AYNEN_ODEME", exchangeDate: null, fxRateType: null, fxRate: null, fxRateSource: null, fxTlEquivalent: null,
    });
  });

  it("yeni dosyada boş alan gönderilmez; eksik kur günü ve kaynak söylenir", () => {
    expect(Object.values(fxClaimPayload(EMPTY_FX_CLAIM)).every((v) => v === undefined)).toBe(true);
    expect(fxClaimGap({ ...EMPTY_FX_CLAIM, fxClaimForm: "VADE_KURU" })).toContain("vade gününü");
    expect(fxClaimGap({ ...EMPTY_FX_CLAIM, fxClaimForm: "FIILI_ODEME_KURU", fxTlEquivalent: "10" })).toContain("hangi güne");
    expect(fxClaimGap({ ...EMPTY_FX_CLAIM, fxClaimForm: "FIILI_ODEME_KURU" })).toBeNull();
  });
});
