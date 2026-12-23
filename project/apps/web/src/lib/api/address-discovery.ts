/**
 * Address Discovery API - Address research endpoints
 */

import { apiClient } from './client';
import type {
  ClientInfoRequestDTO,
  CreateClientInfoRequestDTO,
  UyapQueryDTO,
  CreateUyapQueryDTO,
  InstitutionLetterDTO,
  CreateInstitutionLetterDTO,
  CrossFileMatch,
  AddressResearchDTO,
} from './types';

/**
 * F08 R03 PR-2 — bilgi talebi gönderim hatasının kullanıcıya gösterilecek karşılığı.
 *
 * Sunucu üç AYRI neden kodu döner; her biri ayrı metin alır ve yalnız KESİN başarısızlıkta
 * yeniden gönderim önerilir. Belirsiz sonuçta ya da "gönderildi ama kaydedilemedi" durumunda
 * e-posta alıcıya ulaşmış olabilir: yeniden gönderim formu kendiliğinden açılmaz.
 */
export type ClientInfoRequestSendFailureKind = 'failed' | 'indeterminate' | 'sent_not_recorded' | 'other';

export interface ClientInfoRequestSendFailure {
  kind: ClientInfoRequestSendFailureKind;
  text: string;
  /** Yalnız kesin başarısızlıkta true: kullanıcı düzeltip yeniden gönderebilir. */
  allowRetry: boolean;
}

export function describeClientInfoRequestSendFailure(error: unknown): ClientInfoRequestSendFailure {
  const body = typeof error === 'object' && error !== null && 'body' in error
    ? (error as { body?: { reasonCode?: unknown; intakeLinkRevoked?: unknown; message?: unknown; emailProviderUnavailable?: unknown } }).body
    : undefined;
  const status = typeof error === 'object' && error !== null && typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status
    : null;
  const link = body?.intakeLinkRevoked === true
    ? ' Bu girişim için üretilen form bağlantısı iptal edildi.'
    : body?.intakeLinkRevoked === false
      ? ' Bu girişim için üretilen form bağlantısı iptal edilemedi; bağlantıyı müvekkil ekranından elle iptal edin.'
      : '';
  switch (body?.reasonCode) {
    case 'CLIENT_INFO_REQUEST_NO_RECIPIENT':
      // F08 K3: yalnız müvekkil kartında kayıtlı adrese gönderilir; pencereye adres yazmak sonuç vermez.
      return {
        kind: 'other',
        allowRetry: false,
        text: 'Müvekkil kartında kayıtlı e-posta adresi yok; hiçbir e-posta gönderilmedi. Önce müvekkil kartına e-posta adresi ekleyin.',
      };
    case 'CLIENT_INFO_REQUEST_EMAIL_FAILED': {
      // Y-62: nedeni (geçici arıza, ayar eksiği, kapalı gönderim) sunucu bilir; iletisi gösterilir, form bağlantısının
      // akıbetini de taşır. Ne yapılacağını söylemiyorsa bugünkü öneri eklenir.
      const message = typeof body?.message === 'string' ? body.message.trim() : '';
      if (body?.emailProviderUnavailable === true) {
        // Sorun adreste değil yapılandırmada: düzeltme penceresi açmak kullanıcıyı yanıltır.
        return {
          kind: 'failed',
          allowRetry: false,
          text: message ? (/sistem yöneticisi/i.test(message) ? message : `${message} Sistem yöneticisine bildirin.`)
            : 'E-posta gönderimi bu ortamda yapılandırılmamış; hiçbir e-posta gönderilmedi ve talep kaydı oluşturulmadı. Sistem yöneticisine bildirin.',
        };
      }
      return {
        kind: 'failed',
        allowRetry: true,
        text: !message ? `E-posta gönderilemedi; talep kaydı oluşturulmadı. Alıcı adresini kontrol edip yeniden gönderebilirsiniz.${link}`
          : message.includes('tekrar deneyin') ? message
          : `${message} Alıcı adresini kontrol edip yeniden gönderebilirsiniz.`,
      };
    }
    case 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE':
      return {
        kind: 'indeterminate',
        allowRetry: false,
        text: `Gönderim sonucu doğrulanamadı; e-posta alıcıya ulaşmış olabilir. Talep kaydı oluşturulmadı. Yeniden göndermeden önce alıcıyla teyit edin.${link}`,
      };
    case 'CLIENT_INFO_REQUEST_SENT_BUT_NOT_RECORDED':
      return {
        kind: 'sent_not_recorded',
        allowRetry: false,
        text: `E-posta gönderildi ancak talep kaydı oluşturulamadı. Yeniden göndermeyin; alıcıyla teyit edin ve sistem yöneticisine bildirin.${link}`,
      };
    default: {
      // Sunucu isteği açıkça reddettiyse (4xx) hiçbir şey gönderilmemiştir: sunucunun kendi
      // açıklaması gösterilir; doğrulama katmanının ham (dizi / yabancı dil) metni gösterilmez.
      if (status !== null && status >= 400 && status < 500) {
        const message = typeof body?.message === 'string' && body.message.trim()
          ? body.message
          : 'Talep kabul edilmedi; hiçbir e-posta gönderilmedi. Bilgileri kontrol edip yeniden deneyin.';
        return { kind: 'other', allowRetry: false, text: message };
      }
      // Yanıt alınamadı (ağ kesintisi / zaman aşımı) ya da neden kodu taşımayan sunucu hatası:
      // istek sunucuya ulaşmış ve e-posta gitmiş olabilir. Sonuç BİLİNMİYOR sayılır; taşıma
      // katmanının ham metni gösterilmez ve yeniden gönderim kendiliğinden açılmaz.
      return {
        kind: 'indeterminate',
        allowRetry: false,
        text: 'Sunucudan sonuç alınamadı; e-postanın gönderilip gönderilmediği bilinmiyor. Yeniden göndermeden önce talep listesini kontrol edin ve alıcıyla teyit edin.',
      };
    }
  }
}

