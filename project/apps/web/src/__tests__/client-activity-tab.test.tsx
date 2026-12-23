import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientActivityTab } from '@/components/client/client-activity-tab';
import { api } from '@/lib/api';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      get: vi.fn(),
    },
  };
});

const apiMock = api as unknown as {
  get: ReturnType<typeof vi.fn>;
};

const timelineResponse = (items: Array<Record<string, unknown>> = []) => ({
  data: {
    data: items,
    pageInfo: {
      nextCursor: null,
      hasNextPage: false,
      limit: 25,
    },
  },
});

const notificationItem = (over: Record<string, unknown> = {}) => ({
  id: 'n-1',
  source: 'client_notification',
  eventType: 'NOTIFICATION_SENT',
  title: 'Dosya bilgilendirmesi',
  summary: 'Email notification: sent',
  status: 'SENT',
  occurredAt: '2026-06-21T09:00:00.000Z',
  caseId: null,
  metadataSafe: {
    channel: 'EMAIL',
    notificationType: 'GENEL_BILGILENDIRME',
  },
  body: 'Bu alan UI tarafında gösterilmemeli',
  ...over,
});

const intakeItem = (over: Record<string, unknown> = {}) => ({
  id: 'sub-1',
  source: 'intake_submission',
  eventType: 'INTAKE_SUBMITTED',
  title: 'Intake submission received',
  summary: 'Client submitted the canonical intake form.',
  status: 'CLIENT_SUBMITTED',
  occurredAt: '2026-06-22T10:30:00.000Z',
  caseId: 'case-1',
  ...over,
});

