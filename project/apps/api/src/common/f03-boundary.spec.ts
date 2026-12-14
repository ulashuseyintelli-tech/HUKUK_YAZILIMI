type Boundary = typeof import('./f03-boundary');

function load(profile: string | undefined = '1', interactive = '1'): Boundary {
  const initial = process.env;
  try {
    process.env = { ...initial, HUKUK_INTERACTIVE_ONLY: interactive };
    if (profile === 'absent') delete process.env.HUKUK_F03_LIMITED_WRITES;
    else process.env.HUKUK_F03_LIMITED_WRITES = profile;
    let api!: Boundary;
    jest.isolateModules(() => { api = require('./f03-boundary'); });
    return api;
  } finally {
    process.env = initial;
  }
}

describe('F03 interactive profile', () => {
  const api = load();
  it('rejects a non-interactive restricted profile', () => {
    expect(() => load('1', '0')).toThrow('F03_PROFILE_INVALID');
    expect(() => load('true')).toThrow('F03_PROFILE_INVALID');
  });
  it.each(['0', 'absent'])('preserves base access checks when inactive (%s)', (flag) => {
    const base = load(flag, '0');
    expect(base.limited).toBe(false);
    expect(() => base.checkFinance({ canSeeFinance: true })).not.toThrow();
    expect(() => base.checkSensitiveContent()).not.toThrow();
  });
  it.each(['canSeeFinance', 'canApproveFinance', 'canPrepareCollectionDisposition'] as const)(
    'freezes %s on creation and edits', (field) => {
      const yes = { [field]: true }, no = { [field]: false };
      expect(() => api.checkFinance(yes)).toThrow();
      expect(() => api.checkFinance(yes, no)).toThrow();
      expect(() => api.checkFinance(no, yes)).toThrow();
      expect(() => api.checkFinance(no)).not.toThrow();
      expect(() => api.checkFinance(yes, yes)).not.toThrow();
      expect(() => api.checkFinance({}, yes)).not.toThrow();
    });
  it('keeps the omitted contact group and its audit count outside the restricted profile', async () => {
    const base = load('absent', '0');
    const remove = jest.fn();
    const tx = { clientContact: { deleteMany: remove } } as unknown as Parameters<typeof base.clearChannels>[0];
    await base.clearChannels(tx, 't', 'c', 'u', 4, { phones: [] });
    expect(remove).toHaveBeenCalledWith({ where: { clientId: 'c', type: { in: ['MOBILE', 'HOME_PHONE', 'WORK_PHONE', 'FAX'] } } });
    await base.clearChannels(tx, 't', 'c', 'u', 5, { emails: [] });
    expect(remove).toHaveBeenLastCalledWith({ where: { clientId: 'c', type: { in: ['EMAIL'] } } });
    const { buildContactsDiff } = await import('../modules/client/client-audit.util');
    const before = [{ type: 'EMAIL', value: 'a@example.invalid' }, { type: 'MOBILE', value: '5550000000' }];
    expect(buildContactsDiff(before, [], undefined).emails.newCount).toBe(1);
    expect(buildContactsDiff(before, undefined, []).phones.newCount).toBe(1);
  });
  it('denies special content access', () => {
    expect(() => api.checkSensitiveContent()).toThrow();
  });
  it('rejects invalid or mixed contact groups', () => {
    expect(() => api.checkChannels({ phones: [{ value: 'x', type: 'EMAIL' }] })).toThrow();
    expect(() => api.checkChannels({ emails: [{ value: ' ' }] })).toThrow();
    expect(() => api.checkChannels({ phones: [] })).not.toThrow();
    expect(() => api.checkChannels({ phones: [{ value: '1', type: 'FAX' }] })).not.toThrow();
  });
  it('never requests broad deletion and binds only the supplied contact group', async () => {
    const raw = jest.fn().mockResolvedValue([]), remove = jest.fn();
    const tx = { $queryRaw: raw, clientContact: { deleteMany: remove } } as unknown as Parameters<typeof api.clearChannels>[0];
    await expect(api.clearChannels(tx, 't', 'c', undefined, 4, { phones: [] })).rejects.toThrow();
    await expect(api.clearChannels(tx, 't', 'c', 'u', 4, {})).rejects.toThrow();
    expect(raw).not.toHaveBeenCalled();
    await api.clearChannels(tx, 't', 'c', 'u', 4, { emails: [] });
    expect(raw.mock.calls[0].slice(1)).toEqual(['t', 'c', 'u', 4, false, true]);
    expect(remove).not.toHaveBeenCalled();
  });
});
