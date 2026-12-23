import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';
import OfficeSettingsPage from '../page';
import { api } from '@/lib/api';

/**
 * FINAL-R01 B14 inceleme bulguları K-01 / K-02 — kullanıcının KENDİ yazımı kart sürümünü değiştirince düzenleme formu
 * yanlış 409 ("kart siz formu açtıktan sonra değişti") almaz.
 *
 *  K-01: personel sıralaması her satırın sürümünü değiştirir; başarıdan sonra liste yeniden okunur (avukat sıralamasıyla
 *        aynı), böylece sonradan açılan kart güncel sürümü gönderir.
 *  K-02: düzenleme penceresi içindeki giriş daveti / davet iptali / hesap bağlama kartın satırını değiştirir. Yazım
 *        başarılı olunca liste yeniden okunur ve açık kartın sürümü yeni satırdan alınır; formda yazılmış kaydedilmemiş
 *        değerler yerinde kalır. Sürüm YALNIZ yeni satır, formun açıldığı andaki değerlerle aynı formu veriyorsa
 *        alınır: araya başka yöneticinin değişikliği girmişse sürüm alınmaz ve kayıt eskisi gibi 409 ile reddedilir
 *        (B14 koruması gevşemez).
 *
 * Düzenek: bellekte küçük bir sunucu taklidi. Kart satırına yazan her uç (sıralama, kart kaydı, davet, iptal, bağlama)
 * satırın `updatedAt` değerini ilerletir; `PUT /staff/:id` ve `PUT /lawyers/:id` gerçek sunucu gibi bayat
 * `expectedUpdatedAt` değerini 409 ile reddeder. Veri sentetiktir.
 * stable key: app/(dashboard)/settings/office/page.tsx#refreshOpenCardVersion, #staff-order-drop
 */

let search = new URLSearchParams('');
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

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, loading: false }),
}));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

type Row = Record<string, unknown> & { id: string; updatedAt: string };
type Invite = { inviteId: string; userId: string; email: string; expiresAt: string; createdAt: string; consumed: boolean; revoked: boolean };
type Kind = 'staff' | 'lawyers';

const EMAIL = 'sentetik.kisi@example.test';
const MASKED_EMAIL = 'se***@example.test';
const OPEN_PHONE = '0312 000 00 01';
const TYPED_PHONE = '0312 111 11 11';
const OTHER_ADMIN_PHONE = '0312 000 00 77';

let tick = 0;
const nextVersion = () => new Date(Date.UTC(2026, 0, 5, 8, 0, ++tick)).toISOString();
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const staffRow = (id: string, firstName: string, sortOrder: number): Row => ({
  id, firstName, lastName: 'Personel', staffType: 'SEKRETER', email: EMAIL, phone: OPEN_PHONE, userId: null, sortOrder,
  isActive: true, isDefaultForNewCases: false,
  canCreateCase: false, canEditCase: false, canGenerateDocuments: false, canApproveDocuments: false,
  canSeeFinance: false, canApproveFinance: false, canPrepareCollectionDisposition: false,
  updatedAt: nextVersion(),
});
const lawyerRow = (id: string, name: string, sortOrder: number): Row => ({
  id, name, surname: 'AVUKAT', lawyerRank: 'LAWYER', role: 'EMPLOYEE', email: EMAIL, phone: OPEN_PHONE, userId: null, sortOrder,
  isActive: true, isDefaultForNewCases: false, canSign: false, canAppearInUyap: false,
  updatedAt: nextVersion(),
});
const STORED_PERMISSIONS = {
  canEditCase: true, canGenerateDocs: true, canSyncUYAP: false, canViewFinance: false,
  canEditFinance: false, canChangeStatus: false, canEditParties: false,
};
const permissionStatus = (lawyerId: string, stored: Record<string, boolean>) => ({
  lawyerId, appliesAtCaseOpen: true, reason: null, storedPermissions: stored, managementRecordedAt: '2026-01-05T08:00:00.000Z',
});

