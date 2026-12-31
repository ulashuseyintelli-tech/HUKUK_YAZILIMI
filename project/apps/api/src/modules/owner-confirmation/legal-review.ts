import type { Prisma } from '@prisma/client';
import { BASIS_DOCUMENTS } from '../template-engine/ilam-basis-document';
import { confirmedSubjects, type ReviewContent } from './confirmation-record';

/**
 * Hukukçu incelemesine sunulan metinler (S36): kurum yanıtları tablosunun 1. ve 29. satırı ile ilamlı takip belgesinin zorunlu alanları.
 * Burada hiçbir teyit yazılı değildir; teyidi yetkili kişi ekrandan kaydeder.
 */
export const REGISTRY_ROWS = [1, 29] as const;
export type ReviewedRegistryRow = (typeof REGISTRY_ROWS)[number];
export const registryRowSubject = (row: ReviewedRegistryRow) => `ADDRESS_REGISTRY_ROW:${row}`;
export const judgmentFieldsSubject = (kind: string) => `JUDGMENT_FIELDS:${kind}`;

const ANSWERS: Record<ReviewedRegistryRow, string> = {
  1: 'UYAP üzerinden nüfus adres sorgusunun yanıtı (sorgu kodu AA), gerçek kişi borçlu',
  29: 'Nüfus müdürlüğüne yazılan adres sorgusu yazısının yanıtı, gerçek kişi borçlu',
};

export const registryRowContent = (row: ReviewedRegistryRow): ReviewContent => ({
  title: `Kurum yanıtları tablosu, ${row}. satır`,
  effect: 'Teyit edilirse, yanıtta kaynak olarak Adres Kayıt Sistemi ve bizim isteğimizden sonraki bir sorgu tarihi yazan TEK adres için elverişlilik ve TK 21/2 kararı kendiliğinden kaydedilir. Teyit yokken bu karar yazılmaz.',
  lines: [
    { label: 'Yanıt', value: ANSWERS[row] },
    { label: 'Neyi gösterir', value: 'Adresin borçlunun kendi adresi olarak bildirildiğini' },
    { label: 'Neyi göstermez', value: 'Adresin güncel yerleşim yeri kaydı olduğunu, borçlunun orada fiilen oturduğunu ve bilinen son adrese önce tebligat yapılamadığını' },
    { label: 'Önerilen elverişlilik', value: 'Elverişli sayılabilir' },
    { label: 'Önerilen TK 21/2', value: 'Uygulanabilir sayılabilir; yalnız yanıt güncel yerleşim yeri adresi ise ve merci tebligatı bu şerhle çıkarırsa' },
    { label: 'Programın aradığı koşullar', value: 'Kaynak sistem yazılı, sorgu tarihi isteğimizden sonra, tek adres, kayıtlı adresle birebir aynı, adreste önceki karar yok' },
  ],
  warnings: ['Yanıtın gerçekten Adres Kayıt Sistemi kaydından geldiği doğrulanmadı.', 'Bu satır hukukçu teyidi bekleyen bir öneridir.'],
  sources: ['7201 sayılı Tebligat Kanunu m.10 ve m.21/2'],
});

export const judgmentFieldsContent = (kind: string): ReviewContent => ({
  title: `İlamlı takip belgesi: ${BASIS_DOCUMENTS[kind].label}`,
  effect: 'İnceleme sonucunuz kayda geçer; belge üretimini kendiliğinden değiştirmez. Alanların değişmesini istiyorsanız "Teyit etmiyorum" seçip gerekli değişikliği yazın.',
  lines: BASIS_DOCUMENTS[kind].required.map(([, name], index) => ({ label: `Zorunlu alan ${index + 1}`, value: name })),
  warnings: [
    'Alanların mevzuat dayanağı tek tek doğrulanmadı.',
    ...(kind === 'ARABULUCULUK' ? ['Şerh her zaman zorunlu tutuluyor; şerh aranmayan arabuluculuk belgesi programda ayrıca tanımlı değildir.'] : []),
  ],
  sources: ['Programdaki belge kuralı: ilamlı takibin dayandığı belge türleri'],
});

export const JUDGMENT_KINDS = Object.keys(BASIS_DOCUMENTS);

/**
 * Hukukçunun bugünkü metniyle teyit ettiği satırlar.
 *
 * <remarks>Çağrıldığı yerler: applyRegistryEvidence, UyapQueryService.getQueriesForDebtor, InstitutionLetterService.getLettersForDebtor.</remarks>
 */
export async function confirmedRegistryRows(db: Pick<Prisma.TransactionClient, 'ownerConfirmation'>, tenantId: string): Promise<Set<number>> {
  const confirmed = await confirmedSubjects(db, tenantId, new Map(REGISTRY_ROWS.map((row) => [registryRowSubject(row), registryRowContent(row)])));
  return new Set(REGISTRY_ROWS.filter((row) => confirmed.has(registryRowSubject(row))));
}
