import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';
import OfficeSettingsPage from '../page';
import { api } from '@/lib/api';

/**
 * FINAL-R01 K-EK-10 — Büro Ayarları > Avukat kartı: geri dönen avukatın parolası olan kapalı giriş hesabını yeniden açma.
 * Bütün senaryolar gerçek avukat düzenleme penceresinden geçer; yalnız API istemcisi taklittir ve yanıtlar sunucu
 * sözleşmesiyle aynıdır (GET / POST /lawyers/:id/account-reopen*). Veri sentetiktir.
 */

const search = new URLSearchParams('section=lawyers');
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/settings/office',
  useSearchParams: () => search,
}));
vi.mock('@/lib/api', () => ({
  api: {
    get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn(),
    listUnlinkedAccounts: vi.fn(), getWorkScopePermissions: vi.fn(),
    listInvites: vi.fn(), createInvite: vi.fn(), revokeInvite: vi.fn(), resendInvite: vi.fn(), linkAccountToCard: vi.fn(),
  },
}));
let role = 'ADMIN';
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role }, loading: false }),
}));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const REVIEW_URL = '/lawyers/l1/account-reopen-review';
const REVIEW = {
  lawyerId: 'l1', reopenable: true, reason: null as string | null,
  account: { role: 'USER', email: 'he***@example.test', differsFromCardEmail: false },
  endingGrantCount: 0, pendingLink: null as { inviteId: string; expiresAt: string } | null,
  reviewFingerprint: 'c'.repeat(64) as string | null,
};
const RESULT = { lawyerId: 'l1', email: 'he***@example.test', expiresAt: '2026-01-08T09:30:00.000Z', delivery: 'ACCEPTED' };
const LAWYER = {
  id: 'l1', name: 'Dönen', surname: 'AVUKAT', lawyerRank: 'LAWYER', role: 'EMPLOYEE', email: 'hesap@example.test', userId: 'u-hesap',
  sortOrder: 0, isActive: true, isDefaultForNewCases: false, canSign: false, canAppearInUyap: false, updatedAt: '2026-01-05T08:00:00.000Z',
};
const invite = (extra: object) => ({
  inviteId: 'i1', userId: 'u-hesap', email: 'he***@example.test', createdAt: '2025-01-05T08:00:00.000Z', expiresAt: '2099-01-08T08:00:00.000Z',
  consumed: true, revoked: false, accountHasPassword: true, ...extra,
});