/** Bellekteki sunucu: kart satırları, avukat varsayılan yetki durumları ve davetler. */
let server: { staff: Row[]; lawyers: Row[]; permissionStatuses: unknown[]; invites: Invite[] };
/** Bekletilen liste okuması: doluysa bir sonraki `GET /staff` / `GET /office` bu söz çözülene kadar bekler. */
let holdListRead: Promise<void> | null = null;

const rowsOf = (kind: Kind) => (kind === 'staff' ? server.staff : server.lawyers);
const rowOf = (kind: Kind, id: string): Row => {
  const row = rowsOf(kind).find((item) => item.id === id);
  if (!row) throw new Error(`sunucu taklidinde satır yok: ${kind}/${id}`);
  return row;
};
/** Başka bir yöneticinin oturumundan gelen yazım: satırı değiştirir ve sürümü ilerletir. */
const otherAdminWrites = (kind: Kind, id: string, patch: Record<string, unknown>) => {
  Object.assign(rowOf(kind, id), patch, { updatedAt: nextVersion() });
};

type CardRef = { lawyerId?: string; staffMemberId?: string };
const cardOf = (data: CardRef) => (data.lawyerId ? rowOf('lawyers', data.lawyerId) : rowOf('staff', data.staffMemberId as string));
/** Sunucudaki davet açma: hesabı karta bağlar (kart satırı ve sürümü değişir) ve bekleyen davet kaydı oluşturur. */
function issueInvite(data: CardRef) {
  const userId = `u-invited-${server.invites.length + 1}`;
  Object.assign(cardOf(data), { userId, updatedAt: nextVersion() });
  const invite: Invite = {
    inviteId: `inv-${server.invites.length + 1}`, userId, email: MASKED_EMAIL, consumed: false, revoked: false,
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  };
  server.invites.push(invite);
  return { inviteId: invite.inviteId, userId, email: MASKED_EMAIL, expiresAt: invite.expiresAt };
}

function primeServer() {
  mocked.get.mockImplementation(async (url: string) => {
    if (url === '/office-lifecycle/people/on-leave') return { data: { asOf: '2026-01-05', people: [] } };
    if (url.endsWith('/absences')) return { data: { asOf: '2026-01-05', periods: [], candidates: [], canManage: false } };
    if (url === '/staff' || url === '/office') {
      const held = holdListRead;
      holdListRead = null;
      if (held) await held;
      return url === '/staff'
        ? { data: { data: copy(server.staff) } }
        : { data: { name: 'SENTETIK BURO', lawyers: copy(server.lawyers), bankAccounts: [] } };
    }
    if (url === '/lawyers/default-permissions/status') return { data: copy(server.permissionStatuses) };
    return { data: {} };
  });

  mocked.put.mockImplementation(async (url: string, body: Record<string, unknown>) => {
    if (url === '/staff/order/update' || url === '/lawyers/order/update') {
      const kind: Kind = url.startsWith('/staff') ? 'staff' : 'lawyers';
      const ids = (kind === 'staff' ? body.staffIds : body.lawyerIds) as string[];
      const ordered = ids.map((id, index) => Object.assign(rowOf(kind, id), { sortOrder: index, updatedAt: nextVersion() }));
      if (kind === 'staff') server.staff = ordered; else server.lawyers = ordered;
      return { data: { success: true } };
    }
    const match = /^\/(staff|lawyers)\/([^/]+)$/.exec(url);
    if (!match) throw new Error(`beklenmeyen PUT: ${url}`);
    const kind = match[1] as Kind;
    const row = rowOf(kind, match[2]);
    const { expectedUpdatedAt, confirmSimilarNameUpdate: _confirm, ...fields } = body;
    if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== row.updatedAt) {
      throw { status: 409, body: { code: kind === 'staff' ? 'STAFF_REVIEW_STALE' : 'LAWYER_REVIEW_STALE', message: 'Kart değişti.' } };
    }
    Object.assign(row, fields, { updatedAt: nextVersion() });
    return { data: copy(row) };
  });

  mocked.listInvites.mockImplementation(async () => copy(server.invites));
  mocked.createInvite.mockImplementation(async (data: CardRef) => ({ ...issueInvite(data), delivery: 'ACCEPTED' }));
  mocked.revokeInvite.mockImplementation(async (inviteId: string) => {
    const invite = server.invites.find((item) => item.inviteId === inviteId);
    if (!invite) throw new Error('davet yok');
    invite.revoked = true;
    for (const row of [...server.staff, ...server.lawyers]) {
      if (row.userId === invite.userId) Object.assign(row, { userId: null, updatedAt: nextVersion() });
    }
    return { inviteId, revoked: true };
  });
  mocked.listUnlinkedAccounts.mockImplementation(async () => [
    { id: 'u-unlinked', name: 'SENTETIK', surname: 'HESAP', email: 'he***@example.test', role: 'USER', pendingInvite: false },
  ]);
  mocked.linkAccountToCard.mockImplementation(async (data: { userId: string; lawyerId?: string; staffMemberId?: string }) => {
    Object.assign(cardOf(data), { userId: data.userId, updatedAt: nextVersion() });
    return { userId: data.userId, identityProofReady: false };
  });
  mocked.getWorkScopePermissions.mockResolvedValue({ linked: true, permissions: [] });
}

