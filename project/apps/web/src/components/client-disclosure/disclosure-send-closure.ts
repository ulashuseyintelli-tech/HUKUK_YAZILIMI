import { apiClient } from '@/lib/api/client';
import type { OfficeDisclosureStatus } from '@/lib/api/client-financial-disclosure';

/**
 * F09 K1 / K2 — gönderimin kapatılması: sunucunun kapatma alanlarını okur ve kapatma komutunu gönderir.
 *
 * Alanlar ortak okuma tiplerinde (`lib/api/client-financial-disclosure`) henüz yoktur, bu yüzden savunmalı okunur.
 * Alan yoksa ya da durum tanınmıyorsa ekran, gönderimin kapatılabileceğini kendisi varsaymaz.
 */
const SEND_CLOSURE_STATES = ['AVAILABLE', 'SEND_IN_PROGRESS', 'PROVIDER_ACCEPTED', 'CLOSED'] as const;

export interface DisclosureSendClosure {
  readonly state: (typeof SEND_CLOSURE_STATES)[number];
  readonly canClose: boolean;
  readonly availableAt: string | null;
  readonly mayHaveReachedClient: boolean;
}

export function readDisclosureSendClosure(detail: object): DisclosureSendClosure | null {
  const value = (detail as { sendClosure?: Record<string, unknown> | null }).sendClosure;
  const state = SEND_CLOSURE_STATES.find((known) => known === value?.state);
  if (!value || !state) return null;
  return {
    state,
    canClose: value.canClose === true,
    availableAt: typeof value.availableAt === 'string' ? value.availableAt : null,
    // Yalnız açık `false` "ulaşmadı" demektir; alan eksikse kullanıcı uyarılır.
    mayHaveReachedClient: value.mayHaveReachedClient !== false,
  };
}

/** `CANCELLED` sürüm iptal mi edildi, gönderimi mi kapatıldı? */
export const isDisclosureSendClosed = (item: object): boolean => (item as { sendClosed?: unknown }).sendClosed === true;

/** `expectedStatus` ekranın gördüğü durumdur; kayıtla tutmazsa sunucu 409 döner ve hiçbir şey değişmez. */
export async function closeDisclosureSend(versionId: string, reason: string, expectedStatus: OfficeDisclosureStatus): Promise<void> {
  const { data } = await apiClient.post<{ disclosureVersionId: string; status: string } | null>(
    `/client-financial-disclosures/${encodeURIComponent(versionId)}/close-send`, { reason, expectedStatus });
  if (data?.disclosureVersionId !== versionId || data.status !== 'CANCELLED') {
    throw new Error('Disclosure send closure result unavailable');
  }
}
