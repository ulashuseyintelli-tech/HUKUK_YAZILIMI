/**
 * CodeQL js/request-forgery (#15): işlem numarası istekten gelir ve sağlayıcı adresine eklenir.
 * Numara tek bir yol parçası olarak kalmalı; sağlayıcının başka ucuna (gizli başlıklarla) gidememelidir.
 */
import { ESignService } from '../esign.service';

const PROVIDERS: Array<[string, string]> = [
  ['eguven', 'https://imza.test.invalid/status/'],
  ['turkcell', 'https://imza.test.invalid/mobilimza/status/'],
  ['etugra', 'https://imza.test.invalid/api/durum/'],
];

describe('ESignService.checkStatus — sağlayıcı adresi', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn().mockResolvedValue({ json: async () => ({ status: 'SIGNED' }) });
    global.fetch = fetchMock as never;
  });
  afterEach(() => { global.fetch = originalFetch; });

  const build = (provider: string) => {
    const env: Record<string, string> = {
      ESIGN_PROVIDER: provider, ESIGN_API_URL: 'https://imza.test.invalid', ESIGN_API_KEY: 'sentetik', ESIGN_API_SECRET: 'sentetik',
    };
    return new ESignService({ get: (key: string, fallback?: string) => env[key] ?? fallback } as never, { esignLog: { findFirst: async () => ({ id: 'kayit' }), updateMany: async () => ({ count: 1 }) } } as never);
  };

  describe.each(PROVIDERS)('%s', (provider, prefix) => {
    it('olağan numarada adres değişmez', async () => {
      await build(provider).checkStatus('TX-2026_0001.a~b', 'buro-sentetik');
      expect(fetchMock.mock.calls[0][0]).toBe(`${prefix}TX-2026_0001.a~b`);
    });

    it.each(['../yonetim', 'a/../../yonetim', 'x?iptal=1', 'x#y', '%2e%2e'])('%s tek yol parçası olarak kalır', async (id) => {
      await build(provider).checkStatus(id, 'buro-sentetik');
      const requested = new URL(fetchMock.mock.calls[0][0]);
      const base = new URL(prefix);
      expect(requested.origin).toBe(base.origin);
      expect(requested.pathname.startsWith(base.pathname)).toBe(true);
      expect(decodeURIComponent(requested.pathname.slice(base.pathname.length))).toBe(id);
      expect(requested.search + requested.hash).toBe('');
    });

    it.each(['.', '..'])('üst dizine çıkan %s için istek gönderilmez', async (id) => {
      const result = await build(provider).checkStatus(id, 'buro-sentetik');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.status).toBe('ERROR');
    });
  });
});
