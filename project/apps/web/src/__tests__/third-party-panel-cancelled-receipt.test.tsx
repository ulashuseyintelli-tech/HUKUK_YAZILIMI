import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThirdPartyPanel } from "@/components/debtor/ThirdPartyPanel";

/**
 * İptal edilmiş dış dosya makbuzu aynı bilgiyle yeniden girilince sunucunun açık reddi ekranda görünür; pencere "kaydedildi" gibi
 * kapanmaz. Gerçek istemci kullanılır; yalnız ağ yanıtı sahtedir.
 */
const MESSAGE = "Bu tahsilat bu dosyaya daha önce girilmiş ve iptal edilmiş; yeniden kaydedilmedi.";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let alertSpy: ReturnType<typeof vi.spyOn>;
let posts: string[];

beforeEach(() => {
  posts = [];
  alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (init?.method === "POST") {
      posts.push(url);
      return json(409, { statusCode: 409, code: "EXTERNAL_RECEIPT_CANCELLED", message: MESSAGE });
    }
    if (url.includes("/external-cases")) {
      return json(200, [{
        id: "ec-1", externalOffice: "Sentetik Dış İcra", externalCaseNo: "2026/100", counterpartyName: "Sentetik karşı taraf", claimAmount: 1000, claimCurrency: "TRY",
        attachmentStatus: "HACIZ_KONDU", receivedAmount: 0, allowedManualTransitions: [], canManualClose: false,
      }]);
    }
    return json(200, []);
  }));
});
afterEach(() => vi.unstubAllGlobals());

it("iptal edilmiş makbuzun reddi ekranda gösterilir, pencere açık kalır", async () => {
  render(<ThirdPartyPanel caseDebtorId="cd-1" debtorName="Sentetik Borçlu" />);
  fireEvent.click(await screen.findByRole("button", { name: /Borçlunun Dosyaları/ }));
  fireEvent.click(await screen.findByRole("button", { name: /Tahsilat Ekle/ }));
  fireEvent.change(await screen.findByPlaceholderText("0.00"), { target: { value: "300" } });
  fireEvent.submit(screen.getByPlaceholderText("0.00").closest("form")!);
  await waitFor(() => expect(alertSpy).toHaveBeenCalledWith(MESSAGE));
  expect(posts.filter((url) => url.includes("/external-cases/ec-1/collection"))).toHaveLength(1);
  expect(screen.getByPlaceholderText("0.00")).toBeInTheDocument();
});
