'use client';

import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { disclosureClientInactiveText } from './disclosure-client-inactive';
import { disclosureSamePersonApprovalText } from './disclosure-same-person-approval';
import { Button, Card, Spinner } from '@hukuk/ui';
import { History } from 'lucide-react';
import {
  clientFinancialDisclosureApi,
  type OfficeDisclosureActionCapabilities,
  type OfficeDisclosureDetail,
  type OfficeDisclosureTimelineEvent,
  type OfficeDisclosureTimelineEventType,
} from '@/lib/api/client-financial-disclosure';

const eventLabel: Record<OfficeDisclosureTimelineEventType, string> = {
  VERSION_CREATED: 'Bildirim sürümü oluşturuldu',
  CORRECTION_DRAFT_CREATED: 'Düzeltme taslağı açıldı',
  OFFICE_APPROVAL_REQUESTED: 'Ofis onayı istendi',
  OFFICE_APPROVED: 'Ofis onayı tamamlandı',
  CONTENT_APPROVAL_REQUESTED: 'İçerik ve alıcı onayı istendi',
  CONTENT_APPROVED: 'İçerik ve alıcı onayı tamamlandı',
  SEND_REQUESTED: 'Gönderim işlemi başlatıldı',
  PROVIDER_ACCEPTED: 'E-posta sağlayıcısı kabul etti',
  SEND_FAILED: 'Gönderim işlemi başarısız oldu',
  PUBLISHED: 'Bildirim yayımlandı',
  REVERSED: 'Bildirim ters kayıtla kapatıldı',
  SUPERSEDED: 'Bildirim yeni sürümle değiştirildi',
  CANCELLED: 'Bildirim iptal edildi',
  SEND_CLOSED: 'Gönderim gerekçeyle kapatıldı',
};

const actorLabel = (event: OfficeDisclosureTimelineEvent) => {
  if (event.actor === 'OFFICE_USER') return 'Büro kullanıcısı';
  return ['PUBLISHED', 'REVERSED', 'SUPERSEDED'].includes(event.type)
    ? 'Kullanıcı atfı kaydedilmemiş' : 'Sistem';
};

const displayDate = (value: string) => new Date(value).toLocaleString('tr-TR');

/**
 * X1-B05: Timeline yalnız PRE01 curated projection'ını gösterir. Retry görünürlüğü
 * server capability'sinden gelir ve mevcut idempotency-bound backend komutunu tüketir.
 */
