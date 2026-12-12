import { describe, it, expect } from 'vitest';
import { memoryStorage } from '../test/memory-storage.js';
import type { buildSummary } from './requests.js';
import { listRequests, getRequest, searchRequests } from './requests.js';
import { getQueries } from './database.js';
import { getLogs } from './context.js';
import { listQueueJobs } from './queue.js';
import { traceDownstream } from './correlation.js';
import type { ClockworkRequest } from '../types/clockwork.js';

const T0 = 1795953580;

const publishRequest = {
  id: 'up-1',
  time: T0,
  method: 'POST',
  uri: '/api/admin/app/publish/status/8',
  controller: 'PublishController@status',
  responseStatus: 200,
  responseDuration: 3797,
  memoryUsage: 12 * 1024 * 1024,
  headers: { 'content-type': ['application/json'] },
  getData: { page: 1 },
  // Real Clockwork shape: every entry carries `exception`, null unless one was logged.
  log: [
    { level: 'warning', message: 'Method Foo::bar() is deprecated', exception: null },
    { level: 'warning', message: 'slow cache', exception: null },
    {
      level: 'error',
      message: 'failed to sync updated app to dashboard',
      context: {
        response: JSON.stringify({ status: 422, error: { fields: { slug: ['taken'] } } }),
      },
      exception: null,
    },
    {
      level: 'critical',
      message: 'boom',
      exception: { type: 'RuntimeException', message: 'boom!', file: '/app/Foo.php', line: 12 },
    },
    { level: 'info', message: 'x'.repeat(5000), exception: null },
  ],
  databaseQueries: [
    { query: 'select * from `rest_hook` where id = 1', duration: 2 },
    { query: 'update `rest_hook` set enabled = 1', duration: 3 },
    { query: 'update `apps` set name = ?', duration: 1 },
    { query: 'insert into `audit` (id) values (1)', duration: 1 },
  ],
  httpRequests: [
    {
      request: {
        method: 'put',
        url: 'https://api.example.test/admin/v2/rest-hook/42/settings',
        headers: { 'X-Request-Id': ['trace-abc'] },
      },
      response: { status: 200 },
      duration: 88,
    },
    { method: 'GET', url: 'https://api.example.test/health', responseStatus: 200, duration: 5 },
  ],
  queueJobs: [
    {
      name: 'App\\Jobs\\SyncAppWebhookSettingsJob',
      connection: 'sync',
      queue: 'default',
      time: T0 + 1,
    },
  ],
} as unknown as Partial<ClockworkRequest> & { id: string; time: number };

describe('list_requests forward cursor', () => {
  const storage = memoryStorage([
    { id: 'a', time: T0, method: 'GET', uri: '/a', responseStatus: 200 },
    { id: 'b', time: T0 + 1, method: 'POST', uri: '/webhooks', responseStatus: 200 },
    { id: 'c', time: T0 + 2, method: 'GET', uri: '/c', responseStatus: 200 },
    { id: 'd', time: T0 + 3, method: 'PUT', uri: '/publish', responseStatus: 500 },
  ]);

  it('returns entries after the cursor, oldest first, with a resumable cursor', async () => {
    const page = await listRequests(storage, { afterId: 'a' });
    expect(page.entries.map((e) => e.id)).toEqual(['b', 'c', 'd']);
    expect(page.cursor).toBe('d');
    expect(page.hasMore).toBe(false);
    expect(page.entries[0].timeIso).toBe('2026-11-29T11:59:41Z');
  });

  it('advances the cursor past filtered-out entries', async () => {
    const page = await listRequests(storage, { afterId: 'a', excludeMethods: ['GET'] });
    expect(page.entries.map((e) => e.id)).toEqual(['b', 'd']);
    expect(page.cursor).toBe('d');
  });

  it('resumes after the last returned entry when the limit cuts matches', async () => {
    const page = await listRequests(storage, { afterId: 'a', limit: 1 });
    expect(page.entries.map((e) => e.id)).toEqual(['b']);
    expect(page.cursor).toBe('b');
    expect(page.hasMore).toBe(true);
  });

  it('returns an empty page and keeps the cursor when nothing is new', async () => {
    expect(await listRequests(storage, { afterId: 'd' })).toEqual({
      entries: [],
      cursor: 'd',
      hasMore: false,
    });
  });

  it('applies the richer filters without a cursor', async () => {
    const entries = await listRequests(storage, { uriRegex: 'webhook|publish', minStatus: 400 });
    expect(entries.map((e) => e.id)).toEqual(['d']);
    const searched = await searchRequests(storage, { methods: ['post', 'put'] });
    expect(searched.map((e) => e.id)).toEqual(['d', 'b']);
  });
});

