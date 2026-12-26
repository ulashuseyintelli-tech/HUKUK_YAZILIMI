/** R06 / S31 — vekâlet penceresindeki "Azil belgesi al" bölümü. */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildApiHttpError } from "@/lib/api-error";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

import { api } from "@/lib/api";
import { PoaDismissalDocuments } from "@/components/client/PoaDismissalDocuments";

const get = vi.mocked(api.get);
const post = vi.mocked(api.post);
const row = { id: "k1", receivedAt: "2026-05-05T09:00:00.000Z", notaryName: "Sentetik 1. Noterliği", noticeDate: "2026-05-04", journalNo: "77", fileName: "azil.pdf" };

async function open() {
  render(<PoaDismissalDocuments poaId="poa-1" />);
  expect(get).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Azil belgesi al" })); });
}
const pick = () => fireEvent.change(screen.getByLabelText(/Belge/), { target: { files: [new File(["x"], "azil.pdf", { type: "application/pdf" })] } });
const send = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: "İncelemeye al" })); });

describe("Azil belgesi al", () => {
  beforeEach(() => { vi.clearAllMocks(); get.mockResolvedValue({ data: [] }); });

  it("durumun değişmeyeceğini yazar; belge seçilmeden gönderilemez; yalnız dolu alanlar gider ve liste yenilenir", async () => {
    await open();
    expect(screen.getByText(/Vekâletin durumu ve bitiş tarihi değişmez/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "İncelemeye al" })).toBeDisabled();
    pick();
    fireEvent.change(screen.getByLabelText("Yevmiye no"), { target: { value: " 77 " } });
    post.mockResolvedValue({ data: { message: "Azil belgesi incelemeye alındı. Vekâletin durumu değişmedi." } });
    get.mockResolvedValue({ data: [row] });
    await send();
    const [url, body] = post.mock.calls[0] as [string, FormData];
    expect(url).toBe("/poa/poa-1/dismissal-documents");
    expect([...body.keys()]).toEqual(["file", "journalNo"]);
    expect(body.get("journalNo")).toBe("77");
    expect(screen.getByRole("status")).toHaveTextContent("incelemeye alındı");
    expect(screen.getByRole("listitem")).toHaveTextContent(/Sentetik 1\. Noterliği.*yevmiye 77/);
  });

  it("sunucu reddinin nedeni yazılır; seçilen belge ve bilgiler kaybolmaz", async () => {
    await open();
    pick();
    fireEvent.change(screen.getByLabelText("Noter"), { target: { value: "Sentetik" } });
    post.mockRejectedValue(buildApiHttpError({ message: "Azil belgesini incelemeye alma yetkiniz yok." }, 403));
    await send();
    expect(screen.getByRole("alert")).toHaveTextContent("yetkiniz yok");
    expect(screen.getByLabelText("Noter")).toHaveValue("Sentetik");
    expect(screen.getByRole("button", { name: "İncelemeye al" })).toBeEnabled();
  });

  it("belgeler okunamazsa boş liste gibi görünmez", async () => {
    get.mockRejectedValue(new Error("x"));
    await open();
    expect(screen.getByRole("alert")).toBeTruthy();
  });
});
