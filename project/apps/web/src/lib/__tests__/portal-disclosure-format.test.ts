import { describe, it, expect } from "vitest";
import {
  formatPortalDisclosureAmount,
  portalDisclosureLineLabel,
  PORTAL_DISCLOSURE_LINE_FALLBACK_LABEL,
} from "@/lib/portal-disclosure-format";

/**
 * F09 R03 PR-5 — portal bildirim kartı tutar yazımı. Yeniden hesap YOK: yalnız kanonik dizgenin
 * Türkçe yazımı. Sayıya çevirme kullanılmadığı büyük tutarla kanıtlanır.
 */
describe("formatPortalDisclosureAmount — Türkçe yazım, yeniden hesap yok", () => {
  it.each([
    ["0.00", "0,00"],
    ["0.05", "0,05"],
    ["999.99", "999,99"],
    ["1000.00", "1.000,00"],
    ["2500.75", "2.500,75"],
    ["1234567.05", "1.234.567,05"],
    ["-1750.50", "-1.750,50"],
    ["-0.01", "-0,01"],
    ["100000.10", "100.000,10"],
  ])("%s -> %s", (input, expected) => {
    expect(formatPortalDisclosureAmount(input)).toBe(expected);
  });

  it("kayan nokta kullanılmaz: sayı tipinin taşıyamayacağı tutar basamak kaybetmez", () => {
    // Number("9007199254740993.99") son basamakları kaybeder; dizge işlemi kaybetmez.
    expect(formatPortalDisclosureAmount("9007199254740993.99")).toBe("9.007.199.254.740.993,99");
    expect(formatPortalDisclosureAmount("123456789012345678901234.56")).toBe(
      "123.456.789.012.345.678.901.234,56",
    );
  });

  it("yuvarlama yapılmaz: son kuruş aynen korunur", () => {
    expect(formatPortalDisclosureAmount("0.29")).toBe("0,29");
    expect(formatPortalDisclosureAmount("1.15")).toBe("1,15");
    expect(formatPortalDisclosureAmount("8.35")).toBe("8,35");
  });

  it.each(["", "abc", "1000", "1000.5", "1000.555", "1,000.00", "1e3", " 10.00", "10.00 ", "+10.00", ".50", "NaN"])(
    "kanonik biçime uymayan değer (%j) DEĞİŞTİRİLMEDEN döner",
    (input) => {
      expect(formatPortalDisclosureAmount(input)).toBe(input);
    },
  );

  it("dizge olmayan girdi hata fırlatmaz ve sıfır / tutar uydurmaz", () => {
    expect(formatPortalDisclosureAmount(null as never)).toBe("");
    expect(formatPortalDisclosureAmount(undefined as never)).toBe("");
  });
});

describe("portalDisclosureLineLabel — ham kod göstermeyen geri düşüş", () => {
  it("tanınan tür kendi etiketini verir", () => {
    expect(portalDisclosureLineLabel("CLIENT_PAYABLE")).toBe("Müvekkile Ödenecek");
  });

  it.each(["YENI_SATIR_TURU", "HELD_PENDING_DISTRIBUTION", "", "constructor", "toString", null, undefined, 7])(
    "tanınmayan tür (%j) nötr etikete düşer ve girdiyi içermez",
    (input) => {
      const label = portalDisclosureLineLabel(input);
      expect(label).toBe(PORTAL_DISCLOSURE_LINE_FALLBACK_LABEL);
      if (typeof input === "string" && input.length > 0) expect(label).not.toContain(input);
    },
  );
});
