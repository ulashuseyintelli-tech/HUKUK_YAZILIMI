'use client';

import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Card, Spinner } from '@hukuk/ui';
import { FileClock, FileText } from 'lucide-react';
import {
  clientFinancialDisclosureApi,
  type OfficeDisclosureDetail,
  type OfficeDisclosureSummary,
} from '@/lib/api/client-financial-disclosure';
import { ClientFinanceScopeNote } from '@/components/scope/ClientFinanceScopeNote';
import type { DisclosureCommandOutcome } from './disclosure-command-outcome';
import { DisclosureCorrectionPanel } from './DisclosureCorrectionPanel';
import { DISCLOSURE_ACCEPTED_CLIENT_INACTIVE_TEXT, DISCLOSURE_CLIENT_INACTIVE_TEXT } from './disclosure-client-inactive';
import { DISCLOSURE_FINANCE_AUTHORITY_TEXT, DISCLOSURE_IDENTITY_UNPROVEN_TEXT, DISCLOSURE_LAWYER_REQUIRED_TEXT, DISCLOSURE_SAME_PERSON_APPROVAL_TEXT } from './disclosure-same-person-approval';
import { DisclosureCancelPanel } from './DisclosureCancelPanel';
import { DisclosureSendClosurePanel } from './DisclosureSendClosurePanel';
import { readDisclosureSendClosure } from './disclosure-send-closure';
import { DisclosureSectionClosed, SECTION_CLOSED, readUnlessSectionClosed } from './DisclosureSectionClosed';
import { DisclosureStatusBadge, isDisclosureDeliveryUnverified } from './DisclosureStatusBadge';
import { DisclosurePreparationPanel } from './DisclosurePreparationPanel';
import { DisclosurePreviewPanel } from './DisclosurePreviewPanel';
import { DisclosureApprovalPanel } from './DisclosureApprovalPanel';
import { DisclosureAuditPanel } from './DisclosureAuditPanel';

const displayDate = (value?: string | null) =>
  value ? new Date(value).toLocaleString('tr-TR') : '—';

const displayAmount = (value: string, currency: string) => `${value} ${currency}`;

function CurrentEffectiveMark({ active }: { active: boolean }) {
  return active ? (
    <span className="inline-flex rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800">
      Güncel geçerli sürüm
    </span>
  ) : null;
}

/**
 * Kaynak uyarısı: sunucunun okuma anında türettiği `sourceStatus` değerini gösterir; ekran durumu kendi tahmin etmez.
 * Yalnız büro ekranındadır. Müvekkile otomatik bildirim ya da otomatik geri alma yapılmaz; metin bunu açıkça söyler.
 */
function SourceChangedWarning({ detail }: { detail: OfficeDisclosureDetail }) {
  if (detail.sourceStatus !== 'CHANGED') return null;
  // Sunucudaki mevcut kural: gönderimi bekleyen düzeltme sürümü varken önceki yayımlanmış bildirim geri alınamaz.
  // Uyarı, reddedilecek bir işleme yönlendirmemek için bunu iki sürümde de açıkça söyler (çıkış: düzeltmenin yayınını tamamlamak ya da gönderimini kapatmak, F09 K1).
  const publishedMessage = detail.supersededByVersionId
    ? 'Bu bildirimin dayandığı tahsilat veya dağıtım kaydı yayından sonra değişti. Müvekkile otomatik bilgilendirme yapılmadı ve bildirim kendiliğinden geri alınmadı. Bu bildirim için hazırlanmış bir düzeltme sürümü var; düzeltme sürümünün gönderimi beklemedeyken bu bildirim geri alınamaz.'
    : 'Bu bildirimin dayandığı tahsilat veya dağıtım kaydı yayından sonra değişti. Müvekkile otomatik bilgilendirme yapılmadı ve bildirim kendiliğinden geri alınmadı; geri alma gerekip gerekmediğini değerlendirin.';
  const pendingCorrectionNote =
    detail.status === 'SEND_PENDING' && detail.supersedesVersionId
      ? ' Önceki yayımlanmış bildirim müvekkil portalında güncel kalır; bu düzeltme sürümünün gönderimi beklemedeyken önceki bildirim geri alınamaz.'
      : '';
  const message =
    detail.status === 'PUBLISHED'
      ? publishedMessage
      : (detail.delivery.state === 'PROVIDER_ACCEPTED'
          ? 'Bu bildirimin dayandığı tahsilat veya dağıtım kaydı değişti. Bildirim e-postası gönderim için sağlayıcı tarafından kabul edildi, ancak kaynak kayıt tutmadığı için yayın tamamlanmadı; bildirim müvekkil portalında görünmüyor ve e-posta yeniden gönderilmez.'
          : 'Bu bildirimin dayandığı tahsilat veya dağıtım kaydı değişti. Kaynak kayıt yeniden tutarlı olmadıkça bu sürüm onaylanamaz ve yayınlanamaz.') +
        pendingCorrectionNote;
  return (
    <p
      role="alert"
      data-testid="financial-disclosure-source-changed"
      className="rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900"
    >
      {message}
    </p>
  );
}