const KINDS = {
  staff: {
    section: 'staff', listUrl: '/staff', putUrl: (id: string) => `/staff/${id}`, orderUrl: '/staff/order/update', orderKey: 'staffIds',
    dragKey: 'staffId', title: 'Personel Düzenle', name: (first: string) => `${first} Personel`,
    notice: /Personel kartı .*değişti.*yazılmadı/, ids: ['s1', 's2'] as const,
  },
  lawyers: {
    section: 'lawyers', listUrl: '/office', putUrl: (id: string) => `/lawyers/${id}`, orderUrl: '/lawyers/order/update', orderKey: 'lawyerIds',
    dragKey: 'lawyerId', title: 'Avukat Düzenle', name: (first: string) => `${first} AVUKAT`,
    notice: /Avukat kartı .*değişti.*yazılmadı/, ids: ['l1', 'l2'] as const,
  },
} as const;
const kinds = Object.keys(KINDS) as Kind[];

const reads = (url: string) => mocked.get.mock.calls.filter(([called]) => called === url).length;
/** Kart kaydı istekleri (`PUT /staff/:id`, `PUT /lawyers/:id`); sıralama isteği sayılmaz. */
const cardPuts = () =>
  mocked.put.mock.calls.filter(([url]) => /^\/(staff|lawyers)\/[^/]+$/.test(url as string)) as Array<[string, Record<string, unknown>]>;
const drawer = () => screen.getByRole('dialog');
const panel = () => within(screen.getByTestId('person-modal-panel'));
const listRow = (kind: Kind, first: string): HTMLElement => {
  const anchor = within(drawer()).getByRole('button', { name: `${KINDS[kind].name(first)} varsayılan ayarını değiştir` });
  const row = anchor.closest('[draggable]');
  if (!row) throw new Error('liste satırı bulunamadı');
  return row as HTMLElement;
};
const fieldInput = (labelText: string) => {
  const label = Array.from(screen.getByTestId('person-modal-panel').querySelectorAll('label'))
    .find((item) => item.textContent === labelText);
  const input = label?.parentElement?.querySelector('input') as HTMLInputElement | null;
  expect(input, `${labelText} alanı bulunamadı`).toBeTruthy();
  return input!;
};
const phoneInput = () => fieldInput('Ofis Telefonu');
const saveButton = () => panel().getByRole('button', { name: 'Kaydet' }) as HTMLButtonElement;

