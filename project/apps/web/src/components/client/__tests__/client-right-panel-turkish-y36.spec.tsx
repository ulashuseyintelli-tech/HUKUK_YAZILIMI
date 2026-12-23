import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type ClientActionCatalogItem, type ClientOperatingSnapshot } from '@/lib/api';
import { ClientRightPanel } from '../client-right-panel';
import { clientSignalText } from '../client-operating-texts';

/** F09 Y-36 — operasyon panelinde İngilizce / teknik metin ve ham anahtar görünmez; davranış (düğme, bağlantı) değişmez. */
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()), api: { getClientOperatingSnapshot: vi.fn(), getClientActionCatalog: vi.fn() },
}));
const SERVER = readFileSync(resolve(__dirname, '../../../../../api/src/modules/client/client.service.ts'), 'utf8');
type Signal = ClientOperatingSnapshot['signals'][number];
const RAW = 'Latest dispatch is not finalized'; // Sunucunun İngilizce metni yerine geçen sentetik değer.
const signal = (key: string, over: Partial<Signal> = {}): Signal => ({ key, label: RAW, description: RAW, severity: 'warning', target: { clientId: 'c1' }, ...over });
const action = (over: Partial<ClientActionCatalogItem>): ClientActionCatalogItem => ({ key: 'document.request.send', label: 'Belge talebi gönder',
  description: 'V1 allowlist ile idempotent müvekkil belge talebi gönderir.', category: 'document', enabled: true, visibility: 'visible', dangerLevel: 'low', order: 1, ...over });

async function open(signals: Signal[], actions: ClientActionCatalogItem[] = [], missingFields: string[] = []) {
  vi.mocked(api.getClientOperatingSnapshot).mockResolvedValue({ data: { clientId: 'c1', health: 'attention', riskLevel: 'medium',
    contact: { status: 'missing', missingFields, followUpStatus: null, openTaskCount: 0, overdueTaskCount: 0, nextFollowUpAt: null, escalationLevel: null },
    poa: { status: 'missing', activeCount: 0, nearestValidUntil: null }, intake: { status: 'none', latestSubmission: null, latestLink: null },
    notification: { status: 'none', latest: null }, signals } });
  vi.mocked(api.getClientActionCatalog).mockResolvedValue({ data: actions });
  render(<ClientRightPanel clientId="c1" onNavigateActions={vi.fn()} />);
  return screen.findByRole('complementary', { name: 'Operasyon paneli' });
}
beforeEach(() => vi.clearAllMocks());