export const addressDiscoveryApi = {
  // Client Info Request
  async createClientInfoRequest(data: CreateClientInfoRequestDTO) {
    return apiClient.request<ClientInfoRequestDTO>('/address-discovery/client-info-request', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  /**
   * F08 R03 (§3.5): talep penceresinin varsayılan alıcısı — sunucunun kanonik çözümleyicisinin
   * seçeceği adres (birincil e-posta satırı → uygun e-posta satırı → müvekkil e-postası).
   * Kayıtlı adres yoksa `emailTo` null döner. Yetki gönderimle aynıdır.
   */
  async getClientInfoRequestDefaultRecipient(caseId: string, clientId: string) {
    return apiClient.request<{ emailTo: string | null }>(
      `/address-discovery/client-info-request/case/${encodeURIComponent(caseId)}/default-recipient?clientId=${encodeURIComponent(clientId)}`,
    );
  },

  async getClientInfoRequests(caseId: string) {
    return apiClient.request<ClientInfoRequestDTO[]>(`/address-discovery/client-info-request/case/${caseId}`);
  },

  async updateClientInfoRequest(id: string, data: Partial<ClientInfoRequestDTO>) {
    return apiClient.request<ClientInfoRequestDTO>(`/address-discovery/client-info-request/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async resendClientInfoRequest(id: string) {
    return apiClient.request<ClientInfoRequestDTO>(`/address-discovery/client-info-request/${id}/resend`, {
      method: 'POST',
    });
  },

  // UYAP Queries
  async createUyapQuery(data: CreateUyapQueryDTO) {
    return apiClient.request<UyapQueryDTO>('/address-discovery/uyap-query', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async getUyapQueries(caseDebtorId: string) {
    return apiClient.request<UyapQueryDTO[]>(`/address-discovery/uyap-query/debtor/${caseDebtorId}`);
  },

  async updateUyapQueryResponse(id: string, data: { addressesFound: number; responseData?: any; notes?: string }) {
    return apiClient.request<UyapQueryDTO>(`/address-discovery/uyap-query/${id}/response`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async getUyapQueryTypes() {
    return apiClient.request<any[]>('/address-discovery/uyap-query/types');
  },

  // Institution Letters
  async createInstitutionLetter(data: CreateInstitutionLetterDTO) {
    return apiClient.request<InstitutionLetterDTO>('/address-discovery/institution-letter', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async getInstitutionLetters(caseDebtorId: string) {
    return apiClient.request<InstitutionLetterDTO[]>(`/address-discovery/institution-letter/debtor/${caseDebtorId}`);
  },

  async updateInstitutionLetter(id: string, data: Partial<InstitutionLetterDTO>) {
    return apiClient.request<InstitutionLetterDTO>(`/address-discovery/institution-letter/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async sendInstitutionLetter(id: string) {
    return apiClient.request<InstitutionLetterDTO>(`/address-discovery/institution-letter/${id}/send`, {
      method: 'POST',
    });
  },

  async recordInstitutionLetterResponse(id: string, data: { addressesFound: number; responseNotes?: string }) {
    return apiClient.request<InstitutionLetterDTO>(`/address-discovery/institution-letter/${id}/response`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  // Cross-File
  async findSameDebtor(debtorId: string) {
    return apiClient.request<CrossFileMatch[]>(`/address-discovery/cross-file/${debtorId}`);
  },

  async getCrossFileAddresses(debtorId: string, excludeCaseId: string) {
    return apiClient.request<any[]>(`/address-discovery/cross-file/${debtorId}/addresses?excludeCaseId=${excludeCaseId}`);
  },

  async copyAddressFromOtherCase(debtorId: string, addressId: string, targetCaseId: string) {
    return apiClient.request<any>('/address-discovery/cross-file/copy-address', {
      method: 'POST',
      body: JSON.stringify({ debtorId, addressId, targetCaseId }),
    });
  },

  // Confidence Score
  async getConfidenceScore(addressId: string) {
    return apiClient.request<{ score: number }>(`/address-discovery/confidence/${addressId}`);
  },

  async recalculateConfidenceScore(addressId: string) {
    return apiClient.request<{ score: number }>(`/address-discovery/confidence/${addressId}/recalculate`, {
      method: 'POST',
    });
  },

  // Research Status
  async getResearchStatus(caseDebtorId: string) {
    return apiClient.request<AddressResearchDTO>(`/address-discovery/research/${caseDebtorId}`);
  },

  async startResearch(caseDebtorId: string) {
    return apiClient.request<AddressResearchDTO>(`/address-discovery/research/${caseDebtorId}/start`, {
      method: 'POST',
    });
  },

  async completeResearch(caseDebtorId: string) {
    return apiClient.request<AddressResearchDTO>(`/address-discovery/research/${caseDebtorId}/complete`, {
      method: 'POST',
    });
  },

  async getResearchSuggestions(caseDebtorId: string) {
    return apiClient.request<any[]>(`/address-discovery/research/${caseDebtorId}/suggestions`);
  },

  async getResearchTimeline(caseDebtorId: string) {
    return apiClient.request<any[]>(`/address-discovery/research/${caseDebtorId}/timeline`);
  },
};
