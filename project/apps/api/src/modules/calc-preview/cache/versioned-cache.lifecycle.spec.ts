import { Test } from '@nestjs/testing';
import { VersionedCacheService } from './versioned-cache.service';

/** Temizlik zamanlayıcısı modül kapanınca durur; süreci ve testleri açık tutmaz. */
describe('VersionedCacheService kapanışı', () => {
  afterEach(() => jest.useRealTimers());

  it('çalışırken dakikada bir temizler, modül kapanınca zamanlayıcı kalmaz', async () => {
    jest.useFakeTimers();
    const before = jest.getTimerCount();
    const module = await Test.createTestingModule({ providers: [VersionedCacheService] }).compile();
    const cleanup = jest.spyOn(module.get(VersionedCacheService) as unknown as { cleanup(): void }, 'cleanup');
    expect(jest.getTimerCount()).toBe(before + 1);
    jest.advanceTimersByTime(60_000);
    expect(cleanup).toHaveBeenCalledTimes(1);

    await module.close();
    expect(jest.getTimerCount()).toBe(before);
    jest.advanceTimersByTime(180_000);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});