describe('F09 Y-36 — operasyon paneli Türkçe metinleri', () => {
  const union = /export type ClientOperatingSignalKey =([\s\S]*?);/.exec(SERVER)![1];
  const keys = [...union.matchAll(/'([^']+)'/g)].map(match => match[1]);

  it('sunucunun bildirdiği her sinyalin Türkçe karşılığı vardır; ham metin ve anahtar ekrana çıkmaz', async () => {
    expect(keys.length).toBeGreaterThan(10);
    for (const key of keys) for (const severity of ['info', 'warning', 'critical'] as const) {
      const text = clientSignalText(signal(key, { severity }), ['phone']);
      expect(text.label, key).not.toBe(RAW);
      // Bu sinyalin açıklamasını sunucu Türkçe yazar (iki ayrı neden).
      if (key !== 'poa.reminder_delivery_failed') expect(text.description, key).not.toBe(RAW);
      expect(`${text.label} ${text.description}`.replace(RAW, ''), key).not.toMatch(/POA|delivery|dispatch|notification|request|pending|failed/i);
    }
    for (let index = 0; index < keys.length; index += 4) {
      const batch = keys.slice(index, index + 4).filter(key => key !== 'poa.reminder_delivery_failed');
      const panel = await open(batch.map(key => signal(key, { actionKey: 'poa.reminder.send' })));
      expect(panel).not.toHaveTextContent(RAW);
      for (const key of batch) expect(panel).not.toHaveTextContent(key);
      expect(panel).not.toHaveTextContent('poa.reminder.send');
      expect(panel).toHaveTextContent('İlgili işlem: Vekâlet hatırlatması gönder');
      cleanup();
    }
  });

  it('eksik iletişim alanları Türkçe adıyla yazılır', async () => {
    const panel = await open([signal('contact.missing_info', { description: 'Missing contact fields: phone, email' })], [], ['phone', 'email']);
    expect(panel).toHaveTextContent('İletişim bilgileri eksik');
    expect(panel).toHaveTextContent('Eksik bilgi: telefon, e-posta.');
    expect(panel).not.toHaveTextContent(/phone|email|Missing/);
  });

  it('şablon bildiriminde süren ve gecikmiş gönderim ayrı yazılır', () => {
    expect(clientSignalText(signal('notification.template_pending', { severity: 'info' }), []).label).toBe('Şablon bildirimi gönderiliyor');
    expect(clientSignalText(signal('notification.template_pending'), []).label).toBe('Şablon bildiriminin gönderimi tamamlanmadı');
  });

  it('vekâlet hatırlatması gönderilemediğinde sunucunun nedeni korunur; tanınmayan sinyal sunucu metniyle görünür', async () => {
    const panel = await open([
      signal('poa.reminder_delivery_failed', { description: 'Yeniden deneme zamanı henüz gelmedi.' }),
      signal('yeni.sinyal', { label: 'Yeni durum', description: 'Yeni açıklama', actionKey: 'yeni.islem' as never }),
    ]);
    expect(panel).toHaveTextContent('Vekâlet hatırlatması gönderilemedi');
    expect(panel).toHaveTextContent('Yeniden deneme zamanı henüz gelmedi.');
    expect(panel).toHaveTextContent('Yeni durum');
    expect(panel).not.toHaveTextContent('yeni.islem');
  });

  it('başlık, işlem açıklaması ve kapalı neden okunur Türkçedir; durum kodu ekrana çıkmaz', async () => {
    const panel = await open([], [
      action({}),
      action({ key: 'intake.link.create', label: 'Intake bağlantısı oluştur', description: 'typed komut', order: 2 }),
      action({ key: 'intake.link.send', enabled: false, disabledReason: 'Intake bağlantısı gönderimi dispatch ve idempotency sözleşmelerini gerektirir.', requiredState: 'INTAKE_DISPATCH_CONTRACT_READY', order: 3 }),
      action({ key: 'notification.template.send', label: 'Şablon bildirimi gönder', enabled: false, disabledReason: 'Action is disabled by current client workspace policy.', requiredState: 'BILINMEYEN_KOD', order: 4 }),
      action({ key: 'case.open_related', label: 'Bağlı dosyaları aç', enabled: false, disabledReason: undefined, requiredState: 'RELATED_CASE_EMPTY', order: 5 }),
      action({ key: 'poa.reminder.send', label: 'Vekâlet hatırlatması gönder', enabled: false, disabledReason: 'Sunucunun Türkçe nedeni.', requiredState: 'POA_REMINDER_NOT_ELIGIBLE', order: 6 }),
    ]);
    expect(panel).toHaveTextContent('Salt okunur durum ve işlem özeti');
    expect(panel).toHaveTextContent('Müvekkile hazır bir şablonla belge talebi e-postası gönderir.');
    expect(panel).toHaveTextContent('Bilgi formu (Intake) bağlantısı oluştur');
    expect(panel).toHaveTextContent('Var olan bağlantı buradan gönderilemez.');
    expect(panel).toHaveTextContent('Sunucunun Türkçe nedeni.');
    expect(screen.getAllByText('Bu işlem şu anda kapalı.')).toHaveLength(2);
    expect(panel).not.toHaveTextContent(/read-only|typed|allowlist|idempoten|dispatch|dedupe|policy|[A-Z]{3,}_[A-Z]+/);
  });

  it('teknik kapalı nedenlerin kodları ve varsayılan metin sunucudakiyle aynıdır', () => {
    for (const code of ['DOCUMENT_REQUEST_DISPATCH_CONTRACT_READY', 'NOTIFICATION_DISPATCH_CONTRACT_READY', 'CLIENT_EMAIL_MISSING',
      'DOCUMENT_REQUEST_TEMPLATE_MISSING', 'TEMPLATE_NOTIFICATION_TEMPLATE_MISSING', 'INTAKE_DISPATCH_CONTRACT_READY', 'INTAKE_CASE_SELECTION_REQUIRED']) {
      expect(SERVER).toContain(`'${code}'`);
    }
    expect(SERVER).toContain("'Action is disabled by current client workspace policy.'");
  });
});