async function renderSection(kind: Kind) {
  search = new URLSearchParams(`section=${KINDS[kind].section}`);
  render(<OfficeSettingsPage />);
  await waitFor(() => expect(listRow(kind, 'Birinci')).toBeTruthy());
}
async function openEdit(kind: Kind, first = 'Birinci') {
  fireEvent.click(within(listRow(kind, first)).getByTitle('Düzenle'));
  await waitFor(() => expect(screen.getByText(KINDS[kind].title)).toBeTruthy());
}
/** Kaydet'e basar; kart kapanmalıdır (başarı). Açık formda uyarı çıkarsa uyarı metniyle düşer (yanlış 409 görünür olur). */
async function saveAndExpectClosed(kind: Kind) {
  await waitFor(() => expect(saveButton().disabled).toBe(false));
  fireEvent.click(saveButton());
  const open = () => screen.queryByText(KINDS[kind].title) !== null;
  const alertText = () => (open() ? panel().queryByRole('alert')?.textContent ?? null : null);
  await waitFor(() => expect(!open() || alertText() !== null).toBe(true));
  expect(alertText(), 'kayıt reddedildi; açık formdaki uyarı').toBeNull();
  expect(open()).toBe(false);
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  tick = 0;
  holdListRead = null;
  server = {
    staff: [staffRow('s1', 'Birinci', 0), staffRow('s2', 'İkinci', 1)],
    lawyers: [lawyerRow('l1', 'Birinci', 0), lawyerRow('l2', 'İkinci', 1)],
    permissionStatuses: [permissionStatus('l1', STORED_PERMISSIONS), permissionStatus('l2', STORED_PERMISSIONS)],
    invites: [],
  };
  primeServer();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  cleanup();
  vi.restoreAllMocks();
});

