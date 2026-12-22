import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  PORTAL_CASE_CLOSED_LABEL,
  PORTAL_CASE_STATUS_LABELS,
  PORTAL_CASE_STATUS_UNKNOWN_LABEL,
  PORTAL_WORKFLOW_STAGE_LABELS,
  PORTAL_WORKFLOW_STAGE_UNKNOWN_LABEL,
  portalCaseStatusLabel,
  portalCaseStatusTone,
  portalWorkflowStageLabel,
} from "@/lib/portal-case-labels";
import { PORTAL_DISCLOSURE_LINE_LABELS } from "@/lib/portal-disclosure-format";

/**
 * F09 R03 PR-5 (tercih 14, zorunlu test 8) — portal sözlüklerinin ENUM EKSİKSİZLİĞİ.
 *
 * Enum kaynağı `apps/api/prisma/schema.prisma` dosyasıdır (web paketi Prisma istemcisi taşımaz;
 * `packages/types` içindeki aşama listesi bayattır). Bu test `apps/web` dışındaki bir depo
 * dosyasını okuyan İLK web testidir: şema dosyası taşınır ya da enum bloğu bulunamazsa test
 * sessizce geçmez, KIRILIR. Başka bir iş `LegalCaseStatus` / `WorkflowStage` /
 * `CollectionDispositionLineType` enum'una değer eklerse bu test bilerek kırmızı olur: portal
 * sözlüğü güncellenmeden yeni değer müvekkile ham kod olarak görünmemelidir.
 */
const SCHEMA_PATH = resolve(__dirname, "../../../../api/prisma/schema.prisma");

function readEnum(name: string): string[] {
  const schema = readFileSync(SCHEMA_PATH, "utf8");
  const blocks = [...schema.matchAll(new RegExp(`^enum\\s+${name}\\s*\\{([^}]*)\\}`, "gm"))];
  if (blocks.length !== 1) {
    throw new Error(`schema.prisma içinde tam bir "enum ${name}" bloğu bekleniyordu; bulunan: ${blocks.length}`);
  }
  return blocks[0][1]
    .split(/\r?\n/)
    .map((line) => line.replace(/\/\/.*$/, "").trim())
    .filter((line) => line.length > 0 && !line.startsWith("@@"))
    .map((line) => line.split(/\s+/)[0]);
}

const OPEN_STATUSES = ["DERDEST", "ISLEMDE", "DERKENAR"];
const CLOSURE_STATUSES = [
  "HITAM", "INFAZ", "MUVEKKILE_IADE", "ACIZ", "BATAK", "MAHSUP", "TEMLIK", "AZIL", "FERAGAT", "SULH",
];

describe("portal sözlükleri — schema.prisma ile enum eksiksizliği", () => {
  it("ayrıştırıcı boş küme döndürmez (sessiz geçiş yok)", () => {
    expect(readEnum("LegalCaseStatus").length).toBeGreaterThanOrEqual(13);
    expect(readEnum("WorkflowStage").length).toBeGreaterThanOrEqual(13);
    expect(readEnum("CollectionDispositionLineType").length).toBeGreaterThanOrEqual(7);
    expect(() => readEnum("BuAddaEnumYok")).toThrow();
    for (const value of [...readEnum("LegalCaseStatus"), ...readEnum("WorkflowStage")]) {
      expect(value).toMatch(/^[A-Z][A-Z0-9_]*$/);
    }
  });

  it("LegalCaseStatus: sözlük anahtarları enum ile BİREBİR aynı (eksik yok, fazla yok)", () => {
    expect(Object.keys(PORTAL_CASE_STATUS_LABELS).sort()).toEqual(readEnum("LegalCaseStatus").sort());
  });

  it("LegalCaseStatus: şemadaki her değer ya açık durum ya kapanış türü olarak sınıflanmış", () => {
    expect([...OPEN_STATUSES, ...CLOSURE_STATUSES].sort()).toEqual(readEnum("LegalCaseStatus").sort());
  });

  it("WorkflowStage: sözlük anahtarları enum ile BİREBİR aynı (eksik yok, fazla yok)", () => {
    expect(Object.keys(PORTAL_WORKFLOW_STAGE_LABELS).sort()).toEqual(readEnum("WorkflowStage").sort());
  });

  it("CollectionDispositionLineType: bildirimde yer alabilen altı türün hepsi etiketli", () => {
    // HELD_PENDING_DISTRIBUTION bilinçli hariç: yalnız kesinleşmiş (POSTED) dağıtım bildirim
    // üretebilir; "dağıtım bekleyen" satır bildirim satırı olamaz. Gelirse nötr etikete düşer.
    const disclosable = readEnum("CollectionDispositionLineType").filter(
      (value) => value !== "HELD_PENDING_DISTRIBUTION",
    );
    expect(disclosable).toHaveLength(6);
    // Enum'da bulunmayan, geriye dönük sunum için korunan eski adlar.
    const legacy = ["STATUTORY_FEE_WITHHELD", "EXPENSE_REIMBURSEMENT", "THIRD_PARTY_PAYABLE"];
    expect(Object.keys(PORTAL_DISCLOSURE_LINE_LABELS).sort()).toEqual([...disclosable, ...legacy].sort());
  });

  it("hiçbir etiket boş değil ve hiçbir etiket kendi ham kodunu göstermiyor", () => {
    for (const labels of [PORTAL_CASE_STATUS_LABELS, PORTAL_WORKFLOW_STAGE_LABELS, PORTAL_DISCLOSURE_LINE_LABELS]) {
      for (const [code, label] of Object.entries(labels)) {
        expect(label.trim().length).toBeGreaterThan(0);
        expect(label).not.toContain(code);
        expect(label).not.toMatch(/[A-Z]{2,}_[A-Z]/);
      }
    }
  });
});

