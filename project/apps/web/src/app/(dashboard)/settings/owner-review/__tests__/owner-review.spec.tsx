/** Owner talimatı 31.12.2026, S35-A / S36 — takvim onayı ve hukukçu incelemesi ekranı. Veri sentetiktir. */
import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import OwnerReviewPage from '../page';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ api: { get, post } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ loading: false, user: { id: 'u1', tenantId: 't1', role: 'ADMIN' } }) }));

const item = (over: object = {}) => ({
  group: 'CALENDAR', subject: 'CALENDAR:2026', contentHash: 'a'.repeat(64), state: 'PENDING', decision: null,
  content: { title: '2026 resmî tatil takvimi', effect: 'Sentetik etki', lines: [{ label: '28.10.2026 çarşamba', value: 'yarım gün' }], warnings: ['Sentetik uyarı'], sources: ['Sentetik kaynak'] },
  ...over,
});
const review = (over: object = {}) => ({ data: { canDecide: true, blockedReason: null, items: [item()], ...over } });
const card = () => screen.findByTestId('review-CALENDAR:2026');

beforeEach(() => { get.mockReset(); post.mockReset(); });

it('içerik, uyarı ve kaynak görünür; karar verilmemiş konu teyitli gösterilmez', async () => {
  get.mockResolvedValue(review());
  render(<OwnerReviewPage />);
  expect(await card()).toHaveTextContent('Karar bekliyor');
  for (const text of ['28.10.2026 çarşamba', 'yarım gün', 'Sentetik uyarı', 'Sentetik kaynak']) expect(await card()).toHaveTextContent(text);
  expect(screen.queryByText(/Son karar/)).toBeNull();
});

it('onay, görülen içeriğin özetiyle gönderilir; dönen kayıt ekrana yazılır', async () => {
  get.mockResolvedValue(review());
  post.mockResolvedValue(review({ items: [item({ state: 'CONFIRMED', decision: { decision: 'CONFIRMED', note: null, decidedAt: '2026-12-31T10:00:00.000Z', decidedBy: 'Sentetik Kişi' } })] }));
  render(<OwnerReviewPage />);
  fireEvent.click(within(await card()).getByText('İnceledim, onaylıyorum'));
  await waitFor(() => expect(screen.getByTestId('review-CALENDAR:2026')).toHaveTextContent('Son karar: teyit edildi, Sentetik Kişi'));
  expect(post).toHaveBeenCalledWith('/owner-confirmations', { subject: 'CALENDAR:2026', contentHash: 'a'.repeat(64), decision: 'CONFIRMED', note: undefined });
});

it('gerekçesiz ret gönderilmez; içerik değişmişse neden yazılır ve güncel içerik okunur', async () => {
  get.mockResolvedValue(review());
  post.mockRejectedValue(Object.assign(new Error('İçerik siz bakarken değişti.'), { status: 409 }));
  render(<OwnerReviewPage />);
  const box = within(await card());
  fireEvent.click(box.getByText('Onaylamıyorum'));
  expect(await box.findByRole('alert', { hidden: true })).toHaveTextContent('neyin değişmesi gerektiğini yazın');
  expect(post).not.toHaveBeenCalled();
  fireEvent.change(box.getByRole('textbox', { hidden: true }), { target: { value: 'Sentetik gerekçe' } });
  fireEvent.click(box.getByText('Onaylamıyorum'));
  await waitFor(() => expect(box.getByRole('alert', { hidden: true })).toHaveTextContent('İçerik siz bakarken değişti'));
  expect(get).toHaveBeenCalledTimes(2);
});

it('yetkili sahip olmayan okur, düğme görmez ve nedeni yazar; değişen içerik onaylı sayılmaz', async () => {
  get.mockResolvedValue(review({ canDecide: false, blockedReason: 'Sentetik neden.', items: [item({ state: 'STALE' })] }));
  render(<OwnerReviewPage />);
  expect(await card()).toHaveTextContent('İçerik değişti, yeniden karar bekliyor');
  expect(screen.getByRole('note')).toHaveTextContent('Sentetik neden.');
  expect(screen.queryByText('İnceledim, onaylıyorum')).toBeNull();
});

it('liste okunamazsa neden ve yeniden deneme görünür', async () => {
  get.mockRejectedValueOnce(new Error('Bu kurulumda kaydedilemez.')).mockResolvedValue(review());
  render(<OwnerReviewPage />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Bu kurulumda kaydedilemez.');
  fireEvent.click(screen.getByRole('button', { name: 'Yeniden dene' }));
  expect(await card()).toBeTruthy();
});