describe.each(kinds)('FINAL-R01 K-01 — %s sıralamasından sonra kart kaydı yanlış 409 almaz', (kind) => {
  const k = KINDS[kind];
  /** İkinci satırı birinci satırın üzerine bırakır → beklenen yeni sıra [ikinci, birinci]. */
  const drop = () =>
    fireEvent.drop(listRow(kind, 'Birinci'), { dataTransfer: { getData: (key: string) => (key === k.dragKey ? k.ids[1] : '1') } });

  it('başarılı sıralamadan sonra liste yeniden okunur; sonra açılan kart güncel sürümü gönderir ve kaydedilir', async () => {
    await renderSection(kind);
    const versionAtOpen = rowOf(kind, k.ids[0]).updatedAt;
    const readsBefore = reads(k.listUrl);

    drop();
    await waitFor(() => expect(mocked.put).toHaveBeenCalledWith(k.orderUrl, { [k.orderKey]: [k.ids[1], k.ids[0]] }));
    const versionAfterOrder = rowOf(kind, k.ids[0]).updatedAt;
    expect(versionAfterOrder).not.toBe(versionAtOpen);
    // Sıralama satır sürümlerini değiştirdi: liste yeniden okunmadıkça ekrandaki sürüm bayattır.
    await screen.findByText('Kaydedildi');
    const readsAfterOrder = reads(k.listUrl);

    await openEdit(kind);
    fireEvent.change(phoneInput(), { target: { value: TYPED_PHONE } });
    await saveAndExpectClosed(kind);

    expect(cardPuts()).toEqual([[k.putUrl(k.ids[0]), expect.objectContaining({ phone: TYPED_PHONE, expectedUpdatedAt: versionAfterOrder })]]);
    expect(rowOf(kind, k.ids[0]).phone).toBe(TYPED_PHONE);
    expect(readsAfterOrder).toBe(readsBefore + 1);
  });

  it('sıralama reddedilirse liste sunucudan bir kez yeniden okunur ve satır sürümü değişmez', async () => {
    await renderSection(kind);
    const versionAtOpen = rowOf(kind, k.ids[0]).updatedAt;
    const readsBefore = reads(k.listUrl);
    mocked.put.mockRejectedValueOnce({ status: 403, body: { message: 'Yetkiniz yok.' } });

    drop();
    await waitFor(() => expect(reads(k.listUrl)).toBe(readsBefore + 1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads(k.listUrl)).toBe(readsBefore + 1);
    expect(rowOf(kind, k.ids[0]).updatedAt).toBe(versionAtOpen);
  });
});

describe.each(kinds)('FINAL-R01 K-02 — %s düzenleme penceresi içindeki kart yazımından sonra kayıt yanlış 409 almaz', (kind) => {
  const k = KINDS[kind];
  const id = k.ids[0];

  it('giriş daveti (form temiz) → liste yeniden okunur; sonraki kayıt yeni sürümle gider ve yazılır', async () => {
    await renderSection(kind);
    await openEdit(kind);
    const versionAtOpen = rowOf(kind, id).updatedAt;
    const readsBefore = reads(k.listUrl);

    fireEvent.click(await panel().findByRole('button', { name: /Giriş Daveti Gönder/ }));
    await panel().findByText('Cevap bekleniyor'); // davet yazıldı, kart kendi durumunu yeniden okudu
    expect(mocked.createInvite).toHaveBeenCalledTimes(1);
    const versionAfterInvite = rowOf(kind, id).updatedAt;
    expect(versionAfterInvite).not.toBe(versionAtOpen);
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    const readsAfterWrite = reads(k.listUrl);

    fireEvent.change(phoneInput(), { target: { value: TYPED_PHONE } });
    await saveAndExpectClosed(kind);

    expect(cardPuts()).toEqual([[k.putUrl(id), expect.objectContaining({ phone: TYPED_PHONE, expectedUpdatedAt: versionAfterInvite })]]);
    expect(rowOf(kind, id)).toMatchObject({ phone: TYPED_PHONE, userId: 'u-invited-1' });
    expect(readsAfterWrite).toBe(readsBefore + 1);
  });

  it('hesap bağlama (form temiz) → sonraki kayıt yeni sürümle gider ve yazılır', async () => {
    await renderSection(kind);
    await openEdit(kind);
    const readsBefore = reads(k.listUrl);

    const select = (await panel().findByTestId('account-card-link-select')) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: 'u-unlinked' } });
    fireEvent.click(panel().getByTestId('account-card-link-button'));
    await panel().findByTestId('account-card-link-toast'); // bağlama yazıldı
    expect(mocked.linkAccountToCard).toHaveBeenCalledTimes(1);
    const versionAfterLink = rowOf(kind, id).updatedAt;
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    const readsAfterWrite = reads(k.listUrl);

    fireEvent.change(phoneInput(), { target: { value: TYPED_PHONE } });
    await saveAndExpectClosed(kind);

    expect(cardPuts()).toEqual([[k.putUrl(id), expect.objectContaining({ phone: TYPED_PHONE, expectedUpdatedAt: versionAfterLink })]]);
    expect(rowOf(kind, id)).toMatchObject({ phone: TYPED_PHONE, userId: 'u-unlinked' });
    expect(readsAfterWrite).toBe(readsBefore + 1);
  });

  it('form kirliyken davet iptali → yazılmış kaydedilmemiş değer yerinde kalır; kayıt o değerle ve yeni sürümle yazılır', async () => {
    // Kart bekleyen bir davete bağlı açılır.
    expect(issueInvite(kind === 'staff' ? { staffMemberId: id } : { lawyerId: id }).userId).toBe('u-invited-1');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await renderSection(kind);
    await openEdit(kind);
    const versionAtOpen = rowOf(kind, id).updatedAt;
    const readsBefore = reads(k.listUrl);

    fireEvent.change(phoneInput(), { target: { value: TYPED_PHONE } });
    fireEvent.change(fieldInput('Cep Telefonu'), { target: { value: '0500 000 00 00' } });
    fireEvent.click(await panel().findByRole('button', { name: /İptal Et/ }));
    await panel().findByText('İptal edildi'); // iptal yazıldı, kart kendi durumunu yeniden okudu
    expect(mocked.revokeInvite).toHaveBeenCalledWith('inv-1');
    const versionAfterRevoke = rowOf(kind, id).updatedAt;
    expect(versionAfterRevoke).not.toBe(versionAtOpen);
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    const readsAfterWrite = reads(k.listUrl);

    // Liste yenilendi; form yeniden kurulmadı: kullanıcının yazdıkları duruyor.
    expect(screen.getByText(k.title)).toBeTruthy();
    expect(phoneInput().value).toBe(TYPED_PHONE);
    expect(fieldInput('Cep Telefonu').value).toBe('0500 000 00 00');

    await saveAndExpectClosed(kind);
    expect(cardPuts()).toEqual([[k.putUrl(id), expect.objectContaining({
      phone: TYPED_PHONE, mobilePhone: '0500 000 00 00', expectedUpdatedAt: versionAfterRevoke,
    })]]);
    expect(rowOf(kind, id)).toMatchObject({ phone: TYPED_PHONE, mobilePhone: '0500 000 00 00', userId: null });
    expect(readsAfterWrite).toBe(readsBefore + 1);
  });

  it('araya başka yöneticinin değişikliği girmişse sürüm ALINMAZ: kayıt 409 ile reddedilir, onun değişikliği ezilmez', async () => {
    await renderSection(kind);
    await openEdit(kind);
    const versionAtOpen = rowOf(kind, id).updatedAt;
    const readsBefore = reads(k.listUrl);

    // Form açıkken başka yönetici aynı kartın telefonunu değiştirir; sonra bu oturum pencere içinden davet gönderir.
    otherAdminWrites(kind, id, { phone: OTHER_ADMIN_PHONE });
    fireEvent.click(await panel().findByRole('button', { name: /Giriş Daveti Gönder/ }));
    await panel().findByText('Cevap bekleniyor');
    expect(mocked.createInvite).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    const readsAfterWrite = reads(k.listUrl);

    // Bayat form başka bir alanı değiştirip kaydeder: açılış sürümü gider, sunucu reddeder.
    fireEvent.change(fieldInput('Cep Telefonu'), { target: { value: '0500 000 00 00' } });
    fireEvent.click(saveButton());
    const alert = await panel().findByRole('alert');
    expect(alert.textContent).toMatch(k.notice);
    expect(cardPuts()).toEqual([[k.putUrl(id), expect.objectContaining({ expectedUpdatedAt: versionAtOpen })]]);
    expect(rowOf(kind, id).phone).toBe(OTHER_ADMIN_PHONE);
    expect(rowOf(kind, id).mobilePhone).toBeUndefined();
    expect(screen.getByText(k.title)).toBeTruthy();
    expect(fieldInput('Cep Telefonu').value).toBe('0500 000 00 00');
    // Pencere içi yazımdan sonra liste yine bir kez okundu (sürüm alınmadı ama liste günceldir).
    expect(readsAfterWrite).toBe(readsBefore + 1);
  });

  it('sürüm yenilenirken Kaydet kapalıdır; yenileme bitince açılır', async () => {
    await renderSection(kind);
    await openEdit(kind);
    let release!: () => void;
    holdListRead = new Promise<void>((resolve) => { release = resolve; });

    fireEvent.click(await panel().findByRole('button', { name: /Giriş Daveti Gönder/ }));
    await waitFor(() => expect(mocked.createInvite).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(holdListRead).toBeNull()); // liste okuması başladı ve bekliyor
    const submit = screen.getByTestId('person-modal-panel').querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    release();
    await waitFor(() => expect(saveButton().disabled).toBe(false));
  });
});