export function DisclosureAuditPanel({
  clientId,
  versionId,
  delivery,
  actions,
}: {
  clientId: string;
  versionId: string;
  delivery: OfficeDisclosureDetail['delivery'];
  actions: OfficeDisclosureActionCapabilities;
}) {
  const queryClient = useQueryClient();
  const contextKey = `${clientId}/${versionId}`;
  const currentContext = useRef(contextKey);
  currentContext.current = contextKey;
  const [notice, setNotice] = useState<{ contextKey: string; text: string } | null>(null);
  const [error, setError] = useState<{ contextKey: string; text: string } | null>(null);
  const timeline = useQuery({
    queryKey: ['client-financial-disclosures', 'office-timeline', clientId, versionId],
    queryFn: () => clientFinancialDisclosureApi.getTimeline(clientId, versionId),
  });
  const retry = useMutation({
    mutationFn: (command: { contextKey: string; versionId: string }) => clientFinancialDisclosureApi.retryPublication(command.versionId),
    onMutate: () => {
      setNotice(null);
      setError(null);
    },
    onSuccess: async (result, command) => {
      if (currentContext.current === command.contextKey) {
        if (result?.status === 'PUBLISHED') setNotice({ contextKey: command.contextKey, text: 'Bildirim yayımlandı; sağlayıcı kabulü posta kutusuna teslim veya okunma kanıtı değildir.' });
        else setError({ contextKey: command.contextKey, text: 'Bildirim yayımlanmadı; güncel gönderim durumu kontrol edilmelidir.' });
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['client-financial-disclosures', 'office-list', clientId],
        }),
        queryClient.invalidateQueries({
          queryKey: ['client-financial-disclosures', 'office-detail', clientId, versionId],
        }),
        queryClient.invalidateQueries({
          queryKey: ['client-financial-disclosures', 'office-history', clientId],
        }),
        queryClient.invalidateQueries({
          queryKey: ['client-financial-disclosures', 'office-timeline', clientId, versionId],
        }),
      ]);
    },
    onError: (cause, command) => {
      // Provider/backend ayrıntısı ve teknik hata kimlikleri office UI'a taşınmaz.
      // Metin gönderim hakkında hüküm vermez: sağlayıcı kabul edip yayın kapısı düşmüş ya da hiç gönderim denenmemiş olabilir.
      if (currentContext.current === command.contextKey) setError({ contextKey: command.contextKey, text: disclosureClientInactiveText(cause) ?? disclosureSamePersonApprovalText(cause) ?? 'İşlem tamamlanamadı; güncel gönderim durumu kontrol edilmelidir.' });
      // Hata dönse de sunucuda kabul kanıtı yazılmış olabilir; ekran eski hâlde kalmasın.
      void Promise.all(['office-list', 'office-history'].map((surface) =>
        queryClient.invalidateQueries({ queryKey: ['client-financial-disclosures', surface, clientId] }),
      ).concat(['office-detail', 'office-timeline'].map((surface) =>
        queryClient.invalidateQueries({ queryKey: ['client-financial-disclosures', surface, clientId, versionId] }),
      )));
    },
  });

  const deliveryFailed = delivery.state === 'FAILED_RETRY_AVAILABLE';
  const accepted = delivery.state === 'PROVIDER_ACCEPTED';

  return (
    <Card className="p-4">
      <h2 className="flex items-center gap-2 text-base font-semibold">
        <History className="h-4 w-4" aria-hidden /> Audit zaman çizelgesi
      </h2>
      <p className="mt-1 text-sm text-gray-500">
        Bildirim yaşam döngüsünün kullanıcı ve sistem olayları.
      </p>

      {deliveryFailed ? (
        <div role="alert" className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          E-posta sağlayıcısının bildirimi kabul etmediği doğrulandı.
          {actions.canRetryPublication ? ' İçerik ve alıcı mühürü korunarak kontrollü retry başlatılabilir.' : null}
        </div>
      ) : null}

      {delivery.state === 'RECONCILIATION_REQUIRED' ? (
        <div role="alert" className="mt-3 text-amber-900">Gönderim sonucu belirsiz; uzlaştırma için kanıt gerekiyor. Yeniden gönderim ve yayınlama engelli.</div>
      ) : null}
      {accepted ? <p className="mt-3">Sağlayıcı kabul kanıtı kayıtlı. Yayınlama yeniden e-posta gönderilmeden tamamlanabilir.</p> : null}
      {(deliveryFailed || accepted) && actions.canRetryPublication ? (
        <Button
          size="sm"
          variant="outline"
          className="mt-3"
          disabled={retry.isPending}
          onClick={() => retry.mutate({ contextKey, versionId })}
        >
          {retry.isPending ? <Spinner className="h-4 w-4" /> : accepted ? 'Yeniden göndermeden yayınlamayı tamamla' : 'Kontrollü gönderim retry’ını başlat'}
        </Button>
      ) : null}

      {notice?.contextKey === contextKey ? <p role="status" className="mt-3 text-sm text-emerald-700">{notice.text}</p> : null}
      {error?.contextKey === contextKey ? <p role="alert" className="mt-3 text-sm text-red-700">{error.text}</p> : null}

      {timeline.isLoading ? <Spinner data-testid="financial-disclosure-timeline-loading" /> : null}
      {timeline.isError ? (
        <p role="alert" className="mt-3 text-sm text-red-700">
          Audit zaman çizelgesi yüklenemedi.
        </p>
      ) : null}
      {timeline.isSuccess ? (
        timeline.data.events.length === 0 ? (
          <p className="mt-3 text-sm text-gray-500">Audit olayı bulunmuyor.</p>
        ) : (
          <ol className="mt-3 space-y-2">
            {timeline.data.events.map((event, index) => (
              <li key={`${event.type}-${event.occurredAt}-${index}`} className="rounded-md border p-3 text-sm">
                <p className="font-medium">{eventLabel[event.type]}</p>
                <p className="mt-1 text-gray-500">
                  {actorLabel(event)} · {displayDate(event.occurredAt)}
                </p>
              </li>
            ))}
          </ol>
        )
      ) : null}
    </Card>
  );
}
