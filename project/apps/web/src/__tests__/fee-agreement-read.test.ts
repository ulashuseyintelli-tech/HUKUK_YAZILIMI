import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api';

describe('Case fee agreement read contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('preserves the active agreement returned directly by the API', async () => {
    const agreement = { id: 'fee', caseClientId: 'link', status: 'ACTIVE', flatAmount: '50', note: null };
    const send = vi.fn().mockResolvedValue(Response.json(agreement));
    vi.stubGlobal('fetch', send);
    expect(await api.getActiveCaseFeeAgreement('link')).toEqual(agreement);
    expect(send).toHaveBeenCalledOnce();
    expect(String(send.mock.calls[0][0])).toMatch(/\/case-fee-agreements\/case-client\/link\/active$/);
  });

  it('returns null for an empty successful response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 200 })));
    expect(await api.getActiveCaseFeeAgreement('link')).toBeNull();
  });

  it('propagates a scope denial without treating it as an empty agreement', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ message: 'Not found' }, { status: 404 })));
    await expect(api.getActiveCaseFeeAgreement('outside')).rejects.toThrow();
  });
});
