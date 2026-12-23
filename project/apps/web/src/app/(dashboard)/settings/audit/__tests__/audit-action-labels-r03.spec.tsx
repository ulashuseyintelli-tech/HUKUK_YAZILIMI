import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AuditLogPage from '../page';
import { api } from '@/lib/api';

vi.mock('@/lib/api', () => ({ api: { get: vi.fn() } }));
afterEach(() => cleanup());

/** FINAL-R03 Z — sunucunun yeni denetim eylemleri (Z-3 şablon yükleme, F07 K11 onay değişimi) kod olarak değil Türkçe adıyla görünür. */
describe('Denetim kayıtları — yeni eylemlerin adları', () => {
  it.each([
    ['MESSAGE_TEMPLATE_DEFAULTS_LOADED', 'MESSAGE_TEMPLATE', 'Varsayılan şablonlar yüklendi', 'Mesaj şablonu'],
    ['OFFICE_APPROVAL_SUPERSEDED', 'OFFICE_APPROVAL', 'Onay talebi yenisiyle değişti', 'Onay talebi'],
    ['OFFICE_APPROVAL_CANCELLED', 'OFFICE_APPROVAL', 'Onay talebi iptal edildi', 'Onay talebi'],
  ])('%s', async (action, entityType, actionText, entityText) => {
    const log = {
      id: 'k1', action, entityType, createdAt: '2026-12-01T10:00:00.000Z',
      safeProjection: { action, entityType, entityId: null, actor: { id: 'u1', displayName: 'Sentetik Kişi' }, description: null, rawValuePresence: { metadata: false, oldValues: false, newValues: false } },
    };
    vi.mocked(api.get).mockResolvedValue({ data: { logs: [log], totalPages: 1 } });
    render(<AuditLogPage />);
    const row = (await screen.findByText('Sentetik Kişi')).closest('tr')!;
    expect(row.textContent).toContain(`${actionText} - ${entityText}`);
    expect(row.textContent).not.toContain(action);
    expect(row.textContent).not.toContain(entityType);
  });
});