/**
 * F09 K5 — tutarı değişmeyen düzeltmede engellemeyen uyarı: karar düğmelerinin üstünde durur, hiçbirini kapatmaz.
 * Karşılaştırma sunucudadır; alanı göndermeyen eski sunucuda uyarı yazılmaz.
 */
function AmountsUnchangedNotice({ detail }: { detail: OfficeDisclosureDetail }) {
  if (detail.correctionAmountsUnchanged !== true) return null;
  return (
    <p
      role="note"
      data-testid="financial-disclosure-amounts-unchanged"
      className="rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900"
    >
      Tutarlar değişmedi. Bu düzeltmedeki tutarlar, yerine geçeceği bildirimle aynı; müvekkil aynı tutarlı iki bildirim
      alabilir. Düzeltmenin gerekli olduğunu kontrol edin; bu uyarı onayı ve yayını engellemez.
    </p>
  );
}

function DisclosureList({
  items,
  selectedVersionId,
  onSelect,
}: {
  items: readonly OfficeDisclosureSummary[];
  selectedVersionId: string | null;
  onSelect: (item: OfficeDisclosureSummary) => void;
}) {
  return (
    <Card className="p-4">
      <h2 className="flex items-center gap-2 text-base font-semibold">
        <FileText className="h-4 w-4" aria-hidden /> Finansal bildirimler
      </h2>
      <ClientFinanceScopeNote className="mt-1" />
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-gray-500">
              <th className="py-2 pr-3">Büro dosya no</th>
              <th className="py-2 pr-3">Müvekkil</th>
              <th className="py-2 pr-3">Sürüm</th>
              <th className="py-2 pr-3">Durum</th>
              <th className="py-2 pr-3">Müvekkil net</th>
              <th className="py-2">Güncelleme</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.versionId} className="border-b last:border-0">
                <td className="py-2 pr-3">
                  <button
                    type="button"
                    className="font-medium text-blue-700 hover:underline"
                    aria-pressed={selectedVersionId === item.versionId}
                    aria-label={`${item.officeFileNumber} numaralı finansal bildirimi aç`}
                    onClick={() => onSelect(item)}
                  >
                    {item.officeFileNumber}
                  </button>
                </td>
                <td className="py-2 pr-3">{item.clientName}</td>
                <td className="py-2 pr-3">v{item.version}</td>
                <td className="py-2 pr-3">
                  <div className="flex flex-wrap gap-1">
                    <DisclosureStatusBadge status={item.status} sendClosed={item.sendClosed === true}
                      deliveryUnverified={isDisclosureDeliveryUnverified(item)} />
                    <CurrentEffectiveMark active={item.isCurrentEffective} />
                  </div>
                </td>
                <td className="py-2 pr-3">{displayAmount(item.clientNetAmount, item.currency)}</td>
                <td className="py-2">{displayDate(item.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

export function FinancialDisclosureWorkspace({ clientId }: { clientId: string }) {
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ['client-financial-disclosures', 'office-list', clientId],
    queryFn: () => readUnlessSectionClosed(clientFinancialDisclosureApi.list(clientId)),
  });

  const sectionClosed = list.data === SECTION_CLOSED;
  const listed = list.data === SECTION_CLOSED ? undefined : list.data?.items;

  // F09 R03 PR-3: liste her bildirimin yalnız SON sürümünü taşır. İptal edilen bir düzeltme taslağından sonra
  // güncel kalan önceki sürüm ancak sürüm geçmişinden açılabilir; geçmişten seçilen sürüm, kökü bu müvekkilin
  // listesinde bulunduğu sürece seçili kalır.
  const [historySelection, setHistorySelection] = useState<{ versionId: string; disclosureId: string } | null>(null);

  // Route parametresi değişirse eski müvekkilin seçimi yeni scope'a taşınmaz.
  const selection: { versionId: string; disclosureId: string } | null =
    listed?.find((item) => item.versionId === selectedVersionId) ??
    (historySelection && historySelection.versionId === selectedVersionId &&
      listed?.some((item) => item.disclosureId === historySelection.disclosureId)
      ? historySelection
      : null) ??
    listed?.[0] ??
    null;

  const detail = useQuery({
    queryKey: ['client-financial-disclosures', 'office-detail', clientId, selection?.versionId],
    queryFn: () => clientFinancialDisclosureApi.getDetail(clientId, selection!.versionId),
    enabled: Boolean(selection),
  });

  const history = useQuery({
    queryKey: ['client-financial-disclosures', 'office-history', clientId, selection?.disclosureId],
    queryFn: () => clientFinancialDisclosureApi.getHistory(clientId, selection!.disclosureId),
    enabled: Boolean(selection),
  });

  // F09 Y-32: komutun sonucu burada tutulur; yüzeyler yenilenince panel kalksa da ileti yenilemeye ya da sonraki sonuca
  // kadar kalır. Sonuç hangi bildirime aitse onun adıyla yazılır, başka müvekkilin ekranına taşınmaz.
  const [outcome, setOutcome] = useState<(DisclosureCommandOutcome & { label: string }) | null>(null);
  const scope = useRef({ clientId, items: listed });
  scope.current = { clientId, items: listed };
  const reportOutcome = (label: string) => (result: DisclosureCommandOutcome) => {
    if (scope.current.clientId !== result.clientId) return;
    setOutcome({ ...result, label });
    const opened = result.openVersionId;
    // Kullanıcı bu arada başka bir bildirimi açtıysa seçimi değiştirilmez.
    if (opened) setSelectedVersionId((selected) =>
      selected !== null && selected !== result.versionId && scope.current.items?.some((item) => item.versionId === selected)
        ? selected : opened);
  };
  const shownOutcome = outcome?.clientId === clientId ? outcome : null;

  // PR-1.1 — HAZIRLAMA PANELİ HER DURUMDA RENDER EDİLİR.
  //
  // ÖNCEKİ KUSUR: liste boş/yükleniyor/hatalı iken fonksiyon ERKEN DÖNÜYOR ve
  // <DisclosurePreparationPanel/> hiç mount olmuyordu. Hazırlama paneli ise bir
  // müvekkilin İLK bildirimini oluşturmanın TEK yoluydu → tavuk-yumurta kilidi:
  // ilk finansal bildirim ofis yüzeyinden HİÇBİR ZAMAN oluşturulamıyordu
  // (ağ izinde preparation-sources çağrısı hiç görünmüyordu).
  //
  // Liste yüzeyi ile hazırlama yüzeyi BAĞIMSIZDIR: liste endpoint'i hata verse bile
  // hazırlama kullanılabilir kalır. Yetki sınırları backend'de; burada değişmez.
  const listSurface = list.isLoading ? (
    <Spinner data-testid="financial-disclosures-loading" />
  ) : sectionClosed ? (
    <DisclosureSectionClosed />
  ) : list.isError || !listed ? (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">
      Finansal bildirimler yüklenemedi. Yetki ve müvekkil kapsamını kontrol edin.
    </div>
  ) : listed.length === 0 ? (
    <Card className="p-4">
      <h2 className="font-semibold">Finansal bildirimler</h2>
      <ClientFinanceScopeNote className="mt-1" />
      <p className="mt-2 text-sm text-gray-500">Bu müvekkil için finansal bildirim bulunmuyor.</p>
    </Card>
  ) : null;

  const items = list.isSuccess && listed ? listed : [];

  return (
    <div className="space-y-4">
      <div aria-live="polite" data-testid="financial-disclosure-outcome">
        {shownOutcome ? (
          <p
            role={shownOutcome.error ? 'alert' : undefined}
            className={`rounded border p-3 text-sm ${shownOutcome.error ? 'border-red-200 bg-red-50 text-red-800' : 'border-emerald-200 bg-emerald-50 text-emerald-900'}`}
          >
            <span className="font-medium">{shownOutcome.label}:</span> {shownOutcome.text}
          </p>
        ) : null}
      </div>

      {sectionClosed ? null : <DisclosurePreparationPanel clientId={clientId} />}

      {listSurface}

      {items.length > 0 ? (
        <DisclosureList
          items={items}
          selectedVersionId={selection?.versionId ?? null}
          onSelect={(item) => setSelectedVersionId(item.versionId)}
        />
      ) : null}

      {selection ? (
        <DisclosurePreviewPanel clientId={clientId} versionId={selection.versionId} />
      ) : null}

      {detail.isSuccess && (detail.data.actions.canReverse || detail.data.actions.canCreateCorrection || detail.data.supersededByVersionId) ? (
        <DisclosureCorrectionPanel key={`correction-${clientId}-${detail.data.versionId}`} clientId={clientId}
          versionId={detail.data.versionId} actions={detail.data.actions} successorVersionId={detail.data.supersededByVersionId}
          onSelectVersion={setSelectedVersionId}
          onResult={reportOutcome(`${detail.data.officeFileNumber} · v${detail.data.version}`)} />
      ) : null}

      {detail.isSuccess ? (
        <DisclosureCancelPanel key={`cancel-${clientId}-${detail.data.versionId}`} clientId={clientId}
          versionId={detail.data.versionId} status={detail.data.status} actions={detail.data.actions}
          onSelectVersion={setSelectedVersionId}
          onResult={reportOutcome(`${detail.data.officeFileNumber} · v${detail.data.version}`)} />
      ) : null}

      {detail.isSuccess ? (
        <DisclosureSendClosurePanel key={`send-closure-${clientId}-${detail.data.versionId}`} clientId={clientId}
          versionId={detail.data.versionId} status={detail.data.status} closure={readDisclosureSendClosure(detail.data)} />
      ) : null}

      {detail.isSuccess && detail.data.clientInactive === true ? (
        <p role="alert" data-testid="financial-disclosure-client-inactive"
          className="rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">
          {detail.data.delivery.state === 'PROVIDER_ACCEPTED' ? DISCLOSURE_ACCEPTED_CLIENT_INACTIVE_TEXT : DISCLOSURE_CLIENT_INACTIVE_TEXT}
        </p>
      ) : null}

      {detail.isSuccess && detail.data.samePersonApproval === true ? (
        <p role="alert" data-testid="financial-disclosure-same-person"
          className="rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">
          {DISCLOSURE_SAME_PERSON_APPROVAL_TEXT}
        </p>
      ) : null}

      {detail.isSuccess && detail.data.approvalIdentityUnproven === true ? (
        <p role="alert" data-testid="financial-disclosure-identity-unproven"
          className="rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">
          {DISCLOSURE_IDENTITY_UNPROVEN_TEXT}
        </p>
      ) : null}

      {detail.isSuccess && detail.data.approvalLawyerMissing === true ? (
        <p role="alert" data-testid="financial-disclosure-lawyer-required"
          className="rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">
          {DISCLOSURE_LAWYER_REQUIRED_TEXT}
        </p>
      ) : null}

      {detail.isSuccess && detail.data.financeAuthorityBlock ? (
        <p role="alert" data-testid="financial-disclosure-finance-authority"
          className="rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">
          {DISCLOSURE_FINANCE_AUTHORITY_TEXT[detail.data.financeAuthorityBlock]}
        </p>
      ) : null}

      {detail.isSuccess ? <AmountsUnchangedNotice detail={detail.data} /> : null}

      {detail.isSuccess ? (
        <DisclosureApprovalPanel
          key={detail.data.versionId}
          clientId={clientId}
          versionId={detail.data.versionId}
          actions={detail.data.actions}
        />
      ) : null}

      {detail.isSuccess ? (
        <DisclosureAuditPanel
          key={`audit-${detail.data.versionId}`}
          clientId={clientId}
          versionId={detail.data.versionId}
          delivery={detail.data.delivery}
          actions={detail.data.actions}
        />
      ) : null}

      {selection ? (
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-4">
          <h2 className="text-base font-semibold">Bildirim detayı</h2>
          {detail.isLoading ? <Spinner data-testid="financial-disclosure-detail-loading" /> : null}
          {detail.isError ? (
            <p role="alert" className="mt-2 text-sm text-red-700">Bildirim detayı yüklenemedi.</p>
          ) : null}
          {detail.isSuccess ? (
            <div className="mt-3 space-y-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <DisclosureStatusBadge status={detail.data.status} sendClosed={detail.data.sendClosed === true}
                  deliveryUnverified={isDisclosureDeliveryUnverified(detail.data)} />
                <CurrentEffectiveMark active={detail.data.isCurrentEffective} />
              </div>
              <SourceChangedWarning detail={detail.data} />
              <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
                <dt className="text-gray-500">Büro dosya no</dt><dd>{detail.data.officeFileNumber}</dd>
                <dt className="text-gray-500">Sürüm</dt><dd>v{detail.data.version}</dd>
                <dt className="text-gray-500">Toplam tahsilat</dt><dd>{displayAmount(detail.data.totalCollected, detail.data.currency)}</dd>
                <dt className="text-gray-500">Müvekkil net</dt><dd>{displayAmount(detail.data.clientNetAmount, detail.data.currency)}</dd>
                <dt className="text-gray-500">Yayım tarihi</dt><dd>{displayDate(detail.data.publishedAt)}</dd>
              </dl>
              <div>
                <h3 className="font-medium">Kalemler</h3>
                {detail.data.lines.length === 0 ? (
                  <p className="mt-1 text-gray-500">Kalem bulunmuyor.</p>
                ) : (
                  <ul className="mt-1 divide-y">
                    {detail.data.lines.map((line, index) => (
                      <li key={`${line.type}-${index}`} className="flex justify-between py-1">
                        <span>{line.type}</span>
                        <span>{displayAmount(line.amount, detail.data.currency)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ) : null}
        </Card>

        <Card className="p-4">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <FileClock className="h-4 w-4" aria-hidden /> Sürüm geçmişi
          </h2>
          {history.isLoading ? <Spinner data-testid="financial-disclosure-history-loading" /> : null}
          {history.isError ? (
            <p role="alert" className="mt-2 text-sm text-red-700">Sürüm geçmişi yüklenemedi.</p>
          ) : null}
          {history.isSuccess ? (
            history.data.items.length === 0 ? (
              <p className="mt-2 text-sm text-gray-500">Sürüm geçmişi bulunmuyor.</p>
            ) : (
              <ol className="mt-3 space-y-2">
                {history.data.items.map((item) => {
                  const isCurrentEffective = history.data.currentEffectiveVersionId === item.versionId;
                  return (
                    <li key={item.versionId} className="rounded-md border p-3 text-sm">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <button type="button" className="font-medium underline" onClick={() => {
                          setHistorySelection({ versionId: item.versionId, disclosureId: history.data.disclosureId });
                          setSelectedVersionId(item.versionId);
                        }}>Sürüm {item.version}</button>
                        <div className="flex flex-wrap gap-1">
                          <DisclosureStatusBadge status={item.status} sendClosed={item.sendClosed === true}
                      deliveryUnverified={isDisclosureDeliveryUnverified(item)} />
                          <CurrentEffectiveMark active={isCurrentEffective} />
                        </div>
                      </div>
                      <p className="mt-1 text-gray-500">{displayDate(item.updatedAt)}</p>
                    </li>
                  );
                })}
              </ol>
            )
          ) : null}
        </Card>
      </div>
      ) : null}
    </div>
  );
}