describe('FINAL-R01 K-02 — avukat: başka yöneticinin varsayılan yetki değişikliği de sürüm alımını durdurur', () => {
  it('yetki durumu formun açıldığı andakinden farklıysa sürüm alınmaz; yetki kutusu değiştiren kayıt 409 alır', async () => {
    const kind: Kind = 'lawyers';
    const k = KINDS[kind];
    await renderSection(kind);
    await openEdit(kind);
    const versionAtOpen = rowOf(kind, 'l1').updatedAt;
    const readsBefore = reads(k.listUrl);

    // Başka yönetici avukatın varsayılan yetkisini değiştirdi: kart satırında görünen alan değişmez, yalnız sürüm ve durum.
    otherAdminWrites(kind, 'l1', {});
    server.permissionStatuses = [permissionStatus('l1', { ...STORED_PERMISSIONS, canEditFinance: true }), permissionStatus('l2', STORED_PERMISSIONS)];
    fireEvent.click(await panel().findByRole('button', { name: /Giriş Daveti Gönder/ }));
    await panel().findByText('Cevap bekleniyor');
    expect(mocked.createInvite).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    const readsAfterWrite = reads(k.listUrl);

    fireEvent.change(phoneInput(), { target: { value: TYPED_PHONE } });
    fireEvent.click(saveButton());
    const alert = await panel().findByRole('alert');
    expect(alert.textContent).toMatch(k.notice);
    expect(cardPuts()).toEqual([[k.putUrl('l1'), expect.objectContaining({ expectedUpdatedAt: versionAtOpen })]]);
    expect(rowOf(kind, 'l1').phone).toBe(OPEN_PHONE);
    expect(readsAfterWrite).toBe(readsBefore + 1);
  });
});

