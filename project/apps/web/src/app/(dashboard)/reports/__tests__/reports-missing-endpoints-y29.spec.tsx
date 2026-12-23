import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ReportsPage from '../page';
import { api } from '@/lib/api';

/**
 * FINAL-R03 Z-19 / Y-29 — sunucuda ucu olmayan raporlar ekranda sunulmaz. Önceden dört sekme ve iki düğme her açılışta
 * 404 alan uçlara gidiyordu. Yeni rapor geliştirilmez; ucu olan raporların hepsi yerinde kalır.
 */
vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), getPersonelReport: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), getToken: vi.fn(() => null) },
}));
vi.mock('@/components/scope/ViewScopeBadge', () => ({ ViewScopeBadge: () => null }));
vi.mock('@/components/case/responsible-candidate-select', () => ({ ResponsibleCandidateSelect: () => null }));

const mocked = api as unknown as Record<'get' | 'post' | 'getPersonelReport', ReturnType<typeof vi.fn>>;
const MISSING = /\/reports\/(advanced-stats|client-performance|custom|scheduled|email|export\/pdf|user-activity)/;
const TABS = [
  'Genel Bakış', 'Dosya Borç', 'Faiz Raporu', 'Tahsilat Geçmişi', 'Avukat İş Yükü', 'Dosya Listesi', 'Kişi Bazlı İş Dağılımı',
  'Risk Analizi', 'Durum Etiketleri',
];

beforeEach(() => {
  vi.clearAllMocks();
  mocked.getPersonelReport.mockResolvedValue([]);
  mocked.get.mockImplementation((url: string) => Promise.resolve({
    data: { data: url === '/reports/dashboard' ? { totalCases: 1, activeCases: 1, closedCases: 0, totalCollection: 0, byTakipTuru: [] } : [] },
  }));
});
afterEach(() => cleanup());

describe('Raporlar — ucu olmayan raporlar sunulmaz (Y-29)', () => {
  it.each(['Gelişmiş İstatistik', 'Müvekkil Performans', 'Özel Rapor', 'Zamanlanmış', 'E-posta Gönder', 'PDF Rapor'])(
    '"%s" sekmesi / düğmesi yoktur', async (name) => {
      render(<ReportsPage />);
      await screen.findByText('Toplam Dosya');
      expect(screen.queryByRole('button', { name })).toBeNull();
    });

  it('ucu olan sekmeler yerindedir; ilk açılışta olmayan uca çağrı gitmez', async () => {
    render(<ReportsPage />);
    await screen.findByText('Toplam Dosya');
    for (const name of TABS) expect(screen.getByRole('button', { name })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'İş yönetimi' })).toBeTruthy();
    for (const name of ['Dosya Listesi', 'Risk Analizi', 'Durum Etiketleri', 'Genel Bakış']) {
      fireEvent.click(screen.getByRole('button', { name }));
    }
    const urls = [...mocked.get.mock.calls, ...mocked.post.mock.calls].map(([url]) => String(url));
    expect(urls).toContain('/reports/dashboard');
    expect(urls.filter((url) => MISSING.test(url))).toEqual([]);
  });

  it('dayanak: bu uçlar API rapor denetleyicisinde gerçekten yok (biri eklenirse bu test ekranı yeniden değerlendirtir)', () => {
    const path = ['../api', 'apps/api', 'project/apps/api']
      .map((root) => resolve(process.cwd(), root, 'src/modules/report/report.controller.ts')).find(existsSync)!;
    const source = readFileSync(path, 'utf8');
    expect(source).toContain("@Get('dashboard')");
    expect(source).not.toMatch(/@(Get|Post|Put|Patch|Delete)\(['"`](advanced-stats|client-performance|custom|scheduled|email|export\/pdf|user-activity)/);
  });
});
