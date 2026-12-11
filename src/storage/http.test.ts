import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHttpStorage, normalizeBaseUrl, toIndexEntry } from './http.js';

function mockFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  let callIndex = 0;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const response = responses[Math.min(callIndex, responses.length - 1)];
      callIndex++;

      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        text: async () => (response.body === null ? '' : JSON.stringify(response.body)),
        json: async () => response.body,
      } as unknown as Response;
    })
  );

  return calls;
}

describe('normalizeBaseUrl', () => {
  it('strips trailing slashes', () => {
    expect(normalizeBaseUrl('https://app.test/')).toBe('https://app.test');
    expect(normalizeBaseUrl('https://app.test///')).toBe('https://app.test');
  });

  it('strips trailing /__clockwork path', () => {
    expect(normalizeBaseUrl('https://app.test/__clockwork')).toBe('https://app.test');
    expect(normalizeBaseUrl('https://app.test/__clockwork/')).toBe('https://app.test');
  });

  it('leaves plain URLs untouched', () => {
    expect(normalizeBaseUrl('http://localhost:8000')).toBe('http://localhost:8000');
  });
});

describe('toIndexEntry', () => {
  it('maps a full request payload to index entry fields', () => {
    const payload = {
      id: 'req-1',
      time: 1705312345,
      type: 'request',
      method: 'GET',
      uri: '/api/users',
      controller: 'UserController@index',
      responseStatus: 200,
      responseDuration: 50,
      databaseQueries: [{ query: 'SELECT 1', duration: 1 }],
    } as never;

    expect(toIndexEntry(payload)).toEqual({
      id: 'req-1',
      time: 1705312345,
      timeIso: '2024-01-15T09:52:25Z',
      type: 'request',
      method: 'GET',
      uri: '/api/users',
      controller: 'UserController@index',
      responseStatus: 200,
      responseDuration: 50,
      commandName: undefined,
    });
  });
});

describe('createHttpStorage', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('find() fetches a single request by ID', async () => {
    const calls = mockFetch([{ status: 200, body: { id: 'req-1', type: 'request', time: 123 } }]);
    const storage = createHttpStorage({ baseUrl: 'https://app.test' });

    const result = await storage.find('req-1');

    expect(result?.id).toBe('req-1');
    expect(calls[0].url).toBe('https://app.test/__clockwork/req-1');
  });

  it('latest() fetches the latest request', async () => {
    const calls = mockFetch([{ status: 200, body: { id: 'latest-req', type: 'request', time: 456 } }]);
    const storage = createHttpStorage({ baseUrl: 'https://app.test' });

    const result = await storage.latest();

    expect(result?.id).toBe('latest-req');
    expect(calls[0].url).toBe('https://app.test/__clockwork/latest');
  });

  it('list() anchors pagination on the latest request ID', async () => {
    const calls = mockFetch([
      { status: 200, body: { id: 'newest', time: 1705312500, type: 'request' } },
      {
        status: 200,
        body: [
          { id: 'older', time: 1705312345, type: 'request' },
          { id: 'middle', time: 1705312400, type: 'request' },
        ],
      },
    ]);
    const storage = createHttpStorage({ baseUrl: 'https://app.test' });

    const entries = await storage.list();

    // First fetch resolves the latest ID, second pages backwards from it
    expect(calls[0].url).toBe('https://app.test/__clockwork/latest');
    expect(calls[1].url).toBe('https://app.test/__clockwork/newest/previous/99');

    expect(entries).toHaveLength(3);
    expect(entries[0].id).toBe('newest');
    expect(entries[1].id).toBe('middle');
    expect(entries[2].id).toBe('older');
  });

  it('list() returns just the latest when limit is 1', async () => {
    mockFetch([{ status: 200, body: { id: 'only', time: 1705312345, type: 'request' } }]);
    const storage = createHttpStorage({ baseUrl: 'https://app.test' });

    const entries = await storage.list(1);

    expect(entries).toHaveLength(1);
    expect(entries[0].id).toBe('only');
  });

  it('list() returns empty when no requests exist', async () => {
    mockFetch([{ status: 200, body: null }]);
    const storage = createHttpStorage({ baseUrl: 'https://app.test' });

    const entries = await storage.list();

    expect(entries).toHaveLength(0);
  });

  it('findMany() fetches multiple requests concurrently', async () => {
    const calls = mockFetch([
      { status: 200, body: { id: 'a', type: 'request', time: 1 } },
      { status: 404, body: null },
    ]);
    const storage = createHttpStorage({ baseUrl: 'https://app.test' });

    const results = await storage.findMany(['a', 'missing']);

    expect(results).toHaveLength(1);
    expect(results[0].id).toBe('a');
    expect(calls).toHaveLength(2);
  });

  it('findMany() returns empty array for no IDs', async () => {
    mockFetch([]);
    const storage = createHttpStorage({ baseUrl: 'https://app.test' });

    const results = await storage.findMany([]);

    expect(results).toHaveLength(0);
  });

  it('sends X-Clockwork-Auth header when token is configured', async () => {
    const calls = mockFetch([{ status: 200, body: { id: 'req-1', type: 'request', time: 1 } }]);
    const storage = createHttpStorage({
      baseUrl: 'https://app.test',
      auth: { token: 'my-token' },
    });

    await storage.find('req-1');

    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers['X-Clockwork-Auth']).toBe('my-token');
  });

  it('authenticates with username/password and caches the token', async () => {
    const calls = mockFetch([
      { status: 200, body: { token: 'hashed-token' } },
      { status: 200, body: { id: 'req-1', type: 'request', time: 1 } },
      { status: 200, body: { id: 'req-2', type: 'request', time: 2 } },
    ]);
    const storage = createHttpStorage({
      baseUrl: 'https://app.test',
      auth: { username: 'user', password: 'secret' },
    });

    await storage.find('req-1');
    await storage.find('req-2');

    // Auth call: POST /auth
    expect(calls[0].url).toBe('https://app.test/__clockwork/auth');
    expect(calls[0].init?.method).toBe('POST');
    // First data call uses the token
    expect((calls[1].init?.headers as Record<string, string>)['X-Clockwork-Auth']).toBe(
      'hashed-token'
    );
    // Token is cached - no second auth call
    expect(calls[2].url).toBe('https://app.test/__clockwork/req-2');
    expect((calls[2].init?.headers as Record<string, string>)['X-Clockwork-Auth']).toBe(
      'hashed-token'
    );
  });

  it('throws a descriptive error on 403', async () => {
    mockFetch([
      {
        status: 403,
        body: { message: ['password'], requires: ['password'] },
      },
    ]);
    const storage = createHttpStorage({ baseUrl: 'https://app.test' });

    await expect(storage.find('req-1')).rejects.toThrow(/403/);
  });

  it('returns null on 404 for find()', async () => {
    mockFetch([{ status: 404, body: null }]);
    const storage = createHttpStorage({ baseUrl: 'https://app.test' });

    const result = await storage.find('missing');

    expect(result).toBeNull();
  });
});