describe('FINAL-R01 K2-01 — avukat listesinin hiç taşımadığı alan yazılırken araya giren değişiklik ezilmez', () => {
  const UNSEEN = [
    ['TCKN', 'tckn', '10000000146', '10000000078'], ['Vergi No', 'vergiNo', '1111111111', '2222222222'],
    ['Banka', 'bankName', 'DIGER BANKA', 'BU OTURUM BANKASI'], ['Şube', 'branchName', 'DIGER SUBE', 'BU OTURUM SUBESI'],
    ['IBAN', 'iban', 'TR330006100519786457841326', 'TR320010009999901234567890'],
  ] as const;
  /** Gerçek GET /office izdüşümü bu alanları taşımaz; taklit sunucu da listeden çıkarır. */
  const hideFromList = () => {
    const base = mocked.get.getMockImplementation() as (url: string) => Promise<unknown>;
    mocked.get.mockImplementation(async (url: string) => {
      const res = (await base(url)) as { data: { lawyers?: Row[] } };
      if (url === '/office') for (const row of res.data.lawyers ?? []) for (const [, field] of UNSEEN) delete row[field];
      return res;
    });
  };
  const inviteThenWait = async () => {
    fireEvent.click(await panel().findByRole('button', { name: /Giriş Daveti Gönder/ }));
    await panel().findByText('Cevap bekleniyor');
    await waitFor(() => expect(saveButton().disabled).toBe(false));
  };

  it.each(UNSEEN)('%s: başka yöneticinin yazdığı değer korunur; bu alanı yazan kayıt açılış sürümüyle gider ve 409 alır', async (label, field, other, mine) => {
    hideFromList();
    await renderSection('lawyers');
    await openEdit('lawyers');
    const versionAtOpen = rowOf('lawyers', 'l1').updatedAt;
    otherAdminWrites('lawyers', 'l1', { [field]: other });
    await inviteThenWait();

    fireEvent.change(fieldInput(label), { target: { value: mine } });
    fireEvent.click(saveButton());
    expect((await panel().findByRole('alert')).textContent).toMatch(KINDS.lawyers.notice);
    expect(cardPuts()).toEqual([[KINDS.lawyers.putUrl('l1'), expect.objectContaining({ expectedUpdatedAt: versionAtOpen })]]);
    expect(rowOf('lawyers', 'l1')[field]).toBe(other);
  });

  it('davet + davet iptali (iki pencere içi yazım) sonrasında da banka yazan kayıt İLK açılış sürümünü gönderir', async () => {
    hideFromList();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await renderSection('lawyers');
    await openEdit('lawyers');
    const versionAtOpen = rowOf('lawyers', 'l1').updatedAt;
    await inviteThenWait();
    fireEvent.click(await panel().findByRole('button', { name: /İptal Et/ }));
    await panel().findByText('İptal edildi');
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    fireEvent.change(fieldInput('Banka'), { target: { value: 'BU OTURUM BANKASI' } });
    fireEvent.click(saveButton());
    await panel().findByRole('alert');
    expect(cardPuts()).toEqual([[KINDS.lawyers.putUrl('l1'), expect.objectContaining({ expectedUpdatedAt: versionAtOpen })]]);
  });

  it('varsayılan yetki durumu okunamıyorsa sürüm alınmaz: başka yöneticinin yetki değişikliği uyarısız ezilmez', async () => {
    server.permissionStatuses = [];
    await renderSection('lawyers');
    await openEdit('lawyers');
    const versionAtOpen = rowOf('lawyers', 'l1').updatedAt;
    otherAdminWrites('lawyers', 'l1', {});
    await inviteThenWait();
    fireEvent.change(phoneInput(), { target: { value: TYPED_PHONE } });
    fireEvent.click(saveButton());
    await panel().findByRole('alert');
    expect(cardPuts()).toEqual([[KINDS.lawyers.putUrl('l1'), expect.objectContaining({ expectedUpdatedAt: versionAtOpen })]]);
    expect(rowOf('lawyers', 'l1').phone).toBe(OPEN_PHONE);
  });

  it('taşınmayan alan yazılmıyorsa kendi davetinden sonraki kayıt yeni sürümle geçer', async () => {
    hideFromList();
    await renderSection('lawyers');
    await openEdit('lawyers');
    await inviteThenWait();
    const versionAfterInvite = rowOf('lawyers', 'l1').updatedAt;
    fireEvent.change(phoneInput(), { target: { value: TYPED_PHONE } });
    await saveAndExpectClosed('lawyers');
    expect(cardPuts()).toEqual([[KINDS.lawyers.putUrl('l1'), expect.objectContaining({ expectedUpdatedAt: versionAfterInvite })]]);
  });
});

