// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as AdmZip from "adm-zip";
import * as ExcelJS from "exceljs";
import * as request from "supertest";
import { ScopeWorld, buildScopeApp, createScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { sentetikOranSatirlari, sentetikOranSil } from "../../../../test/sentetik-oran-satirlari";
import { maskIdentity } from "../../../common/pii-mask.util";
import { AuditModule } from "../../audit/audit.module";
import { ExportImportModule } from "../../export-import/export-import.module";
import { TemplateEngineModule } from "../../template-engine/template-engine.module";
import { extractPdfText, stripWhitespace } from "../../template-engine/__tests__/pdf-text-extract";
import { ClientModule } from "../client.module";

// Soru 6-A: bu dosyanın konusu faiz oranı değildir; oran doğrulanmış sayılır. Kapalı durum: interest-rate-unverified spec'i.
jest.mock('../../template-engine/verified-interest-rate', () => ({ verifiedInterestRate: async () => 24 }));

/**
 * FINAL-R03 K-EK-20 (seçenek 2) — müvekkil türü değişince eski kimlik numarası kolonda KALIR; belge, dışa aktarma ve
 * birleşik kimlik kaydın ETKİN türüne göre okunur (gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir).
 *
 * Kabul: "Tür değişmiş kayıtta belge, dışa aktarma ve birleşik kimlik VKN gösterir." Dayanak bulgular: P2-01 (yalnız tür
 * değişince birleşik kimlik eski TCKN'de kalıyor), P2-02 (şirkette VKN boşaltılınca eski TCKN'ye düşüyor), P2-04
 * (belge ve dışa aktarma TCKN kolonunu türe bakmadan okuyor).
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("K-EK-20 client identity acceptance requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const nineDigits = (lead: string) => lead + String(Math.floor(Math.random() * 1e8)).padStart(8, "0");
/** Denetim hanesi kuralını sağlayan ÜRETİLMİŞ numaralar (gerçek kişi / kurum verisi değildir). */
function syntheticTckn(first9: string): string {
  const d = first9.split("").map(Number);
  const d10 = ((((d[0] + d[2] + d[4] + d[6] + d[8]) * 7 - (d[1] + d[3] + d[5] + d[7])) % 10) + 10) % 10;
  return first9 + String(d10) + String((d.reduce((a, b) => a + b, 0) + d10) % 10);
}
function syntheticVkn(first9: string): string {
  let sum = 0;
  first9.split("").forEach((digit, i) => {
    const tmp = (Number(digit) + 9 - i) % 10;
    sum = (sum + (tmp === 9 ? tmp : (tmp * Math.pow(2, 9 - i)) % 9)) % 10;
  });
  return first9 + String(sum === 0 ? 0 : 10 - sum);
}

describeDb("FINAL-R03 K-EK-20 — müvekkil kimliği etkin türe göre okunur (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(240_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let clientId: string;
  let tckn: string;
  let vkn: string;

  const COMPANY_NAME = "Sentetik Ticaret";
  type Identity = { type: "PERSON" | "INDIVIDUAL" | "COMPANY" | "PUBLIC"; tckn?: string | null; vkn?: string | null; identityNo?: string | null };

  const call = (method: "get" | "put", path: string) => request(app.getHttpServer())[method](path).set("x-test-user-id", w.u.link);
  const bytes = async (path: string): Promise<Buffer> => {
    const res = await call("get", path)
      .buffer(true)
      .parse((r, done) => {
        const chunks: Buffer[] = [];
        r.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        r.on("end", () => done(null, Buffer.concat(chunks)));
      });
    const failure = res.status === 200 ? undefined : (res.body as Buffer).toString("utf8");
    expect({ path, status: res.status, failure }).toEqual({ path, status: 200, failure: undefined });
    return res.body as Buffer;
  };
  const json = async (path: string) => {
    const res = await call("get", path);
    expect({ path, status: res.status }).toEqual({ path, status: 200 });
    return res.body;
  };

  async function seed(identity: Identity): Promise<void> {
    const corporate = identity.type === "COMPANY" || identity.type === "PUBLIC";
    clientId = (
      await db.client.create({
        data: {
          tenantId: w.tA,
          name: corporate ? COMPANY_NAME : "Sentetik Müvekkil",
          displayName: corporate ? COMPANY_NAME : "Sentetik Müvekkil",
          ...(corporate ? { companyName: COMPANY_NAME } : { firstName: "Sentetik", lastName: "Müvekkil" }),
          // İletişim bilgisi dolu: güncelleme sonrası iletişim takip görevi doğmaz (bu testin konusu değil).
          email: "sentetik@example.test",
          phone: "+905550000000",
          contacts: { create: [{ type: "EMAIL", value: "sentetik@example.test" }, { type: "MOBILE", value: "+905550000000" }] },
          ...identity,
        },
      })
    ).id;
    await db.caseClient.create({ data: { caseId: w.c.c4, clientId } });
  }
  const row = () => db.client.findUniqueOrThrow({ where: { id: clientId } });
  async function update(body: object): Promise<void> {
    const { version } = await row();
    const res = await call("put", `/clients/${clientId}`).send({ ...body, expectedVersion: version });
    expect([res.status, res.body.message]).toEqual([200, undefined]);
  }

  /** Birleşik kimliği gösteren okumalar: müvekkil listesi, müvekkil ayrıntısı, Excel ve PDF listesi (hepsi maskeli). */
  async function unified(): Promise<Record<string, string>> {
    const list = (await json("/clients")).data as Array<{ id: string; identityNo: string | null }>;
    const detail = (await json(`/clients/${clientId}`)).data as { identityNo: string | null };
    const book = new ExcelJS.Workbook();
    await book.xlsx.load((await bytes("/export-import/clients/excel")) as never);
    const pdf = extractPdfText(await bytes("/export-import/clients/pdf")).text;
    return {
      liste: list.find((client) => client.id === clientId)?.identityNo || "-",
      ayrinti: detail.identityNo || "-",
      excel: String(book.worksheets[0].getRow(2).getCell(3).value || "-"),
      pdf: /TCKN\/VKN:(.*?)Tel:/.exec(stripWhitespace(pdf))?.[1] ?? "PDF satırı bulunamadı",
    };
  }
  const everywhere = (value: string) => ({ liste: value, ayrinti: value, excel: value, pdf: value });

  /** Alacaklının numarasını taşıyan belgeler: takip talebi (metin, Word, PDF, XML, UDF) ve karşılıksız çek şikâyeti. */
  async function documents(): Promise<Record<string, string>> {
    const base = `/template-engine/case/${w.c.c4}`;
    const docx = new AdmZip(await bytes(`${base}/word?type=takip-talebi`)).getEntry("word/document.xml")!.getData().toString("utf8");
    return {
      metin: (await json(`/template-engine/takip-talebi/case/${w.c.c4}`)).content,
      word: Array.from(docx.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g), (match) => match[1]).join(""),
      pdf: extractPdfText(await bytes(`${base}/pdf?type=takip-talebi`)).text,
      xml: (await bytes(`${base}/xml?type=takip-talebi`)).toString("utf8"),
      udf: JSON.stringify(await json(`${base}/udf?type=takip-talebi`)),
      sikayet: (await json(`/template-engine/karsiliksiz-cek/case/${w.c.c4}`)).content,
    };
  }
  async function expectDocuments(shown: string | null, hidden: string[]): Promise<Record<string, string>> {
    const docs = await documents();
    for (const [name, text] of Object.entries(docs)) {
      if (shown) expect({ name, shown: text.includes(shown) }).toEqual({ name, shown: true });
      for (const value of hidden) expect({ name, hidden: text.includes(value) }).toEqual({ name, hidden: false });
    }
    return docs;
  }

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, ClientModule, ExportImportModule, TemplateEngineModule]);
    app.useLogger(false);
  });
  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
  });

  beforeEach(async () => {
    w = await createScopeWorld(db, "kek20");
    await sentetikOranSatirlari(db, w.tA); // belge, takip gününün oranı olmadan üretilmez
    tckn = syntheticTckn(nineDigits("1"));
    vkn = syntheticVkn(nineDigits("2"));
    await db.lawyer.update({ where: { id: w.lawyer.link }, data: { lawyerRank: "PARTNER" } });
    // Çek dosyasında faiz türü açıkça seçilir. Ticari faizin UYAP kodu doğrulanana kadar belge durduğundan (soru 22-A) seçilen tür yasaldır.
    await db.case.update({ where: { id: w.c.c4 }, data: { type: "CHECK", principalAmount: 1000, currency: "TRY", interestType: "YASAL", metadata: { interestTypeSource: "REQUEST_EXPLICIT" } } });
    // Resmî çıktı etkin borçlu ister.
    const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: "COMPANY", name: "Sentetik Borçlu" } });
    await db.caseDebtor.create({ data: { caseId: w.c.c4, debtorId: debtor.id, role: "ASIL_BORCLU" } });
    await db.caseInstrument.create({
      data: { tenantId: w.tA, caseId: w.c.c4, instrumentType: "CEK", serialNo: "SNT-1", amount: 1000, issueDate: new Date("2026-02-01") },
    });
  });
  afterEach(async () => {
    await w.cleanup(async (tenants) => {
      await sentetikOranSil(db, tenants);
      for (const tenantId of tenants) {
        await db.caseInstrument.deleteMany({ where: { tenantId } });
        await db.caseDebtor.deleteMany({ where: { case: { tenantId } } });
        await db.debtor.deleteMany({ where: { tenantId } });
        await db.caseClient.deleteMany({ where: { case: { tenantId } } });
        await db.client.deleteMany({ where: { tenantId } });
      }
    });
  });

  describe("şahıs → şirket / kamu", () => {
    it.each(["COMPANY", "PUBLIC"] as const)("%s: VKN aynı istekte girilir → bütün okumalar VKN gösterir; eski TCKN kolonda kalır", async (type) => {
      await seed({ type: "PERSON", tckn, identityNo: tckn });
      await update({ type, companyName: COMPANY_NAME, vkn });

      expect(await row()).toMatchObject({ type, tckn, vkn, identityNo: vkn });
      expect(await unified()).toEqual(everywhere(maskIdentity(vkn)));
      const docs = await expectDocuments(vkn, [tckn]);
      expect(docs.word).toContain(`${COMPANY_NAME} (Vergi Numarası: ${vkn})`);
      expect(docs.sikayet).toContain(`${COMPANY_NAME} (VKN: ${vkn})`);
      expect(docs.xml).toContain(`<IdentityNo></IdentityNo>\n      <TaxNo>${vkn}</TaxNo>`);
    });

    it("VKN kayıtta zaten varken yalnız tür değişir (P2-01) → birleşik kimlik VKN'ye geçer", async () => {
      await seed({ type: "INDIVIDUAL", tckn, vkn, identityNo: tckn });
      await update({ type: "COMPANY", companyName: COMPANY_NAME });

      expect(await row()).toMatchObject({ type: "COMPANY", tckn, vkn, identityNo: vkn });
      expect(await unified()).toEqual(everywhere(maskIdentity(vkn)));
      await expectDocuments(vkn, [tckn]);
    });

    it("NAFAKA takip talebi metni de şirketin VKN'sini yazar (bu şablonda vergi numarası satırı yoktu)", async () => {
      const { tenantId } = await db.case.update({ where: { id: w.c.c4 }, data: { type: "GENERAL_EXECUTION", subCategory: "NAFAKA" } });
      // Nafaka takip talebi ilam bilgisi olmadan üretilmez (YR-1)
      await db.caseJudgment.create({
        data: { tenantId, caseId: w.c.c4, courtName: "Sentetik Aile Mahkemesi", caseNo: "2025/1", decisionNo: "2025/2", decisionDate: new Date("2025-12-01") },
      });
      await seed({ type: "PERSON", tckn, identityNo: tckn });
      await update({ type: "COMPANY", companyName: COMPANY_NAME, vkn });

      const { templateCode, content } = await json(`/template-engine/takip-talebi/case/${w.c.c4}`);
      expect(templateCode).toBe("ORNEK_1_NAFAKA");
      expect(content).toContain(`${COMPANY_NAME} (Vergi No:${vkn})`);
      expect(content).not.toContain(tckn);
    });

    it("KIRA takip talebi kira bilgisi kaydedilemediğinden üretilmez (YR-1b); eski kimlik yanıtta görünmez", async () => {
      await db.case.update({ where: { id: w.c.c4 }, data: { type: "GENERAL_EXECUTION", subCategory: "KIRA" } });
      await seed({ type: "PERSON", tckn, identityNo: tckn });
      await update({ type: "COMPANY", companyName: COMPANY_NAME, vkn });

      const res = await call("get", `/template-engine/takip-talebi/case/${w.c.c4}`);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("KIRA_BILGISI_EKSIK");
      expect(JSON.stringify(res.body)).not.toContain(tckn);
    });

    it("VKN girilmeden tür değişir → alan boş kalır; gerçek kişinin TCKN'si şirket kimliği yerine yazılmaz", async () => {
      await seed({ type: "PERSON", tckn, identityNo: tckn });
      await update({ type: "COMPANY", companyName: COMPANY_NAME });

      expect(await row()).toMatchObject({ type: "COMPANY", tckn, vkn: null, identityNo: "" });
      expect(await unified()).toEqual(everywhere("-"));
      const docs = await expectDocuments(null, [tckn]);
      // Adın ardından kimlik parantezi hiç açılmaz.
      for (const text of [docs.metin, docs.word, docs.sikayet]) expect(text).not.toContain(`${COMPANY_NAME} (`);
    });

    it("şirketin VKN'si boşaltılırsa (P2-02) ekranda görünmeyen eski TCKN'ye düşülmez", async () => {
      await seed({ type: "COMPANY", tckn, vkn, identityNo: vkn });
      await update({ vkn: "" });

      expect(await row()).toMatchObject({ tckn, vkn: "", identityNo: "" });
      expect(await unified()).toEqual(everywhere("-"));
      await expectDocuments(null, [tckn, vkn]);
    });

    it("denetim izi tür ve birleşik kimlik değişimini taşır; ham numara yazılmaz", async () => {
      await seed({ type: "INDIVIDUAL", tckn, vkn, identityNo: tckn });
      await update({ type: "COMPANY", companyName: COMPANY_NAME });

      const audits = JSON.stringify(await db.auditLog.findMany({ where: { tenantId: w.tA, entityId: clientId } }));
      expect(audits).toContain("identityNo");
      expect(audits).toContain("COMPANY");
      expect(audits).not.toContain(tckn);
      expect(audits).not.toContain(vkn);
    });
  });

  describe("kararın öncesinde tür değiştirmiş (bayat) kayıt", () => {
    it("birleşik kimliği TCKN'de kalmış şirket: okumalar VKN gösterir, satır toplu ya da sessiz onarılmaz", async () => {
      await seed({ type: "COMPANY", tckn, vkn, identityNo: tckn });
      const before = await row();
      expect(await unified()).toEqual(everywhere(maskIdentity(vkn)));
      await expectDocuments(vkn, [tckn]);
      expect(await row()).toEqual(before);
    });

    it("TCKN yalnız eski birleşik kimlik kolonunda duruyorsa şirket kaydında o da gösterilmez", async () => {
      await seed({ type: "COMPANY", tckn: null, vkn: null, identityNo: tckn });
      const before = await row();
      expect(await unified()).toEqual(everywhere("-"));
      expect(await row()).toEqual(before);
    });
  });

  it("şirket → şahıs: belge ve birleşik kimlik TCKN gösterir; eski VKN kolonda kalır ama yazılmaz", async () => {
    await seed({ type: "COMPANY", vkn, identityNo: vkn });
    await update({ type: "PERSON", firstName: "Sentetik", lastName: "Müvekkil", tckn });

    expect(await row()).toMatchObject({ type: "PERSON", tckn, vkn, identityNo: tckn });
    expect(await unified()).toEqual(everywhere(maskIdentity(tckn)));
    const docs = await expectDocuments(tckn, [vkn]);
    expect(docs.word).toContain(`Sentetik Müvekkil (T.C. Kimlik No: ${tckn})`);
    expect(docs.sikayet).toContain(`Sentetik Müvekkil (TCKN: ${tckn})`);
  });

  it("yeni kayıt da aynı kurala uyar: iki numara gönderilen şirketin birleşik kimliği VKN'dir; TCKN tek başına şirket kimliği olmaz", async () => {
    const create = async (identity: object) => {
      const res = await request(app.getHttpServer())
        .post("/clients")
        .set("x-test-user-id", w.u.link)
        .send({ type: "COMPANY", companyName: COMPANY_NAME, phone: "+905550000000", email: "sentetik@example.test", ...identity });
      expect([res.status, res.body.message]).toEqual([201, undefined]);
      return db.client.findFirstOrThrow({ where: { tenantId: w.tA, ...identity }, select: { tckn: true, vkn: true, identityNo: true } });
    };
    expect(await create({ tckn, vkn })).toEqual({ tckn, vkn, identityNo: vkn });
    const otherTckn = syntheticTckn(nineDigits("3"));
    expect(await create({ tckn: otherTckn })).toEqual({ tckn: otherTckn, vkn: null, identityNo: null });
  });

  describe("karşı örnek — türü değişmemiş kayıtta çıktı aynı kalır", () => {
    it.each([
      ["şahıs, yalnız TCKN", "PERSON", true, false],
      ["şirket, yalnız VKN", "COMPANY", false, true],
      ["şahıs, yalnız VKN (kendi vergi numarası)", "PERSON", false, true],
    ] as const)("%s", async (_label, type, hasTckn, hasVkn) => {
      const shown = hasTckn ? tckn : vkn;
      await seed({ type, tckn: hasTckn ? tckn : null, vkn: hasVkn ? vkn : null, identityNo: shown });
      expect(await unified()).toEqual(everywhere(maskIdentity(shown)));
      await expectDocuments(shown, [hasTckn ? vkn : tckn]);
    });

    it("serbest birleşik kimlik (pasaport benzeri) tür değişse de silinmez", async () => {
      await seed({ type: "PERSON", identityNo: "P7654321" });
      await update({ type: "COMPANY", companyName: COMPANY_NAME });
      expect(await row()).toMatchObject({ type: "COMPANY", tckn: null, vkn: null, identityNo: "P7654321" });
    });
  });
});
