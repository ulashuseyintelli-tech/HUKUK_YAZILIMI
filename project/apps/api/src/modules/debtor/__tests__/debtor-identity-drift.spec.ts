/**
 * PR-D1 — Debtor.update() computed name/identityNo drift fix.
 * Eski bug: identityNo yalnız ad-alanları değişince hesaplanıyordu → sadece tckn/vkn değişince
 * identityNo eski kalıyordu (tek-kaynak drift). Artık her update'te yeniden hesaplanır.
 */

import { DebtorService } from "../debtor.service";
import { debtorTaskSyncTransaction } from "./debtor-task-sync.fixture";
import { DebtorType } from "../dto/debtor.dto";

const buildPrisma = (existing: any) => ({
  $transaction: debtorTaskSyncTransaction(),
  debtor: {
    // 1. çağrı: findOne (mevcut), 2. çağrı: checkDuplicateInternal (dup yok → null)
    findFirst: jest.fn().mockResolvedValueOnce(existing).mockResolvedValueOnce(null),
    update: jest.fn().mockImplementation((args: any) => Promise.resolve({ ...existing, ...args.data })),
  },
});

describe("DebtorService.update — identity/name drift fix", () => {
  it("INDIVIDUAL: sadece TCKN değişince identityNo yeniden hesaplanır (name korunur)", async () => {
    const existing = {
      id: "d1", tenantId: "t1", type: "INDIVIDUAL",
      firstName: "Ali", lastName: "Veli", tckn: "11111111111",
      companyName: null, institutionName: null, deceasedName: null,
      vkn: null, detsisNo: null, deceasedTckn: null,
      name: "Ali Veli", identityNo: "11111111111",
    };
    const prisma = buildPrisma(existing) as any;
    const svc = new DebtorService(prisma, { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn().mockResolvedValue(undefined) } as any, {} as any);

    // T2B: payload TCKN checksum-GEÇERLİ olmalı (Gate-4 update-path validasyonu duplicate-check'ten önce çalışır).
    await svc.update("t1", "d1", { tckn: "20000000046" } as any);

    const data = prisma.debtor.update.mock.calls[0][0].data;
    expect(data.identityNo).toBe("20000000046"); // DRIFT FIX: artık güncellenir
    expect(data.name).toBe("Ali Veli"); // ad değişmedi → korunur
  });

  it("COMPANY: sadece VKN değişince identityNo yeniden hesaplanır", async () => {
    const existing = {
      id: "d2", tenantId: "t1", type: "COMPANY",
      companyName: "X A.Ş.", vkn: "1111111111",
      firstName: null, lastName: null, institutionName: null, deceasedName: null,
      tckn: null, detsisNo: null, deceasedTckn: null,
      name: "X A.Ş.", identityNo: "1111111111",
    };
    const prisma = buildPrisma(existing) as any;
    const svc = new DebtorService(prisma, { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn().mockResolvedValue(undefined) } as any, {} as any);

    // T2B: payload VKN checksum-GEÇERLİ olmalı (Gate-4).
    await svc.update("t1", "d2", { vkn: "2000000002" } as any);

    const data = prisma.debtor.update.mock.calls[0][0].data;
    expect(data.identityNo).toBe("2000000002");
    expect(data.name).toBe("X A.Ş.");
  });

  it("INDIVIDUAL: soyad değişince name yeniden hesaplanır", async () => {
    const existing = {
      id: "d3", tenantId: "t1", type: "INDIVIDUAL",
      firstName: "Ali", lastName: "Veli", tckn: "11111111111",
      companyName: null, institutionName: null, deceasedName: null,
      vkn: null, detsisNo: null, deceasedTckn: null,
      name: "Ali Veli", identityNo: "11111111111",
    };
    const prisma = buildPrisma(existing) as any;
    const svc = new DebtorService(prisma, { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn().mockResolvedValue(undefined) } as any, {} as any);

    await svc.update("t1", "d3", { lastName: "Yılmaz" } as any);

    const data = prisma.debtor.update.mock.calls[0][0].data;
    expect(data.name).toBe("Ali Yılmaz");
    expect(data.identityNo).toBe("11111111111"); // tckn değişmedi → korunur
  });
});

// Eski kayıtta ad ve numara yalnız birleşik `name` / `identityNo` alanlarında durabilir. Başka bir alanın
// düzenlenmesi bu değerleri boşaltmamalı; kullanıcı ekranda boş gördüğü tür alanını silmiş sayılmaz.
describe("DebtorService.update — yalnız birleşik alanda duran eski ad / numara korunur", () => {
  const TYPES = [
    { type: "INDIVIDUAL", numberField: "tckn", next: "20000000046" },
    { type: "COMPANY", numberField: "vkn", next: "2000000002" },
    { type: "PUBLIC_INSTITUTION", numberField: "detsisNo", next: "12345678" },
    { type: "ESTATE", numberField: "deceasedTckn", next: "20000000046" },
  ];
  const legacy = (type: string, extra: object = {}) => ({
    id: "d9", tenantId: "t1", type,
    firstName: null, lastName: null, companyName: null, institutionName: null, deceasedName: null,
    tckn: null, vkn: null, detsisNo: null, deceasedTckn: null,
    name: "Eski Kayıt", identityNo: "ESKI-NUMARA",
    ...extra,
  });
  const run = async (existing: any, dto: any) => {
    const prisma = buildPrisma(existing) as any;
    prisma.debtor.findMany = jest.fn().mockResolvedValue([]);
    const svc = new DebtorService(prisma, { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn().mockResolvedValue(undefined) } as any, {} as any);
    await svc.update("t1", "d9", dto);
    return prisma.debtor.update.mock.calls[0][0].data;
  };

  it.each(TYPES)("$type: telefon düzenlenince ikisi de kalır", async ({ type }) => {
    const data = await run(legacy(type), { phone: "05320000000" });
    expect(data.identityNo).toBe("ESKI-NUMARA");
    expect(data.name).toBe("Eski Kayıt");
  });

  it.each(TYPES)("$type: form boş numara alanını yollasa da eski numara kalır", async ({ type, numberField }) => {
    expect((await run(legacy(type), { [numberField]: "" })).identityNo).toBe("ESKI-NUMARA");
    expect((await run(legacy(type), { [numberField]: null })).identityNo).toBe("ESKI-NUMARA");
  });

  it.each(TYPES)("$type: yeni numara girilince birleşik alan yenilenir", async ({ type, numberField, next }) => {
    expect((await run(legacy(type), { [numberField]: next })).identityNo).toBe(next);
  });

  it("dolu tür alanı açıkça boşaltılırsa birleşik numara da boşalır", async () => {
    const data = await run(legacy("INDIVIDUAL", { tckn: "11111111111", identityNo: "11111111111" }), { tckn: "" });
    expect(data.identityNo).toBeNull();
  });

  it("tür değişince eski türün numarası taşınmaz", async () => {
    const data = await run(legacy("INDIVIDUAL"), { type: "COMPANY", companyName: "Y A.Ş." });
    expect(data.identityNo).toBeNull();
    expect(data.name).toBe("Y A.Ş.");
  });
});
