import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ClientPerformanceReport } from '../client-performance';
import { LawyerWorkloadReport } from '../lawyer-workload';
import { PdfExportModal } from '../pdf-export';
import { EmailReportModal } from '../email-report-modal';
import { ScheduledReports } from '../scheduled-reports';
import { api } from '@/lib/api';

/**
 * WSMR-A3b — RAPORLAR SAYFASINDAKİ CANLI YÜZEYLER.
 *
 * Üçü de GET başarısız olduğunda SABİT SAHTE RAPOR SATIRLARI basıyordu:
 * uydurma müvekkil unvanı, avukat adı, dosya sayısı ve tahsilat tutarı.
 * Kullanıcı bunu gerçek performans raporu sanıyor, hatta dışa aktarabiliyordu.
 */

vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

const mocked = api as unknown as { get: ReturnType<typeof vi.fn> };

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

describe('ClientPerformanceReport', () => {
  it('hata: uydurma müvekkil satırı GÖSTERMEZ, görünür hata + retry verir', async () => {
    mocked.get.mockRejectedValue(new Error('down'));
    render(<ClientPerformanceReport />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText(/ABC Holding/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Tekrar dene' })).toBeTruthy();
  });

  it('retry başarısı: gerçek veri gelir, mutation üretilmez', async () => {
    mocked.get.mockRejectedValueOnce(new Error('geçici')).mockResolvedValue({
      data: { data: [{ id: 'k1', name: 'Gerçek Müvekkil', totalCases: 3, activeCases: 2, closedCases: 1, totalDebt: 100, totalCollected: 50, collectionRate: 50, avgCaseDuration: 10 }] },
    });
    render(<ClientPerformanceReport />);
    fireEvent.click(await screen.findByRole('button', { name: 'Tekrar dene' }));
    expect(await screen.findByText('Gerçek Müvekkil')).toBeTruthy();
    const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
    for (const v of ['post', 'put', 'patch', 'delete']) expect(m[v]).not.toHaveBeenCalled();
  });

  it('doğrulanmış boş: sahte satır değil, gerçek boş rapor', async () => {
    mocked.get.mockResolvedValue({ data: { data: [] } });
    render(<ClientPerformanceReport />);
    expect(await screen.findByText(/Müvekkil Performans/i)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/ABC Holding/)).toBeNull();
  });
});

describe('LawyerWorkloadReport', () => {
  const meta = { asOf: '2026-12-12T12:00:00.000Z', taskScope: 'OFFICE', caseScope: 'VISIBLE', unassignedTasks: 8 };
  const lawyer = { id: 'l1', name: 'Gerçek', surname: 'Avukat', openTasks: 21, overdueTasks: 5, awaitingReview: 3, activeCases: null };

  it('hata: uydurma avukat satırı GÖSTERMEZ', async () => {
    mocked.get.mockRejectedValue(new Error('down'));
    render(<LawyerWorkloadReport />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText(/Ahmet/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Tekrar dene' })).toBeTruthy();
  });

  it('kart ve tablo aynı sınırlı ölçüleri gösterir, atanmamış işleri kişilere çoğaltmaz', async () => {
    mocked.get.mockResolvedValue({ data: {
      success: true, meta, data: [lawyer, { ...lawyer, id: 'l2', name: 'İkinci', activeCases: 0 }],
    } });
    render(<LawyerWorkloadReport />);
    expect(await screen.findByText(/Gerçek/)).toBeTruthy();
    expect(mocked.get).toHaveBeenCalledWith('/reports/lawyer-workload');
    expect(screen.getByText('Yalnız planlama içindir.')).toBeTruthy();
    expect(screen.getByText(/Bürodaki tüm görevler/)).toBeTruthy();
    expect(screen.getByText(/Yalnızca görebildiğiniz dosyalar/)).toBeTruthy();
    expect(document.querySelector('time')?.dateTime).toBe(meta.asOf);
    for (const view of ['Kartlar', 'Tablo']) {
      fireEvent.click(screen.getByRole('button', { name: view }));
      expect(screen.getByText('8')).toBeTruthy();
      expect(screen.getByText('Kapsam dışı')).toBeTruthy();
      expect(screen.getByText('0')).toBeTruthy();
      for (const value of ['21', '5', '3']) expect(screen.getAllByText(value)).toHaveLength(2);
      expect(screen.queryByText(/Yoğun|Düşük|%|Ort\.|Tamamlanan|Tahsilat/)).toBeNull();
    }
  });

  it('403 ile geçerli boş ve eksik yanıtı ayırır', async () => {
    mocked.get.mockRejectedValueOnce({ status: 403 });
    const first = render(<LawyerWorkloadReport />);
    expect((await screen.findByRole('alert')).textContent).toContain('Yetkiniz yok');
    expect(screen.queryByText('Henüz veri yok')).toBeNull();
    first.unmount();
    mocked.get.mockResolvedValueOnce({ data: { success: true, data: [] } });
    render(<LawyerWorkloadReport />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    mocked.get.mockResolvedValueOnce({ data: { success: true, data: [], meta } });
    fireEvent.click(screen.getByRole('button', { name: 'Tekrar dene' }));
    expect(await screen.findByText('Henüz veri yok')).toBeTruthy();
    expect(screen.getByText('8')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Kişi raporlarını desteklemeyen kanallar', () => {
  it('PDF, e-posta ve zamanlama seçeneklerinde personel performansı yoktur', async () => {
    mocked.get.mockResolvedValue({ data: { data: [] } });
    render(<><PdfExportModal isOpen onClose={vi.fn()} /><EmailReportModal isOpen onClose={vi.fn()} /><ScheduledReports /></>);
    fireEvent.click(await screen.findByRole('button', { name: 'Yeni Zamanlama' }));
    expect(screen.getAllByText('Dosya Özet Raporu')).toHaveLength(3);
    expect(screen.queryAllByText(/Performans Raporu/)).toHaveLength(0);
  });
});