describe('FINAL-R01 K2-02 — personel sıralaması bitmeden ikinci sürükleme ve kart açma başlamaz', () => {
  it('yenileme beklerken ikinci bırakma istek göndermez ve Düzenle kapalıdır; bitince ekran sunucu sırasıyla aynıdır', async () => {
    const k = KINDS.staff;
    await renderSection('staff');
    let release!: () => void;
    holdListRead = new Promise<void>((resolve) => { release = resolve; });
    const drop = (onto: string, id: string, index: string) =>
      fireEvent.drop(listRow('staff', onto), { dataTransfer: { getData: (key: string) => (key === k.dragKey ? id : index) } });

    drop('Birinci', 's2', '1');
    await waitFor(() => expect(holdListRead).toBeNull()); // sıralama yazıldı, yenileme bekliyor
    const orderPuts = () => mocked.put.mock.calls.filter(([url]) => url === k.orderUrl).length;
    const editButton = () => within(listRow('staff', 'Birinci')).getByTitle('Düzenle') as HTMLButtonElement;
    expect(editButton().disabled).toBe(true);
    const cardOpeners = Array.from(document.querySelectorAll('button')).filter((item) =>
      item.textContent?.includes('Birinci Personel') && !item.closest('[role="dialog"]') && !item.getAttribute('aria-label'));
    expect(cardOpeners.length).toBeGreaterThan(0);
    expect(cardOpeners.every((item) => item.disabled)).toBe(true); // özet listesindeki kart satırı da kapalıdır
    drop('İkinci', 's1', '1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(orderPuts()).toBe(1);

    release();
    await waitFor(() => expect(editButton().disabled).toBe(false));
    expect(server.staff.map((row) => row.id)).toEqual(['s2', 's1']);
    drop('İkinci', 's1', '1');
    await waitFor(() => expect(orderPuts()).toBe(2));
    await waitFor(() => expect(server.staff.map((row) => row.id)).toEqual(['s1', 's2']));
    await waitFor(() => expect(editButton().disabled).toBe(false));
  });
});
