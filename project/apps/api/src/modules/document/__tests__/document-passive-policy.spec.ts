import { BadRequestException } from "@nestjs/common";
import { DocumentService } from "../document.service";
import { DocumentTemplateService } from "../document-template.service";

const activeCaseDebtor = {
  debtor: {
    name: "Aktif Borclu",
    identityNo: "11111111111",
    addresses: { primary: "Adres" },
  },
};

const makeCase = (debtors: any[]) => ({
  id: "case-1",
  fileNumber: "2026/1",
  proceedingType: 'GENERAL_EXECUTION',
  principalAmount: 100,
  interestRate: 0,
  createdAt: new Date("2026-01-01"),
  startDate: new Date("2026-01-01"),
  // CLIENT-DOCUMENT-ADDRESS-OUTPUT-DEFECT-R01: ŞEMA-DOĞRU şekil (`Client.address` = `String?`).
  // Eski `{ text: "Adres" }` objesi Prisma'nın asla üretmediği bir şekildi ve defekti maskeliyordu.
  client: { name: "Alacakli", identityNo: "22222222222", address: "Adres" },
  debtors,
  lawyers: [],
  formType: null,
  collections: [],
  executionOffice: null,
  dues: [],
  notes: null,
});

describe("PR-RE2 document passive policy", () => {
  it("DocumentService ACTIVE-only debtor filtresi ve tenant-safe lookup kullanir", async () => {
    const prisma: any = {
      case: { findFirst: jest.fn().mockResolvedValue(makeCase([activeCaseDebtor])) },
      collection: { findFirst: async () => null }, claimItem: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new DocumentService(prisma, {} as any);

    const data = await service.prepareDocumentData("case-1", "tenant-1");

    expect(prisma.case.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "case-1", tenantId: "tenant-1" },
        include: expect.objectContaining({
          debtors: expect.objectContaining({
            where: { lifecycleStatus: "ACTIVE" },
          }),
        }),
      }),
    );
    expect(data.debtor.name).toBe("Aktif Borclu");
  });

  it("DocumentService all-PASSIVE case icin kontrollu hata verir", async () => {
    const prisma: any = {
      case: { findFirst: jest.fn().mockResolvedValue(makeCase([])) },
      collection: { findFirst: async () => null }, claimItem: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new DocumentService(prisma, {} as any);

    await expect(service.generatePaymentOrder("case-1", "tenant-1")).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("DocumentTemplateService template degiskenlerinde ACTIVE-only debtor kullanir", async () => {
    const prisma: any = {
      case: { findFirst: jest.fn().mockResolvedValue(makeCase([activeCaseDebtor])) },
      collection: { findFirst: async () => null }, claimItem: { findMany: jest.fn().mockResolvedValue([]) },
      documentTemplate: {
        findUnique: jest.fn().mockResolvedValue({
          templateContent: "Borclu: {{debtor.name}}",
        }),
      },
    };
    const service = new DocumentTemplateService(prisma);

    await service.generateDocument("case-1", "BORCLU_BILGISI", "tenant-1");

    expect(prisma.case.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "case-1", tenantId: "tenant-1" },
        include: expect.objectContaining({
          debtors: expect.objectContaining({
            where: { lifecycleStatus: "ACTIVE" },
          }),
        }),
      }),
    );
  });
});