describe('get_request summary and sections', () => {
  const storage = memoryStorage([publishRequest]);

  it('builds a compact summary', async () => {
    const summary = (await getRequest(storage, { requestId: 'up-1', summary: true })) as ReturnType<
      typeof buildSummary
    >;
    expect(summary).toMatchObject({
      id: 'up-1',
      timeIso: '2026-11-29T11:59:40Z',
      request: 'POST /api/admin/app/publish/status/8',
      status: 200,
      durationMs: 3797,
      memoryMB: 12,
      warningsCount: 2,
      db: { queries: 4, selects: 1, updates: 2, inserts: 1, deletes: 0, others: 0 },
      httpOut: [
        {
          method: 'PUT',
          url: 'https://api.example.test/admin/v2/rest-hook/42/settings',
          status: 200,
          durationMs: 88,
        },
        { method: 'GET', url: 'https://api.example.test/health', status: 200, durationMs: 5 },
      ],
      jobs: [
        { name: 'App\\Jobs\\SyncAppWebhookSettingsJob', connection: 'sync', queue: 'default' },
      ],
    });
    expect(summary.errors).toHaveLength(2);
    expect(summary.errors[0].context).toEqual({
      response: { status: 422, error: { fields: { slug: ['taken'] } } },
    });
    expect(summary.exceptions).toEqual([
      { type: 'RuntimeException', message: 'boom!', file: '/app/Foo.php', line: 12 },
    ]);
  });

  it('returns only the requested sections, truncated by default', async () => {
    const result = (await getRequest(storage, {
      requestId: 'up-1',
      sections: ['meta', 'log'],
    })) as Record<string, unknown>;
    expect(Object.keys(result).sort()).toEqual(
      [
        'controller',
        'id',
        'log',
        'memoryUsage',
        'method',
        'responseDuration',
        'responseStatus',
        'time',
        'timeIso',
        'type',
        'uri',
      ].sort()
    );
    const longLog = (result.log as Array<{ message: string }>)[4].message;
    expect(longLog).toMatch(/^x{2000}…\[truncated 3000 chars\]$/);
  });

  it('counts only log entries that carry an exception', async () => {
    const result = (await getRequest(storage, {
      requestId: 'up-1',
      sections: ['exceptions'],
    })) as { exceptions: Array<{ message: string }> };
    expect(result.exceptions.map((e) => e.message)).toEqual(['boom']);
  });

  it('honours maxValueLength and the input section', async () => {
    const result = (await getRequest(storage, {
      requestId: 'up-1',
      sections: ['input', 'queueJobs'],
      maxValueLength: 10,
    })) as Record<string, unknown>;
    expect(result).toMatchObject({
      id: 'up-1',
      getData: { page: 1 },
      queueJobs: [{ name: 'App\\Jobs\\S…[truncated 24 chars]' }],
    });
  });

  it('keeps the full request by default, with timeIso', async () => {
    const result = await getRequest(storage, 'up-1');
    expect(result?.databaseQueries).toHaveLength(4);
    expect(result?.timeIso).toBe('2026-11-29T11:59:40Z');
  });
});

describe('get_queries filters', () => {
  const storage = memoryStorage([publishRequest]);

  it('counts updates on one table', async () => {
    expect(
      await getQueries(storage, {
        requestId: 'up-1',
        table: 'rest_hook',
        kind: 'update',
        countOnly: true,
      })
    ).toEqual({ count: 1 });
    expect(
      await getQueries(storage, {
        requestId: 'up-1',
        table: 'rest_hook',
        kind: 'delete',
        countOnly: true,
      })
    ).toEqual({ count: 0 });
  });

  it('filters by sqlRegex and kind', async () => {
    const queries = await getQueries(storage, {
      requestId: 'up-1',
      sqlRegex: 'SET',
      kind: 'update',
    });
    expect(queries.map((q) => q.query)).toEqual([
      'update `rest_hook` set enabled = 1',
      'update `apps` set name = ?',
    ]);
  });

  it('flags an unknown request instead of returning a bare zero count', async () => {
    expect(await getQueries(storage, { requestId: 'missing', countOnly: true })).toEqual({
      count: 0,
      found: false,
    });
  });
});

describe('get_logs filters', () => {
  const storage = memoryStorage([publishRequest]);

  it('keeps the previous behaviour by default', async () => {
    const logs = await getLogs(storage, { requestId: 'up-1' });
    expect(logs).toHaveLength(5);
    expect(typeof logs[2].context?.response).toBe('string');
  });

  it('treats critical as above error, so a minimum level keeps it', async () => {
    const logs = await getLogs(storage, { requestId: 'up-1', level: 'error' });
    expect(logs.map((l) => l.level)).toEqual(['error', 'critical']);
  });

  it('drops deprecations, filters by message and decodes JSON context', async () => {
    const logs = await getLogs(storage, {
      requestId: 'up-1',
      excludeDeprecations: true,
      messageRegex: 'sync|cache',
      decodeJson: true,
    });
    expect(logs.map((l) => l.message)).toEqual([
      'slow cache',
      'failed to sync updated app to dashboard',
    ]);
    expect(logs[1].context).toEqual({
      response: { status: 422, error: { fields: { slug: ['taken'] } } },
    });
  });
});

