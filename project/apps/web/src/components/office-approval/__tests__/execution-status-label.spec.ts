import { describe, expect, it } from "vitest";
import { executionStatusLabel } from "../labels";

/** F07 K2 — Onay Kutusu ayrıntısında yürütme durumu: gerekçeyle kapatılan masraf gönderimi "kayıt değişmiş" görünmez. */
describe("Yürütme durumu etiketi", () => {
  it("kapatılmış masraf gönderimini kendi adıyla, öteki işlemleri bugünkü adıyla yazar", () => {
    expect(executionStatusLabel("STALE", "EXPENSE_REQUEST_SEND")).toBe("Kapatıldı (sonuç belirsiz)");
    expect(executionStatusLabel("STALE", "FINANCIAL_CASE_CLOSE")).toBe("Yürütülemedi (kayıt değişmiş)");
    expect(executionStatusLabel("SUCCEEDED", "EXPENSE_REQUEST_SEND")).toBe("Yürütüldü");
    expect(executionStatusLabel("TANIMSIZ", "EXPENSE_REQUEST_SEND")).toBe("Tanımsız yürütme durumu");
  });
});
