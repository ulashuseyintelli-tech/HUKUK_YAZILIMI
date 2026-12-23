/**
 * FINAL-R03 K-EK-20 (seçenek 2) — müvekkil kimliği etkin türe göre okunur (saf kural tablosu; DB / ağ yok).
 * Numaralar denetim hanesi kuralını sağlayan üretilmiş değerlerdir (gerçek kişi / kurum verisi değildir).
 */
import { buildClientRemoveSnapshot } from "../client-audit.util";
import { effectiveClientIdentityColumns, effectiveClientIdentityNo } from "../client-effective-identity";

const TCKN = "10000000146";
const VKN = "1234567890";

describe("effectiveClientIdentityNo — tek numara", () => {
  it.each([
    ["şirket: VKN", { type: "COMPANY", tckn: TCKN, vkn: VKN, identityNo: TCKN }, VKN],
    ["kamu: VKN", { type: "PUBLIC", tckn: TCKN, vkn: VKN, identityNo: TCKN }, VKN],
    ["şirket, VKN boş: eski TCKN yerine boş", { type: "COMPANY", tckn: TCKN, vkn: "", identityNo: TCKN }, null],
    ["şirket: yalnız birleşik kolonda kalmış TCKN de gösterilmez", { type: "COMPANY", identityNo: TCKN }, null],
    ["şirket: denetim hanesi tutmayan eski TCKN de kolon eşitliğiyle tanınır", { type: "COMPANY", tckn: "12345678901", identityNo: "12345678901" }, null],
    ["şirket: eski kolondaki VKN gösterilir", { type: "COMPANY", identityNo: VKN }, VKN],
    ["şahıs: TCKN", { type: "PERSON", tckn: TCKN, vkn: VKN, identityNo: VKN }, TCKN],
    ["şahıs (eski tür adı): TCKN", { type: "INDIVIDUAL", tckn: TCKN, vkn: VKN, identityNo: VKN }, TCKN],
    ["şahıs, TCKN yok: kendi vergi numarası", { type: "PERSON", tckn: " ", vkn: VKN, identityNo: null }, VKN],
    ["serbest kimlik (pasaport benzeri)", { type: "PERSON", identityNo: "P7654321" }, "P7654321"],
    ["hiçbiri yok", { type: "PERSON", tckn: null, vkn: undefined, identityNo: "" }, null],
  ])("%s", (_label, client, expected) => {
    expect(effectiveClientIdentityNo(client)).toBe(expected);
  });
});

describe("effectiveClientIdentityColumns — belgeye taşınan iki alan", () => {
  it("yalnız öteki türün dolu numarası bastırılır", () => {
    expect(effectiveClientIdentityColumns({ type: "COMPANY", tckn: TCKN, vkn: VKN })).toEqual({ tckn: null, vkn: VKN });
    expect(effectiveClientIdentityColumns({ type: "COMPANY", tckn: TCKN, vkn: null })).toEqual({ tckn: null, vkn: null });
    expect(effectiveClientIdentityColumns({ type: "PERSON", tckn: TCKN, vkn: VKN })).toEqual({ tckn: TCKN, vkn: null });
  });

  it("türü değişmemiş kaydın serileştirilmiş verisi aynı kalır (üretim kaydı parmak izi değişmez)", () => {
    for (const client of [
      { type: "PERSON", tckn: TCKN, vkn: null },
      { type: "PERSON", tckn: TCKN, vkn: "" },
      { type: "PERSON", tckn: null, vkn: VKN },
      { type: "COMPANY", tckn: null, vkn: VKN },
      { type: "COMPANY", tckn: "", vkn: VKN },
      { type: "PERSON", tckn: undefined, vkn: undefined },
    ]) {
      const { type: _type, ...columns } = client;
      expect(JSON.stringify(effectiveClientIdentityColumns(client))).toBe(JSON.stringify(columns));
    }
  });
});

it("pasifleştirme denetim özeti de etkin türün numarasını (maskeli) taşır", () => {
  expect(buildClientRemoveSnapshot({ type: "COMPANY", tckn: TCKN, vkn: VKN, identityNo: TCKN }).identityMasked).toBe("****7890");
  expect(buildClientRemoveSnapshot({ type: "PERSON", tckn: TCKN, identityNo: TCKN }).identityMasked).toBe("****0146");
});
