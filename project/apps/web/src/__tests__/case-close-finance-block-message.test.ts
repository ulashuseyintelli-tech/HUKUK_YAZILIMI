import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";

/** Soru 49-A: dosya kapatılamıyorsa kullanıcı nedenini okur; genel "güncellenemedi" yazısı nedenin yerini almaz. */
const NEDENLER = [
  "Dosya kapatılamaz: bir tahsilatın iptali onay bekliyor; iptal kesinleşirse borç yeniden doğar. Önce iptal talebini sonuçlandırın.",
  "Dosya kapatılamaz: mahsubu bekleyen tahsilat var. Önce tahsilatın mahsubunu tamamlayın ya da tahsilatı iptal edin.",
  "Dosya kapatılamaz: bakiye açıklanamıyor. Dosyada mahsup kaydı olmayan eski tahsilat var; hesap ve borç belgeleri bu tahsilat deftere işlenene kadar durdu.",
  "Dosya kapatılamaz: bakiye açıklanamıyor; tahsilatların mahsubu alacak kalemleriyle ya da faiz hesabıyla uyuşmuyor. Önce Hesap Özeti ve Ödemeler bölümünden kayıtları düzeltin.",
  "Dosya kapatılamaz: bakiye denetimi zamanında tamamlanamadı. Bu ileti kayıtlarda hata bulunduğu anlamına gelmez; biraz sonra yeniden deneyin, sürerse sistem yöneticinize başvurun.",
];

describe("dosya kapatma engelinin ekrandaki nedeni", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(NEDENLER)("%s", async (message) => {
    const body = { statusCode: 409, code: "CASE_CLOSE_FINANCE_BLOCKED", message };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 409, statusText: "Conflict", headers: new Headers({ "content-type": "application/json" }), json: async () => body, text: async () => JSON.stringify(body) }));
    const error = await api.changeCaseStatus("c1", "HITAM", "Kapanış").catch((e: unknown) => e);
    expect(toActionErrorMessage(error, "Statü güncellenemedi")).toBe(message);
  });

  it.each(["cases/page.tsx", "cases/[id]/page.tsx", "cases/[id]/edit/page.tsx"])("%s kapatma hatasını bu işlevle yazar", (file) => {
    const source = readFileSync(`src/app/(dashboard)/${file}`, "utf8");
    expect(source).toContain("changeCaseStatus");
    expect(source).toMatch(/toActionErrorMessage\(/);
  });
});