describe('list_queue_jobs includeInRequest', () => {
  const storage = memoryStorage([
    publishRequest,
    { id: 'job-1', time: T0 + 10, type: 'queue-job', controller: 'App\\Jobs\\SendMail' },
  ]);

  it('returns worker jobs and in-request jobs', async () => {
    const result = await listQueueJobs(storage, { includeInRequest: true });
    expect(result.jobs.map((j) => j.id)).toEqual(['job-1']);
    expect(result.inRequestJobs).toEqual([
      {
        source: 'in-request',
        name: 'App\\Jobs\\SyncAppWebhookSettingsJob',
        connection: 'sync',
        queue: 'default',
        time: T0 + 1,
        timeIso: '2026-11-29T11:59:41Z',
        requestId: 'up-1',
        request: 'POST /api/admin/app/publish/status/8',
      },
    ]);
  });

  it('filters in-request jobs by job name', async () => {
    const result = await listQueueJobs(storage, { includeInRequest: true, job: 'Nope' });
    expect(result.inRequestJobs).toEqual([]);
  });
});

describe('trace_downstream', () => {
  const upstream = memoryStorage([publishRequest]);

  it('matches by method and path within the window, and reports the rest', async () => {
    const downstream = memoryStorage([
      {
        id: 'early',
        time: T0 - 60,
        method: 'PUT',
        uri: '/admin/v2/rest-hook/42/settings',
        responseStatus: 200,
      },
      {
        id: 'dn-1',
        time: T0 + 2,
        method: 'PUT',
        uri: '/admin/v2/rest-hook/42/settings?x=1',
        responseStatus: 200,
        responseDuration: 93,
      },
      { id: 'other', time: T0 + 3, method: 'GET', uri: '/unrelated', responseStatus: 200 },
    ]);

    const result = await traceDownstream(upstream, downstream, {
      requestId: 'up-1',
      downstreamBaseUrl: 'x',
    });
    expect(result.pairs).toHaveLength(1);
    expect(result.pairs[0]).toMatchObject({
      call: 'PUT https://api.example.test/admin/v2/rest-hook/42/settings → 200',
      matchedBy: 'method+path',
      downstream: { id: 'dn-1', status: 200, durationMs: 93 },
    });
    expect(result.unmatchedCalls).toEqual(['GET https://api.example.test/health → 200']);
    expect(result.unmatchedDownstream.map((e) => e.id)).toEqual(['other']);
    expect(result.warning).toBeUndefined();
  });

  it('prefers a shared request-id header over method and path', async () => {
    const downstream = memoryStorage([
      { id: 'path-match', time: T0 + 1, method: 'PUT', uri: '/admin/v2/rest-hook/42/settings' },
      {
        id: 'header-match',
        time: T0 + 2,
        method: 'PUT',
        uri: '/admin/v2/rest-hook/42/settings',
        headers: { 'x-request-id': ['trace-abc'] } as unknown as Record<string, string>,
      },
    ]);

    const result = await traceDownstream(upstream, downstream, {
      requestId: 'up-1',
      downstreamBaseUrl: 'x',
    });
    expect(result.pairs[0]).toMatchObject({
      matchedBy: 'header',
      downstream: { id: 'header-match' },
    });
  });

  it("lets a later header match win over an earlier call's path fallback", async () => {
    const twoCalls = memoryStorage([
      {
        id: 'up-2',
        time: T0,
        responseDuration: 100,
        httpRequests: [
          { method: 'PUT', url: 'https://api.example.test/orders/1' },
          {
            request: {
              method: 'PUT',
              url: 'https://api.example.test/orders/1',
              headers: { 'x-request-id': ['second'] },
            },
          },
        ],
      } as unknown as Partial<ClockworkRequest> & { id: string; time: number },
    ]);
    const downstream = memoryStorage([
      {
        id: 'for-second',
        time: T0 + 1,
        method: 'PUT',
        uri: '/orders/1',
        headers: { 'x-request-id': ['second'] } as unknown as Record<string, string>,
      },
      { id: 'for-first', time: T0 + 2, method: 'PUT', uri: '/orders/1' },
    ]);

    const result = await traceDownstream(twoCalls, downstream, {
      requestId: 'up-2',
      downstreamBaseUrl: 'x',
    });
    expect(result.pairs.map((p) => [p.matchedBy, p.downstream.id])).toEqual([
      ['method+path', 'for-first'],
      ['header', 'for-second'],
    ]);
    expect(result.warning).toBeUndefined();
  });

  it('fetches no downstream requests when there is nothing to match', async () => {
    const quiet = memoryStorage([{ id: 'up-3', time: T0, method: 'GET', uri: '/' }]);
    const downstream = memoryStorage([{ id: 'd1', time: T0 + 1, method: 'GET', uri: '/' }]);
    const fetched: string[][] = [];
    const spy = {
      ...downstream,
      findMany: (ids: string[]) => {
        fetched.push(ids);
        return downstream.findMany(ids);
      },
    };
    const result = await traceDownstream(quiet, spy, { requestId: 'up-3', downstreamBaseUrl: 'x' });
    expect(fetched).toEqual([[]]);
    expect(result.unmatchedDownstream.map((e) => e.id)).toEqual(['d1']);
  });

  it('reports a missing upstream request', async () => {
    const result = await traceDownstream(upstream, memoryStorage([]), {
      requestId: 'nope',
      downstreamBaseUrl: 'x',
    });
    expect(result.error).toMatch(/not found/);
  });
});
