import { parseInteractiveOnly } from './interactive-only';

describe('interactive-only host policy', () => {
  it('preserves legacy launch and rejects ambiguous input', () => {
    expect(parseInteractiveOnly(undefined)).toBe(false);
    expect(parseInteractiveOnly('0')).toBe(false);
    expect(parseInteractiveOnly('1')).toBe(true);
    for (const value of ['', 'true', ' 1', '01', 'no']) {
      expect(() => parseInteractiveOnly(value)).toThrow('INVALID_HUKUK_INTERACTIVE_ONLY');
    }
  });

  it.each(['0', '1'])('pins all scheduler switches at module load (%s)', (value) => {
    const original = process.env.HUKUK_INTERACTIVE_ONLY;
    try {
      process.env.HUKUK_INTERACTIVE_ONLY = value;
      jest.isolateModules(() => {
        const policy = jest.requireActual<typeof import('./interactive-only')>('./interactive-only');
        const { ScheduleModule } = jest.requireActual<typeof import('@nestjs/schedule')>('@nestjs/schedule');
        const registration = ScheduleModule.forRoot(policy.SCHEDULE_OPTIONS);
        const options = registration.providers?.find(
          (provider) => typeof provider === 'object' && 'useValue' in provider && provider.useValue?.cronJobs !== undefined,
        );
        if (!options || typeof options !== 'object' || !('useValue' in options)) throw new Error('No scheduler options');
        expect(options.useValue).toMatchObject({
          cronJobs: value === '0', intervals: value === '0', timeouts: value === '0',
        });
        delete process.env.HUKUK_INTERACTIVE_ONLY;
        expect(policy.INTERACTIVE_ONLY).toBe(value === '1');
        if (value === '1') {
          expect(policy.SCHEDULE_OPTIONS).toEqual({ cronJobs: false, intervals: false, timeouts: false });
          expect(Object.isFrozen(policy.SCHEDULE_OPTIONS)).toBe(true);
        } else {
          expect(policy.SCHEDULE_OPTIONS).toBeUndefined();
        }
      });
    } finally {
      if (original === undefined) delete process.env.HUKUK_INTERACTIVE_ONLY;
      else process.env.HUKUK_INTERACTIVE_ONLY = original;
    }
  });
});