describe("tercih 14 — dosya durumu etiketi", () => {
  it("DERDEST, ISLEMDE, DERKENAR kendi adlarıyla", () => {
    expect(portalCaseStatusLabel("DERDEST")).toBe("Derdest");
    expect(portalCaseStatusLabel("ISLEMDE")).toBe("İşlemde");
    expect(portalCaseStatusLabel("DERKENAR")).toBe("Derkenar");
  });

  it.each(CLOSURE_STATUSES)("kapanış türü %s tek nötr etiketle: Kapandı", (status) => {
    expect(portalCaseStatusLabel(status)).toBe("Kapandı");
    expect(portalCaseStatusLabel(status)).toBe(PORTAL_CASE_CLOSED_LABEL);
    // Kapanışın türü renkle de ayrışmaz.
    expect(portalCaseStatusTone(status)).toBe(portalCaseStatusTone("HITAM"));
  });

  it.each(["YENI_DURUM", "KAPALI", "ARSIV", "derdest", "", "constructor", "__proto__", null, undefined, 3, {}])(
    "tanınmayan değer (%j) nötr metne düşer; ham kod gösterilmez",
    (value) => {
      const label = portalCaseStatusLabel(value);
      expect(label).toBe(PORTAL_CASE_STATUS_UNKNOWN_LABEL);
      if (typeof value === "string" && value.length > 0) expect(label).not.toContain(value);
      expect(portalCaseStatusTone(value)).toBe(portalCaseStatusTone("HITAM"));
    },
  );

  it("açık durumlar kapanıştan farklı renkte", () => {
    for (const status of OPEN_STATUSES) {
      expect(portalCaseStatusTone(status)).not.toBe(portalCaseStatusTone("HITAM"));
    }
  });
});

describe("tercih 14 — dosya aşaması etiketi", () => {
  it("şemadaki her aşamanın Türkçe adı var", () => {
    for (const stage of readEnum("WorkflowStage")) {
      const label = portalWorkflowStageLabel(stage);
      expect(label).not.toBe(PORTAL_WORKFLOW_STAGE_UNKNOWN_LABEL);
      expect(label).not.toContain(stage);
    }
  });

  it("mevcut beş etiket korunur", () => {
    expect(portalWorkflowStageLabel("INITIAL")).toBe("Başlangıç");
    expect(portalWorkflowStageLabel("PAYMENT_ORDER")).toBe("Ödeme Emri");
    expect(portalWorkflowStageLabel("WAITING_RESPONSE")).toBe("Yanıt Bekleniyor");
    expect(portalWorkflowStageLabel("OBJECTION")).toBe("İtiraz");
    expect(portalWorkflowStageLabel("SEIZURE")).toBe("Haciz");
  });

  it.each(["YENI_ASAMA", "SALE", "COMPLETED", "BASLANGIC", "", "constructor", null, undefined])(
    "tanınmayan aşama (%j) nötr metne düşer; ham kod gösterilmez",
    (value) => {
      const label = portalWorkflowStageLabel(value);
      expect(label).toBe(PORTAL_WORKFLOW_STAGE_UNKNOWN_LABEL);
      if (typeof value === "string" && value.length > 0) expect(label).not.toContain(value);
    },
  );
});
