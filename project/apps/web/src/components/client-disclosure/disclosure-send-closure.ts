import {
  OFFICE_DISCLOSURE_SEND_CLOSURE_STATES,
  type OfficeDisclosureDetail,
  type OfficeDisclosureSendClosure,
} from '@/lib/api/client-financial-disclosure';

/**
 * F09 K1 / K2 — sunucunun kapatma bilgisini savunmalı okur. Alan yoksa (eski sunucu) ya da durum tanınmıyorsa ekran,
 * gönderimin kapatılabileceğini kendisi varsaymaz.
 */
export function readDisclosureSendClosure({ sendClosure }: Pick<OfficeDisclosureDetail, 'sendClosure'>): OfficeDisclosureSendClosure | null {
  if (!sendClosure || !OFFICE_DISCLOSURE_SEND_CLOSURE_STATES.includes(sendClosure.state)) return null;
  return {
    state: sendClosure.state,
    canClose: sendClosure.canClose === true,
    availableAt: typeof sendClosure.availableAt === 'string' ? sendClosure.availableAt : null,
    // Yalnız açık `false` "ulaşmadı" demektir; alan eksikse kullanıcı uyarılır.
    mayHaveReachedClient: sendClosure.mayHaveReachedClient !== false,
  };
}
