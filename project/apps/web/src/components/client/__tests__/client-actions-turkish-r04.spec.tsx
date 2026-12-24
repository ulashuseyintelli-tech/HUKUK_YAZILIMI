import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ClientsListPage from '@/app/(dashboard)/clients/page';
import { api } from '@/lib/api';
import { buildApiHttpError } from '@/lib/api-error';

/** FINAL-R04: İşlemler sekmesinde Türkçe karaktersiz ve yazılımcı diliyle metinler; /clients'ta nedeni yazmayan 403. */
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/api', () => ({ api: { getClients: vi.fn() } }));
afterEach(cleanup);

/**
 * Kaynaktaki bütün metin parçaları: tırnaklı ve şablon metinler, öznitelikler ve JSX metni. Düzenli ifade yerine sözdizimi
 * ağacı okunur; `Şablon: {değer}` gibi içine değer konan JSX metni de parça olarak gelir.
 */
function kaynakMetinleri(kaynak: string): string[] {
  const parcalar: string[] = [];
  const gez = (n: ts.Node) => {
    if (ts.isImportDeclaration(n)) return;
    if (ts.isJsxText(n) || ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n)) parcalar.push(n.text.replace(/\s+/g, ' ').trim());
    ts.forEachChild(n, gez);
  };
  gez(ts.createSourceFile('kaynak.tsx', kaynak, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  return parcalar;
}
const oku = (dosya: string) =>
  kaynakMetinleri(readFileSync(resolve(__dirname, '..', dosya), 'utf8'))
    .filter((t) => /[A-Za-zÇĞİÖŞÜçğıöşü]/.test(t) && !/(?:^|\s)(?:flex|text-|border-|bg-|rounded|mt-|h-\d|w-)/.test(t));
const metinler = oku('client-actions-tab.tsx');

describe('müvekkil İşlemler sekmesi metinleri', () => {
  it('toplayıcı, içine değer konan metni, özniteliği ve şablon metnini de görür', () => {
    expect(kaynakMetinleri('const a = <p aria-label="Bir">Iki: {x}, uc {`dort ${y} bes`}</p>;')).toEqual(['Bir', 'Iki:', ', uc', 'dort', 'bes']);
    expect(metinler).toEqual(expect.arrayContaining(['Belgeler:', 'Gönderilen:', 'aktif işlem']));
  });

  it.each(['client-actions-tab.tsx', 'client-activity-tab.tsx'])('%s: Türkçe karaktersiz kelime kalmaz', (dosya) => {
    const hatali = /\b(Islem\w*|yukleni\w*|Sablon\w*|sablon\w*|gonder\w*|Gonder\w*|guvenli|Alici|alici|govde|Dosya baglami|kullanilacak|Yanitta|saglayici|gosterilmez|Lutfen|secin|Vazgec|Sec|Ac|evraki|alanlari|tarafinda|uretilir|altyapisiyla|sekilde)\b/;
    expect(oku(dosya).filter((t) => hatali.test(t))).toEqual([]);
  });

  it('yazılımcı terimi kalmaz', () => {
    const terim = /\b(V1|allowlist|backend|typed command|token|payload|dedupe|raw link|Read-only|retry)\b/i;
    expect(metinler.filter((t) => / /.test(t) && terim.test(t))).toEqual([]);
  });
});

describe('/clients listesi — görüntüleyici reddi', () => {
  it('sunucunun iletisiz 403 yanıtında neden ve yapılacak iş yazar', async () => {
    vi.mocked(api.getClients).mockRejectedValue(buildApiHttpError({ code: 'CLIENT_READ_DENIED' }, 403));
    render(<ClientsListPage />);
    expect(await screen.findByText(/Müvekkil listesi Görüntüleyici \(VIEWER\) hesaplara kapalı/)).toBeTruthy();
    expect(screen.queryByText('Bir hata oluştu')).toBeNull();
    // Okunamayan liste "0 müvekkil" diye sayılmaz.
    expect(screen.queryByText('0 müvekkil')).toBeNull();
  });
});
