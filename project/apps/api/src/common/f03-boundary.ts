import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

// Only the restricted, interactive deployment may use the F03 database contract.
function enabled(value: string | undefined): boolean {
  if (value === undefined || value === '0') return false;
  if (value !== '1' || process.env.HUKUK_INTERACTIVE_ONLY !== '1') {
    throw new Error('F03_PROFILE_INVALID');
  }
  return true;
}
export const limited = enabled(process.env.HUKUK_F03_LIMITED_WRITES);

export const financeFields = ['canSeeFinance', 'canApproveFinance', 'canPrepareCollectionDisposition'] as const;
type Finance = Partial<Record<typeof financeFields[number], boolean>>;

export function checkFinance(input: Finance, stored?: Finance) {
  if (!limited) return;
  for (const field of financeFields) {
    const proposed = input[field];
    if (proposed !== undefined && proposed !== (stored?.[field] ?? false)) {
      throw new ForbiddenException({ code: 'F03_FINANCE_LOCKED', message: 'Bu profilde mali yetki değiştirilemez.' });
    }
  }
}

export function checkSensitiveContent() {
  if (limited) {
    throw new ForbiddenException({ code: 'F03_CONTENT_LOCKED', message: 'Bu profilde özel nitelikli içerik erişimi kapalı.' });
  }
}

type Entry = { type?: string; value?: string; isPrimary?: boolean };
type Input = { phones?: Entry[]; emails?: Entry[] };

export function checkChannels(data: Input) {
  if (!limited) return;
  for (const group of [data.phones, data.emails]) {
    if (group === undefined) continue;
    if (!Array.isArray(group) || group.some(row => typeof row?.value !== 'string' || !row.value.trim())) {
      throw new BadRequestException('Geçersiz iletişim bilgisi.');
    }
  }
  if (data.phones?.some(row => row.type !== undefined && !['MOBILE','HOME_PHONE','WORK_PHONE','FAX'].includes(row.type))) {
    throw new BadRequestException('Geçersiz telefon türü.');
  }
}

// Called after the optimistic parent update, inside the same audited transaction.
export async function clearChannels(
  tx: Pick<Prisma.TransactionClient, '$queryRaw' | 'clientContact'>,
  tenant: string, id: string, user: string | null | undefined, version: number, data: Input,
) {
  const phones = Array.isArray(data.phones);
  const emails = Array.isArray(data.emails);
  if (!phones && !emails) throw new BadRequestException('İletişim alanı eksik.');
  if (!limited) {
    // Omitted groups keep their original rows, including identity and labels.
    const types = phones ? ['MOBILE', 'HOME_PHONE', 'WORK_PHONE', 'FAX'] : [];
    if (emails) types.push('EMAIL');
    return tx.clientContact.deleteMany({ where: { clientId: id, type: { in: types } } });
  }
  if (!tenant || !id || !user || !Number.isSafeInteger(version)) throw new ForbiddenException('İşlem kapsamı eksik.');
  await tx.$queryRaw`SELECT f03_guard.clear_channels(${tenant}::text, ${id}::text, ${user}::text,
    ${version}::integer, ${phones}::boolean, ${emails}::boolean)`;
}
