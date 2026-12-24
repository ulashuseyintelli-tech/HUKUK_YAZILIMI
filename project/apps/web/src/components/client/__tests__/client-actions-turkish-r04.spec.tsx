import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ClientsListPage from '@/app/(dashboard)/clients/page';
import { api } from '@/lib/api';
import { buildApiHttpError } from '@/lib/api-error';

/** FINAL-R04: İşlemler sekmesinde Türkçe karaktersiz ve yazılımcı diliyle metinler; /clients'ta nedeni yazmayan 403. */
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/api', () => ({ api: { getClients: vi.fn() } }));
afterEach(cleanup);

/** Yorumlar ve tanımlayıcılar hariç, kaynakta kullanıcıya görünen metinler (tırnaklı cümleler + JSX metni). */
const src = readFileSync(resolve(__dirname, '../client-actions-tab.tsx'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const metinler = [
  ...[...src.matchAll(/'([^'\n]*)'/g)].map((m) => m[1]),
  ...[...src.matchAll(/>([^<>{}]+)</g)].map((m) => m[1].trim()),
].filter((t) => /[A-Za-zÇĞİÖŞÜçğıöşü]/.test(t) && !/(?:^|\s)(?:flex|text-|border-|bg-|rounded|mt-|h-\d|w-)/.test(t));

describe('müvekkil İşlemler sekmesi metinleri', () => {
  it('Türkçe karaktersiz kelime kalmaz', () => {
    const hatali = /\b(Sablon\w*|sablon\w*|gonder\w*|Gonder\w*|guvenli|Alici|alici|govde|Dosya baglami|kullanilacak|Yanitta|saglayici|gosterilmez|Lutfen|secin|Vazgec|Sec|Ac|evraki|alanlari|tarafinda|uretilir|altyapisiyla|sekilde)\b/;
    expect(metinler.filter((t) => hatali.test(t))).toEqual([]);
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
