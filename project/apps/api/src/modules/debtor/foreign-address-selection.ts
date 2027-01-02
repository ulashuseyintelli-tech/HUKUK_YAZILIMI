import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { limited } from "@/common/f03-boundary";
import type { AuditLogInput } from "../audit/audit.service";
import { addressVerificationFields } from "./address-verification-basis";

/** İsteğin taşıdığı gerekçe ve dayanak; yalnız borçluya ait sayılmayan adres kullanılırken istenir. */
export interface AddressJustificationInput {
  addressReason?: string | null;
  addressBasis?: string | null;
}
type ForeignSelection = { addressId: string; addressReason: string; addressBasis: string; origin: string };
type AddressRow = { id: string } & Parameters<typeof addressVerificationFields>[0];

const ACTION = "FOREIGN_ADDRESS_SELECTED";
const MAX_LENGTH = 1000;
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** Adresin borçluya ait sayılıp sayılmadığını okumak için gereken sütunlar. */
export const ADDRESS_ORIGIN_SELECT = { verified: true, verifiedSource: true, recordedOrigin: true } as const satisfies Prisma.DebtorAddressSelect;

/**
 * Borçluya ait sayılmayan (responseOrigin) adres gerekçesiz ve dayanaksız kullanılamaz (R06b S21 K6; tek kural yeri). Seçim yasak
 * değildir; borçlunun kendi adresinde boş döner. Dönen kayıt seçimle AYNI işlemde `foreignSelectionAudit` ile yazılır.
 */
export function justifyForeignAddress(address: AddressRow | null | undefined, given: AddressJustificationInput): ForeignSelection | undefined {
  const origin = address && addressVerificationFields(address).responseOrigin;
  if (!origin) return undefined;
  const [addressReason, addressBasis] = [text(given.addressReason), text(given.addressBasis)];
  if (!addressReason || !addressBasis) {
    throw new BadRequestException({ code: "FOREIGN_ADDRESS_JUSTIFICATION_REQUIRED", message: "Bu adres borçluya ait sayılmıyor. Kullanmak için gerekçe ve dayanak yazın." });
  }
  if (addressReason.length > MAX_LENGTH || addressBasis.length > MAX_LENGTH) {
    throw new BadRequestException(`Gerekçe ve dayanak en çok ${MAX_LENGTH} karakter olabilir.`);
  }
  return { addressId: address.id, addressReason, addressBasis, origin };
}

export const foreignSelectionAudit = (
  tenantId: string, entityType: "CASE_DEBTOR" | "TEBLIGAT", entityId: string, userId: string | undefined, selection: ForeignSelection,
): AuditLogInput => ({ tenantId, action: ACTION, entityType, entityId, userId, metadata: selection });

/** Dosya borçlusunun seçili adresi için kayıtlı son gerekçe; adres borçluya ait sayılıyorsa ya da kayıt yoksa boş. */
export async function foreignSelectionOf(
  db: Prisma.TransactionClient, tenantId: string, caseDebtorId: string, address?: AddressRow | null,
): Promise<{ addressReason: string; addressBasis: string; selectedAt: string } | undefined> {
  if (limited || !address || !addressVerificationFields(address).responseOrigin) return undefined;
  const row = await db.auditLog.findFirst({
    where: { tenantId, entityType: "CASE_DEBTOR", entityId: caseDebtorId, action: ACTION, metadata: { path: ["addressId"], equals: address.id } },
    orderBy: { createdAt: "desc" },
    select: { metadata: true, createdAt: true },
  });
  if (!row) return undefined;
  const { addressReason, addressBasis } = row.metadata as unknown as ForeignSelection;
  return { addressReason, addressBasis, selectedAt: row.createdAt.toISOString() };
}