describe('ClientActivityTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.get.mockResolvedValue(timelineResponse());
  });

  it('renders loading state while fetching', () => {
    apiMock.get.mockReturnValue(new Promise(() => {}));

    render(<ClientActivityTab clientId="client-1" />);

    expect(screen.getByText('Aktivite yükleniyor...')).toBeTruthy();
  });

  it('renders empty state and calls client timeline endpoint', async () => {
    render(<ClientActivityTab clientId="client-1" />);

    await waitFor(() => {
      expect(screen.getByText('Bu müvekkil için görüntülenebilir etkinlik yok.')).toBeTruthy();
    });
    expect(apiMock.get).toHaveBeenCalledWith(
      '/clients/client-1/timeline?limit=25&sources=client_notification,intake_submission,client_intake_link_delivery,client_document_request,poa_expiry_notification_delivery,client_financial_disclosure',
    );
  });

  it('renders error state when client timeline request fails', async () => {
    apiMock.get.mockRejectedValue(new Error('timeline failed'));

    render(<ClientActivityTab clientId="client-1" />);

    await waitFor(() => {
      expect(screen.getByText('Bildirim aktivitesi yüklenemedi.')).toBeTruthy();
    });
  });

  it('renders notification timeline rows without full body', async () => {
    apiMock.get.mockResolvedValue(timelineResponse([notificationItem()]));

    render(<ClientActivityTab clientId="client-1" />);

    await waitFor(() => expect(screen.getByText('Dosya bilgilendirmesi')).toBeTruthy());
    expect(screen.getByRole('list', { name: /Client activity timeline/i })).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText('Email notification: sent')).toBeTruthy();
    expect(screen.getByText('Bilgilendirme')).toBeTruthy();
    expect(screen.getByText('E-posta')).toBeTruthy();
    expect(screen.getByText('Gönderildi')).toBeTruthy();
    expect(screen.queryByText('Bu alan UI tarafında gösterilmemeli')).toBeNull();
  });

  it('renders intake submission items in the same activity list', async () => {
    apiMock.get.mockResolvedValue(timelineResponse([notificationItem(), intakeItem()]));

    render(<ClientActivityTab clientId="client-1" />);

    await waitFor(() => expect(screen.getByText('Intake submission received')).toBeTruthy());
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('Client submitted the canonical intake form.')).toBeTruthy();
    expect(screen.getByText('Intake')).toBeTruthy();
    expect(screen.getByText('Yeni gönderim')).toBeTruthy();
    expect(screen.getByText('Dosya bilgilendirmesi')).toBeTruthy();
  });

  it('renders failed notification safely from timeline summary without errorMessage', async () => {
    apiMock.get.mockResolvedValue(
      timelineResponse([
        notificationItem({
          id: 'n-failed',
          eventType: 'NOTIFICATION_FAILED',
          title: 'Gönderim hatası',
          summary: 'SMS notification: failed',
          status: 'FAILED',
          metadataSafe: {
            channel: 'SMS',
            notificationType: 'HATIRLATMA',
          },
        }),
      ]),
    );

    render(<ClientActivityTab clientId="client-1" />);

    await waitFor(() => expect(screen.getByText('Gönderim hatası')).toBeTruthy());
    expect(screen.getByText('SMS notification: failed')).toBeTruthy();
    expect(screen.getByText('Hatırlatma')).toBeTruthy();
    expect(screen.getByText('SMS')).toBeTruthy();
    expect(screen.getByText('Başarısız')).toBeTruthy();
    expect(screen.queryByText('SMTP bağlantısı reddedildi')).toBeNull();
  });

  it('does not introduce mutation controls', async () => {
    apiMock.get.mockResolvedValue(timelineResponse([notificationItem()]));

    render(<ClientActivityTab clientId="client-1" />);

    await waitFor(() => expect(screen.getByText('Dosya bilgilendirmesi')).toBeTruthy());
    expect(screen.getByRole('list', { name: /Client activity timeline/i })).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('renders the three V2 timeline sources with Turkish title overrides', async () => {
    apiMock.get.mockResolvedValue(
      timelineResponse([
        {
          id: 'link-1',
          source: 'client_intake_link_delivery',
          eventType: 'INTAKE_LINK_DELIVERY_SENT',
          title: 'Intake link delivery',
          summary: 'Email intake link delivery: sent',
          status: 'SENT',
          occurredAt: '2026-06-23T09:00:00.000Z',
          metadataSafe: { channel: 'EMAIL', notificationId: null, attemptCount: '1' },
        },
        {
          id: 'doc-1',
          source: 'client_document_request',
          eventType: 'DOCUMENT_REQUEST_SENDING',
          title: 'Document request',
          summary: 'Email document request: sending',
          status: 'SENDING',
          occurredAt: '2026-06-23T09:05:00.000Z',
          metadataSafe: { channel: 'EMAIL', templateCode: 'TPL', documentCodes: 'ID,ADDR', notificationId: null, attemptCount: '1' },
        },
        {
          id: 'poa-1',
          source: 'poa_expiry_notification_delivery',
          eventType: 'POA_EXPIRY_NOTIFICATION_FAILED',
          title: 'POA reminder delivery',
          summary: 'POA reminder delivery: failed',
          status: 'FAILED',
          occurredAt: '2026-06-23T09:10:00.000Z',
          metadataSafe: { clientId: 'client-1', windowKey: 'D30', attempts: '3' },
        },
      ]),
    );

    render(<ClientActivityTab clientId="client-1" />);

    await waitFor(() => expect(screen.getByText('Intake linki gönderimi')).toBeTruthy());
    expect(screen.getByText('Belge talebi gönderimi')).toBeTruthy();
    expect(screen.getByText('Vekalet süre hatırlatması')).toBeTruthy();
    expect(screen.getByText('Gönderiliyor')).toBeTruthy(); // SENDING status label
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });

  it('F09 K18: mali bildirim olayları yalnız durum olarak görünür; kapatılan gönderim iptal gibi gösterilmez', async () => {
    const event = (status: string, summary: string) => ({
      id: `v-1:${status}`, source: 'client_financial_disclosure', eventType: `FINANCIAL_DISCLOSURE_${status}`,
      title: 'Mali bildirim', summary, status, occurredAt: '2026-06-21T09:00:00.000Z', caseId: 'case-1',
      // Sunucu bu alanları göndermez; gönderse de ekran göstermez.
      amount: '7431,29', recipientEmail: 'gizli-alici@example.test', reason: 'gizli-gerekce',
    });
    apiMock.get.mockResolvedValue(timelineResponse([
      event('PREPARED', 'Mali bildirim hazırlandı.'),
      event('PUBLISHED', 'Mali bildirim yayımlandı.'),
      event('REVERSED', 'Mali bildirim geri alındı.'),
      event('CANCELLED', 'Mali bildirim iptal edildi.'),
      event('SEND_CLOSED', 'Mali bildirimin gönderimi kapatıldı.'),
    ]));

    render(<ClientActivityTab clientId="client-1" />);

    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(5));
    const rows = screen.getAllByRole('listitem');
    ['Hazırlandı', 'Yayımlandı', 'Geri alındı', 'İptal edildi', 'Gönderimi kapatıldı'].forEach((label, index) => {
      expect(within(rows[index]).getByText(label)).toBeTruthy();
    });
    expect(rows[4].textContent).not.toMatch(/iptal/i);
    expect(within(rows[1]).getByText('Yayımlandı').className).toContain('green');
    expect(within(rows[4]).getByText('Gönderimi kapatıldı').className).toContain('gray');
    expect(document.body.textContent).not.toMatch(/7431|gizli|SEND_CLOSED|client_financial_disclosure/);
  });

  it('shows "Daha fazla göster" only when hasNextPage is true, and loads more on click', async () => {
    apiMock.get.mockResolvedValueOnce({
      data: {
        data: [notificationItem()],
        pageInfo: { nextCursor: 'cursor-1', hasNextPage: true, limit: 25 },
      },
    });

    render(<ClientActivityTab clientId="client-1" />);

    await waitFor(() => expect(screen.getByText('Dosya bilgilendirmesi')).toBeTruthy());
    const loadMoreButton = screen.getByRole('button', { name: 'Daha fazla göster' });
    expect(loadMoreButton).toBeTruthy();

    apiMock.get.mockResolvedValueOnce({
      data: {
        data: [intakeItem()],
        pageInfo: { nextCursor: null, hasNextPage: false, limit: 25 },
      },
    });

    fireEvent.click(loadMoreButton);

    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
    expect(apiMock.get).toHaveBeenLastCalledWith(
      '/clients/client-1/timeline?limit=25&sources=client_notification,intake_submission,client_intake_link_delivery,client_document_request,poa_expiry_notification_delivery,client_financial_disclosure&cursor=cursor-1',
    );
    expect(screen.queryByRole('button', { name: 'Daha fazla göster' })).toBeNull();
  });

  /* ─────────────────────────────────────────────────────────────────────
     WSMR-A4u — "DAHA FAZLA" OKUMASI BAŞARISIZ OLURSA "LİSTE BİTTİ"
     YALANI ÜRETİLMEZ.

     Eski hâlde `loadMore`'un catch dalı `setHasNextPage(false)` çağırıyordu
     — bu hem YANLIŞ bir "listenin sonuna gelindi" iddiası üretiyor hem de
     TEK retry yolu olan "Daha fazla göster" düğmesini kendisi GİZLİYORDU
     (kullanıcı kilitli kalıyordu). Artık hata GÖRÜNÜR olur; düğme YERİNDE
     kalır; zaten yüklü öğeler SİLİNMEZ.
     ───────────────────────────────────────────────────────────────────── */
  it('AG HATASI: "Daha fazla göster" GIZLENMEZ, gorunur hata cikar, mevcut ogeler KORUNUR', async () => {
    apiMock.get.mockResolvedValueOnce({
      data: {
        data: [notificationItem()],
        pageInfo: { nextCursor: 'cursor-1', hasNextPage: true, limit: 25 },
      },
    });

    render(<ClientActivityTab clientId="client-1" />);

    await waitFor(() => expect(screen.getByText('Dosya bilgilendirmesi')).toBeTruthy());
    const loadMoreButton = screen.getByRole('button', { name: 'Daha fazla göster' });

    apiMock.get.mockRejectedValueOnce(new Error('network down'));
    fireEvent.click(loadMoreButton);

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    // Dugme GIZLENMEDI -- kullanici tekrar deneyebilir.
    expect(screen.getByRole('button', { name: 'Daha fazla göster' })).toBeTruthy();
    // Mevcut oge hala DOM'da.
    expect(screen.getByText('Dosya bilgilendirmesi')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('retry BASARILI olursa hata kalkar ve yeni oge eklenir', async () => {
    apiMock.get.mockResolvedValueOnce({
      data: {
        data: [notificationItem()],
        pageInfo: { nextCursor: 'cursor-1', hasNextPage: true, limit: 25 },
      },
    });

    render(<ClientActivityTab clientId="client-1" />);

    await waitFor(() => expect(screen.getByText('Dosya bilgilendirmesi')).toBeTruthy());
    const loadMoreButton = screen.getByRole('button', { name: 'Daha fazla göster' });

    apiMock.get.mockRejectedValueOnce(new Error('network down'));
    fireEvent.click(loadMoreButton);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());

    apiMock.get.mockResolvedValueOnce({
      data: {
        data: [intakeItem()],
        pageInfo: { nextCursor: null, hasNextPage: false, limit: 25 },
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Daha fazla göster' }));

    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Daha fazla göster' })).toBeNull();
    // WSMR-A4 RECONCILIATION: catch dali `nextCursor`'u DEGISTIRMEZ (yalniz
    // basari dalinda guncellenir) — retry AYNI cursor-1 ile gider, YENI/YANLIS
    // bir cursor UYDURULMAZ. Ikinci (retry) cagrinin URL'i dogrudan kontrol
    // edilir; tek toplam-cagri-sayisi degil, GERCEK parametre.
    expect(apiMock.get).toHaveBeenNthCalledWith(
      2,
      '/clients/client-1/timeline?limit=25&sources=client_notification,intake_submission,client_intake_link_delivery,client_document_request,poa_expiry_notification_delivery,client_financial_disclosure&cursor=cursor-1',
    );
  });

  /* WSMR-A4 RECONCILIATION: cift-tik kilidi — `loadingMore` bayragi ayni
     tikta ikinci istegi ENGELLER. Bu guard onceden VARDI (WSMR-A4u
     dokunmadi) ama davranissal olarak dogrulanan bir test EKSIKTI. */
  it('CIFT TIK: loadingMore aktifken ikinci tik EK CAGRI URETMEZ', async () => {
    apiMock.get.mockResolvedValueOnce({
      data: {
        data: [notificationItem()],
        pageInfo: { nextCursor: 'cursor-1', hasNextPage: true, limit: 25 },
      },
    });

    render(<ClientActivityTab clientId="client-1" />);

    await waitFor(() => expect(screen.getByText('Dosya bilgilendirmesi')).toBeTruthy());
    const loadMoreButton = screen.getByRole('button', { name: 'Daha fazla göster' });

    let resolveSecondCall!: (v: unknown) => void;
    apiMock.get.mockReturnValueOnce(new Promise((r) => { resolveSecondCall = r; }));

    fireEvent.click(loadMoreButton);
    // Istek HALA beklerken (loadingMore=true) ikinci tik: guard EK cagriyi
    // engellemeli.
    fireEvent.click(loadMoreButton);

    resolveSecondCall({
      data: { data: [intakeItem()], pageInfo: { nextCursor: null, hasNextPage: false, limit: 25 } },
    });

    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
    // Toplam cagri: ilk yukleme (1) + tek loadMore (1) = 2. Ikinci tik
    // FAZLADAN bir cagri URETMEDI.
    expect(apiMock.get).toHaveBeenCalledTimes(2);
  });

  it('CL-R11 renders the server-authorized status projection without fetching content', async () => {
    apiMock.get.mockResolvedValue(timelineResponse([notificationItem({title:'Masraf isteği',summary:'Email notification: sent',metadataSafe:{channel:'EMAIL',notificationType:'MASRAF_ISTEK'},body:undefined})]));
    render(<ClientActivityTab clientId="client-1" />);
    await screen.findByText('Masraf isteği',{selector:'p'}); expect(screen.queryByText('Dosya bilgilendirmesi')).toBeNull();
    expect(apiMock.get).toHaveBeenCalledTimes(1); expect(apiMock.get.mock.calls[0][0]).toContain('/clients/client-1/timeline');
  });
  it.each(['resolve','reject'])('CL-R11 ignores an old Client load-more %s after another Client loads', async completion => {
    apiMock.get.mockResolvedValueOnce({data:{data:[notificationItem()],pageInfo:{nextCursor:'old-cursor',hasNextPage:true,limit:25}}});
    const view=render(<ClientActivityTab clientId="client-1" />); await screen.findByText('Dosya bilgilendirmesi');
    let finish!:(value:any)=>void; let fail!:(value:any)=>void;
    apiMock.get.mockReturnValueOnce(new Promise((resolve,reject)=>{finish=resolve;fail=reject;}));
    fireEvent.click(screen.getByRole('button',{name:'Daha fazla göster'}));
    apiMock.get.mockResolvedValueOnce(timelineResponse([intakeItem({id:'client-2-item',title:'Second Client event'})]));
    view.rerender(<ClientActivityTab clientId="client-2" />); await screen.findByText('Second Client event');
    await act(async()=>{
      if(completion==='resolve')finish(timelineResponse([notificationItem({title:'OLD PRIVATE SUBJECT'})]));else fail(new Error('OLD PRIVATE ERROR'));
    });
    await waitFor(()=>expect(screen.getAllByRole('listitem')).toHaveLength(1));
    expect(screen.queryByText('OLD PRIVATE SUBJECT')).toBeNull(); expect(screen.queryByText('OLD PRIVATE ERROR')).toBeNull(); expect(screen.queryByText('Dosya bilgilendirmesi')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(apiMock.get).toHaveBeenCalledTimes(3);
  });
  it('CL-R11 shows a new Client denial instead of the previous Client rows or a false empty success', async () => {
    apiMock.get.mockResolvedValueOnce(timelineResponse([notificationItem()]));
    const view=render(<ClientActivityTab clientId="client-1" />); await screen.findByText('Dosya bilgilendirmesi');
    apiMock.get.mockRejectedValueOnce(Object.assign(new Error('Denied'),{status:403}));
    view.rerender(<ClientActivityTab clientId="client-2" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Bildirim aktivitesi yüklenemedi.');
    expect(screen.queryByText('Dosya bilgilendirmesi')).toBeNull(); expect(screen.queryByText('Bu müvekkil için görüntülenebilir etkinlik yok.')).toBeNull();
  });

});
