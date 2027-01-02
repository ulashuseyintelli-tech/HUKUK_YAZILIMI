import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { CLIENT_CASE_MEMBERSHIP_ROLES } from '../client/client-case-membership';

/** ILIKE'ta özel anlamı olan karakterler yazıldığı gibi aranır. */
const literal = (text: string): string => text.replace(/[\\%_]/g, '\\$&');
const upper = (text: string): string => text.toLocaleUpperCase('tr-TR');

/** Veritabanının harf duyarsız araması i / İ ve ı / I çiftini tanımaz: Türkçe küçük, büyük ve baş harfi büyük yazılışlar da aranır. */
function spellings(text: string): string[] {
  const lower = text.toLocaleLowerCase('tr-TR');
  return [...new Set([text, lower, upper(text), lower.replace(/(^|\s)(\S)/g, (_match, space: string, letter: string) => space + upper(letter))])].map(literal);
}

/**
 * Arama metninin denenecek yazılışları; `%`, `_` ve `\` kaçırılmıştır. Boş arama süzgeç değildir (null); metin olmayan arama 400.
 *
 * <remarks>Çağrıldığı yerler: caseListSearchWhere(), ClientService.search(), DebtorService.findAll()</remarks>
 */
export function searchSpellings(search: unknown): string[] | null {
  if (search === undefined || search === null) return null;
  if (typeof search !== 'string') throw new BadRequestException('Arama metni tek bir metin olmalıdır.');
  const text = search.normalize('NFC').trim();
  return text ? spellings(text) : null;
}

/**
 * Dosya listesinin arama süzgeci: büro dosya numarası, icra dosya numarası, müvekkil (ortak alacaklı dahil) ve borçlu adı. Boş arama süzgeç değildir (null);
 * metin olmayan arama 400. Yetki üretmez: çağıran büro ve görünüm kapsamıyla birlikte (AND) uygular.
 *
 * <remarks>Çağrıldığı yerler: CaseService.findAll() → GET /cases?search= (üst arama kutusu, dosya karşılaştırma / bağlama / birleştirme)</remarks>
 */
export function caseListSearchWhere(search: unknown): Prisma.CaseWhereInput | null {
  const values = searchSpellings(search);
  if (!values) return null;
  return {
    OR: values.flatMap((value): Prisma.CaseWhereInput[] => {
      const contains = { contains: value, mode: 'insensitive' as const };
      const clientName = { OR: [{ name: contains }, { displayName: contains }] };
      return [
        { fileNumber: contains },
        { executionFileNumber: contains },
        { client: { is: clientName } },
        { caseClients: { some: { role: { in: [...CLIENT_CASE_MEMBERSHIP_ROLES] }, client: clientName } } },
        { debtors: { some: { debtor: { name: contains } } } },
      ];
    }),
  };
}