let lawyer: Record<string, unknown>;
let review: unknown;

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  role = 'ADMIN';
  lawyer = LAWYER;
  review = REVIEW;
  mocked.get.mockImplementation(async (url: string) => {
    if (url === REVIEW_URL) {
      if (review instanceof Error || (review as { status?: number }).status) throw review;
      return { data: review };
    }
    if (url === '/office') return { data: { name: 'SENTETIK BURO', lawyers: [lawyer], bankAccounts: [] } };
    if (url === '/office-lifecycle/people/on-leave') return { data: { asOf: '2026-01-05', people: [] } };
    if (url === '/lawyers/default-permissions/status' || url === '/staff') return { data: [] };
    return { data: {} };
  });
  mocked.post.mockResolvedValue({ data: RESULT });
  mocked.listInvites.mockResolvedValue([invite({})]);
  mocked.listUnlinkedAccounts.mockResolvedValue([]);
  mocked.getWorkScopePermissions.mockResolvedValue({ linked: true, permissions: [] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
/** Süren okumalar bitsin. */
const settle = () => act(async () => { await new Promise(done => setTimeout(done, 0)); });
afterEach(async () => {
  await settle();
  const errors = vi.mocked(console.error).mock.calls.map(call => call.slice(0, 2).join(' | '));
  cleanup();
  vi.restoreAllMocks();
  expect(errors).toEqual([]); // act uyarısı ya da işleme hatası geçti sayılmaz
});

/** Avukat kartını düzenleme penceresinde açar; pencere kendi okumalarını bitirmiş olur. */
async function openCard() {
  render(<OfficeSettingsPage />);
  const anchor = await screen.findByRole('button', { name: 'Dönen AVUKAT varsayılan ayarını değiştir' });
  fireEvent.click(within(anchor.closest('[draggable]') as HTMLElement).getByTitle('Düzenle'));
  const panel = within(await screen.findByTestId('person-modal-panel'));
  await panel.findByText('Giriş Erişimi');
  await waitFor(() => expect(panel.queryByText('Davet durumu yükleniyor…')).toBeNull());
  return panel;
}
const reviewReads = () => mocked.get.mock.calls.filter(([url]) => url === REVIEW_URL).length;
const block = () => screen.findByRole('region', { name: 'Giriş hesabı kapalı' });
const noBlock = () => expect(screen.queryByRole('region', { name: 'Giriş hesabı kapalı' })).toBeNull();
async function openDialog(button = 'Giriş hesabını yeniden aç') {
  await openCard();
  fireEvent.click(within(await block()).getByRole('button', { name: button }));
  return within(await screen.findByRole('dialog', { name: 'Giriş hesabını yeniden aç' }));
}
const write = (dialog: ReturnType<typeof within>, text: string) =>
  fireEvent.change(dialog.getByLabelText('Gerekçe'), { target: { value: text } });
const sendButton = (dialog: ReturnType<typeof within>) => dialog.getByRole('button', { name: 'Bağlantıyı gönder' }) as HTMLButtonElement;

describe('K-EK-10 avukat hesabını yeniden açma', () => {
  it('yönetici etkileri görür; gerekçe yazmadan gönderemez; gönderince hesabın ne zaman açılacağı söylenir', async () => {
    const dialog = await openDialog();
    const effects = within(dialog.getByRole('list', { name: 'İşlemin etkisi' })).getAllByRole('listitem').map(item => item.textContent);
    expect(effects).toEqual([
      'he***@example.test adresine yeni parola belirleme bağlantısı gönderilir.',
      'Hesap hemen açılmaz; avukat yeni parolasını belirleyince açılır. Eski parola kullanılamaz.',
      'Eski oturumlar ve daha önce gönderilmiş bağlantılar geçersizdir.',
      'Rol değişmez: Kullanıcı (USER).',
      'Sona erecek izin yok.',
    ]);
    expect(sendButton(dialog).disabled).toBe(true);
    write(dialog, '   ');
    expect(sendButton(dialog).disabled).toBe(true);
    expect(mocked.post).not.toHaveBeenCalled();

    write(dialog, '  Avukat büroya döndü. ');
    fireEvent.click(sendButton(dialog));
    const done = await dialog.findByRole('status');
    expect(done).toHaveTextContent('Bağlantı he***@example.test adresine gönderildi');
    expect(done).toHaveTextContent('Hesap, avukat yeni parolasını belirleyince açılır.');
    expect(mocked.post.mock.calls).toEqual([['/lawyers/l1/account-reopen', { reason: 'Avukat büroya döndü.', reviewFingerprint: REVIEW.reviewFingerprint }]]);
    expect(dialog.queryByRole('button', { name: 'Bağlantıyı gönder' })).toBeNull(); // ikinci kez gönderilemez

    review = { ...REVIEW, pendingLink: { inviteId: 'i2', expiresAt: RESULT.expiresAt } };
    fireEvent.click(dialog.getByRole('button', { name: 'Kapat' }));
    expect(await within(await block()).findByText(/Yeni parola bağlantısı/)).toHaveTextContent('he***@example.test');
  });

  it('Vazgeç hiçbir istek göndermez', async () => {
    const dialog = await openDialog();
    write(dialog, 'Avukat büroya döndü.');
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Vazgeç' })); });
    expect(screen.queryByRole('dialog', { name: 'Giriş hesabını yeniden aç' })).toBeNull();
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it('yönetici rolü, sona erecek izinler ve karttan farklı adres göndermeden önce uyarılır', async () => {
    review = { ...REVIEW, account: { role: 'ADMIN', email: 'es***@example.test', differsFromCardEmail: true }, endingGrantCount: 2 };
    const dialog = await openDialog();
    expect(dialog.getByRole('list', { name: 'İşlemin etkisi' })).toHaveTextContent('Rol değişmez: Yönetici (ADMIN). Hesap yönetici yetkisiyle açılır.');
    expect(dialog.getByRole('list', { name: 'İşlemin etkisi' })).toHaveTextContent('Hesaptaki 2 ek izin sona erer.');
    expect(dialog.getByText(/karttaki e-postadan farklı/)).toHaveTextContent('Avukatın bu adrese erişebildiğini doğrulayın.');
  });

  it.each([
    ['REJECTED', 'E-posta gönderilemedi. Bağlantı kapatıldı, hesap kapalı kaldı.'],
    ['INDETERMINATE', 'E-postanın ulaşıp ulaşmadığı doğrulanamadı.'],
    [undefined, 'Sonuç okunamadı.'],
  ])('teslim sonucu %s başarı gibi gösterilmez ve istek yinelenmez', async (delivery, text) => {
    mocked.post.mockResolvedValue({ data: { ...RESULT, delivery } });
    const dialog = await openDialog();
    write(dialog, 'Avukat büroya döndü.');
    fireEvent.click(sendButton(dialog));
    expect(await dialog.findByRole('alert')).toHaveTextContent(text);
    expect(dialog.queryByRole('status')).toBeNull();
    expect(mocked.post).toHaveBeenCalledTimes(1);
  });

  it('inceleme eskidiyse sunucunun nedeni gösterilir; yenileme yazılan gerekçeyi korur ve kendiliğinden göndermez', async () => {
    mocked.post.mockRejectedValueOnce({ status: 409, body: { code: 'LAWYER_ACCOUNT_REVIEW_STALE', message: 'Hesap değişti; hiçbir şey yazılmadı.' } });
    const dialog = await openDialog();
    write(dialog, 'Avukat büroya döndü.');
    fireEvent.click(sendButton(dialog));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Hesap değişti; hiçbir şey yazılmadı.');
    expect(dialog.queryByRole('button', { name: 'Bağlantıyı gönder' })).toBeNull();

    review = { ...REVIEW, reviewFingerprint: 'd'.repeat(64) };
    fireEvent.click(dialog.getByRole('button', { name: 'İncelemeyi yenile' }));
    await waitFor(() => expect(sendButton(dialog).disabled).toBe(false));
    expect(mocked.post).toHaveBeenCalledTimes(1);
    fireEvent.click(sendButton(dialog));
    await dialog.findByRole('status');
    expect(mocked.post).toHaveBeenLastCalledWith('/lawyers/l1/account-reopen', { reason: 'Avukat büroya döndü.', reviewFingerprint: 'd'.repeat(64) });
  });

  it('yenilemede hesabın artık açılamayacağı anlaşılırsa gönderme düğmesi gelmez', async () => {
    mocked.post.mockRejectedValueOnce({ status: 409, body: { code: 'LAWYER_ACCOUNT_REOPEN_NOT_APPLICABLE', message: 'Hesap şu an yeniden açılamaz.' } });
    const dialog = await openDialog();
    write(dialog, 'Avukat büroya döndü.');
    fireEvent.click(sendButton(dialog));
    await dialog.findByRole('alert');
    review = { ...REVIEW, reopenable: false, reason: 'ACCOUNT_ALREADY_ACTIVE', reviewFingerprint: null };
    fireEvent.click(dialog.getByRole('button', { name: 'İncelemeyi yenile' }));
    expect(await dialog.findByText('Hesabın durumu değişti; yeniden açılamaz.')).toBeTruthy();
    expect(dialog.queryByRole('button', { name: 'Bağlantıyı gönder' })).toBeNull();
    expect(dialog.getByRole('button', { name: 'Kapat' })).toBeTruthy();
  });

  it('yanıt gelmezse sonuç belirsiz denir; istek yinelenmez', async () => {
    mocked.post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const dialog = await openDialog();
    write(dialog, 'Avukat büroya döndü.');
    fireEvent.click(sendButton(dialog));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Sonuç doğrulanamadı.');
    expect(mocked.post).toHaveBeenCalledTimes(1);
  });

  it('bekleyen bağlantı süresiyle görünür; yenilenebilir ve onayla iptal edilir', async () => {
    review = { ...REVIEW, pendingLink: { inviteId: 'i2', expiresAt: '2099-01-08T09:30:00.000Z' } };
    mocked.revokeInvite.mockResolvedValue({ inviteId: 'i2', revoked: true });
    await openCard();
    const region = within(await block());
    expect(region.getByText(/Yeni parola bağlantısı/)).toHaveTextContent('2099');
    expect(region.getByRole('button', { name: 'Bağlantıyı yenile' })).toBeTruthy();

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(region.getByRole('button', { name: 'Bağlantıyı iptal et' }));
    expect(mocked.revokeInvite).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    review = REVIEW;
    fireEvent.click(region.getByRole('button', { name: 'Bağlantıyı iptal et' }));
    expect(await region.findByRole('button', { name: 'Giriş hesabını yeniden aç' })).toBeTruthy();
    expect(mocked.revokeInvite.mock.calls).toEqual([['i2']]);
  });

  it('iptal edilemezse neden gösterilir', async () => {
    review = { ...REVIEW, pendingLink: { inviteId: 'i2', expiresAt: '2099-01-08T09:30:00.000Z' } };
    mocked.revokeInvite.mockRejectedValue({ status: 409, body: { message: 'Davet zaten kabul edilmiş' } });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await openCard();
    fireEvent.click(within(await block()).getByRole('button', { name: 'Bağlantıyı iptal et' }));
    expect(await within(await block()).findByRole('alert')).toHaveTextContent('Davet zaten kabul edilmiş');
  });

  it.each([
    ['LINK_SENDING_DISABLED', 'giriş bağlantısı gönderimi kapalı'],
    ['OFFBOARDING_IN_PROGRESS', 'ayrılış işlemi sürüyor'],
  ])('%s: neden yazılır, düğme çıkmaz', async (reason, text) => {
    review = { ...REVIEW, reopenable: false, reason, reviewFingerprint: null };
    await openCard();
    const region = await block();
    expect(region).toHaveTextContent(text);
    expect(within(region).queryByRole('button')).toBeNull();
  });

  it('durum okunamazsa bilgi gizlenmez; yeniden denenebilir', async () => {
    review = { status: 500, body: { message: 'Sunucu hatası' } };
    await openCard();
    const alert = await screen.findByText('Giriş hesabının durumu okunamadı.');
    review = REVIEW;
    fireEvent.click(within(alert.parentElement as HTMLElement).getByRole('button', { name: 'Yeniden dene' }));
    expect(await block()).toBeTruthy();
    expect(screen.queryByText('Giriş hesabının durumu okunamadı.')).toBeNull();
  });

  it('açık ya da daveti bekleyen hesapta blok yoktur; yönetici olmayan ve hesapsız kart için istek gitmez', async () => {
    for (const reason of ['ACCOUNT_ALREADY_ACTIVE', 'ACCOUNT_PENDING_INVITE']) {
      review = { ...REVIEW, reopenable: false, reason, reviewFingerprint: null };
      await openCard();
      await waitFor(() => expect(reviewReads()).toBeGreaterThan(0));
      await settle();
      noBlock();
      cleanup();
      mocked.get.mockClear();
    }
    lawyer = { ...LAWYER, userId: null };
    await openCard();
    noBlock();
    expect(reviewReads()).toBe(0);
    cleanup();

    lawyer = LAWYER;
    role = 'USER';
    render(<OfficeSettingsPage />);
    const anchor = await screen.findByRole('button', { name: 'Dönen AVUKAT varsayılan ayarını değiştir' });
    fireEvent.click(within(anchor.closest('[draggable]') as HTMLElement).getByTitle('Düzenle'));
    await screen.findByTestId('person-modal-panel');
    await settle();
    noBlock();
    expect(reviewReads()).toBe(0);
  });
});

describe('K-EK-10 aynı penceredeki davet kartı', () => {
  it('yeniden açma bağlantısı davet gibi gösterilmez; kişinin eski daveti belirsiz sayılmaz', async () => {
    mocked.listInvites.mockResolvedValue([invite({}), invite({ inviteId: 'i2', consumed: false, createdAt: '2026-01-05T08:00:00.000Z' })]);
    const panel = await openCard();
    expect(panel.getByText('Kabul edildi')).toBeTruthy();
    expect(panel.queryByText(/birden fazla davet/)).toBeNull();
    expect(panel.queryByRole('button', { name: /Tekrar Gönder|İptal Et|Yeni Davet Gönder/ })).toBeNull();
  });

  it('hesabı olan karta davet önerilmez; hesabı olmayan karta önerilir', async () => {
    mocked.listInvites.mockResolvedValue([]);
    let panel = await openCard();
    expect(panel.getByText('Bu kartın giriş hesabı var; davet gerekmez.')).toBeTruthy();
    expect(panel.queryByRole('button', { name: /Giriş Daveti Gönder/ })).toBeNull();
    cleanup();
    lawyer = { ...LAWYER, userId: null };
    panel = await openCard();
    expect(panel.getByRole('button', { name: /Giriş Daveti Gönder/ })).toBeTruthy();
  });

  it('aynı maskeye düşen iki ayrı kişinin daveti belirsiz kalır', async () => {
    lawyer = { ...LAWYER, userId: null };
    mocked.listInvites.mockResolvedValue([
      invite({ consumed: false, accountHasPassword: false }),
      invite({ inviteId: 'i3', userId: 'u-baska', consumed: false, accountHasPassword: false }),
    ]);
    const panel = await openCard();
    expect(panel.getByText(/birden fazla davet/)).toBeTruthy();
    expect((panel.getByRole('button', { name: /Tekrar Gönder/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});
