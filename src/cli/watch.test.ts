import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseWatchArgs, watch, formatEntry, type WatchOptions, type WatchIO } from './watch.js';
import { memoryStorage } from '../test/memory-storage.js';
import { startFakeClockwork } from '../test/fake-clockwork.js';
import { createHttpStorage } from '../storage/http.js';
import type { Storage } from '../storage/storage.js';

const T0 = 1795953580;

function options(argv: string[]): WatchOptions {
  const parsed = parseWatchArgs(argv);
  if ('error' in parsed || 'help' in parsed) throw new Error(JSON.stringify(parsed));
  return parsed;
}

/**
 * Runs watch with scripted ticks: `onTick(n)` runs before poll n+1, and the
 * loop is aborted after `ticks` sleeps.
 */
async function runTicks(
  opts: WatchOptions,
  storages: Record<string, Storage>,
  ticks: number,
  onTick: (n: number) => void = () => {}
) {
  const out: string[] = [];
  const err: string[] = [];
  const controller = new AbortController();
  let tick = 0;
  const io: WatchIO = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    sleep: async () => {
      tick++;
      if (tick >= ticks) controller.abort();
      else onTick(tick);
    },
    storageFor: (base) => storages[base.label],
    signal: controller.signal,
  };
  const code = await watch(opts, io);
  return { code, out, err };
}

describe('parseWatchArgs', () => {
  it('attaches label and auth to the preceding --base, global auth to all', () => {
    const parsed = options([
      '--token',
      'global',
      '--base',
      'https://portal.test',
      '--label',
      'portal',
      '--base',
      'https://api.test/__clockwork',
      '--password',
      'secret',
      '--match',
      'webhook',
      '--exclude-method',
      'GET',
      '--min-status',
      '0',
      '--types',
      'request,command',
      '--details',
      'errors,jobs',
      '--interval',
      '2',
    ]);
    expect(parsed.bases).toEqual([
      { label: 'portal', baseUrl: 'https://portal.test', token: 'global' },
      {
        label: 'api.test',
        baseUrl: 'https://api.test/__clockwork',
        token: 'global',
        password: 'secret',
      },
    ]);
    expect(parsed.filters).toMatchObject({
      match: 'webhook',
      excludeMethods: ['GET'],
      minStatus: 0,
      types: ['request', 'command'],
    });
    expect([...parsed.details]).toEqual(['errors', 'jobs']);
    expect(parsed.intervalSeconds).toBe(2);
    expect(parsed.since).toBeUndefined();
  });

  it('rejects bad input with a message', () => {
    expect(parseWatchArgs(['--format', 'xml'])).toEqual({
      error: expect.stringMatching(/--format/),
    });
    expect(parseWatchArgs(['--interval', 'soon'])).toEqual({
      error: expect.stringMatching(/number/),
    });
    expect(parseWatchArgs(['--match', '('])).toEqual({
      error: expect.stringMatching(/Invalid match/),
    });
    expect(parseWatchArgs(['--label', 'x'])).toEqual({ error: expect.stringMatching(/--base/) });
    expect(parseWatchArgs(['--details', 'sql'])).toEqual({
      error: expect.stringMatching(/--details/),
    });
    expect(parseWatchArgs(['--types', 'requests'])).toEqual({
      error: expect.stringMatching(/--types/),
    });
    expect(parseWatchArgs(['--nope'])).toHaveProperty('error');
  });

  it('falls back to a default base and honours --help', () => {
    expect(options([]).bases).toEqual([{ label: 'default' }]);
    expect(parseWatchArgs(['-h'])).toEqual({ help: true });
  });
});

describe('formatEntry', () => {
  const entry = {
    id: 'r1',
    time: T0,
    type: 'request' as const,
    method: 'POST',
    uri: '/x',
    responseStatus: 200,
    responseDuration: 3797.4,
  };

  it('prints one line with details', () => {
    expect(
      formatEntry('portal', entry, { jobs: ['SyncJob[sync]'], errors: { count: 0 } }, 'line')
    ).toBe('[portal] 11:59:40Z POST /x → 200 3797ms id=r1 | jobs: SyncJob[sync] | errors: 0');
  });

  it('prints JSON', () => {
    expect(JSON.parse(formatEntry('portal', entry, undefined, 'json'))).toEqual({
      label: 'portal',
      id: 'r1',
      timeIso: '2026-11-29T11:59:40Z',
      type: 'request',
      method: 'POST',
      uri: '/x',
      status: 200,
      durationMs: 3797,
    });
  });
});

describe('watch loop', () => {
  it('reports only entries after the starting point, across bases, filtered', async () => {
    const portal = memoryStorage([
      { id: 'p0', time: T0, method: 'GET', uri: '/old', responseStatus: 200 },
    ]);
    const api = memoryStorage([]);

    const { code, out } = await runTicks(
      options([
        '--base',
        'p',
        '--label',
        'portal',
        '--base',
        'a',
        '--label',
        'api',
        '--exclude-method',
        'GET',
        '--details',
        'jobs',
      ]),
      { portal, api },
      3,
      (n) => {
        if (n === 1) {
          portal.push({ id: 'p1', time: T0 + 1, method: 'GET', uri: '/skip' });
          portal.push({
            id: 'p2',
            time: T0 + 2,
            method: 'POST',
            uri: '/publish',
            responseStatus: 200,
            responseDuration: 10,
            queueJobs: [{ name: 'SyncJob', connection: 'sync' }],
          });
          api.push({
            id: 'a1',
            time: T0 + 3,
            method: 'PUT',
            uri: '/rest-hook/1/settings',
            responseStatus: 200,
            responseDuration: 93,
          });
        }
      }
    );

    expect(code).toBe(0);
    expect(out).toEqual([
      '[portal] 11:59:42Z POST /publish → 200 10ms id=p2 | jobs: SyncJob[sync]',
      '[api] 11:59:43Z PUT /rest-hook/1/settings → 200 93ms id=a1 | jobs: -',
    ]);
  });

  it('starts after --since', async () => {
    const storage = memoryStorage([
      { id: 'r1', time: T0, method: 'GET', uri: '/1' },
      { id: 'r2', time: T0 + 1, method: 'GET', uri: '/2' },
    ]);
    const { out } = await runTicks(options(['--since', 'r1', '--once']), { default: storage }, 1);
    expect(out).toEqual(['[default] 11:59:41Z GET /2 id=r2']);
  });

  it('exits as soon as --exit-on matches', async () => {
    const storage = memoryStorage([{ id: 'r0', time: T0 }]);
    const { code, out } = await runTicks(
      options(['--exit-on', 'publish']),
      { default: storage },
      10,
      (n) => {
        storage.push({
          id: `r${n}`,
          time: T0 + n,
          method: 'POST',
          uri: n === 2 ? '/publish' : '/other',
        });
      }
    );
    expect(code).toBe(0);
    expect(out[out.length - 1]).toContain('/publish');
    expect(out).toHaveLength(2);
  });

  it('reports unreachable after 3 failures and recovered afterwards', async () => {
    const real = memoryStorage([{ id: 'r0', time: T0 }]);
    let down = false;
    const flaky: Storage = {
      ...real,
      latest: () => (down ? Promise.reject(new Error('ECONNREFUSED')) : real.latest()),
      listAfter: (id, n) =>
        down ? Promise.reject(new Error('ECONNREFUSED')) : real.listAfter(id, n),
    };

    const { out, err } = await runTicks(options([]), { default: flaky }, 7, (n) => {
      down = n >= 1 && n <= 4;
      if (n === 5) real.push({ id: 'r1', time: T0 + 1, method: 'GET', uri: '/back' });
    });

    expect(err.filter((l) => l.includes('poll failed'))).toHaveLength(4);
    expect(out[0]).toMatch(/^\[default\] \S+ unreachable: ECONNREFUSED$/);
    expect(out[1]).toContain('GET /back');
    expect(out[2]).toMatch(/recovered$/);
    expect(out).toHaveLength(3);
  });

  it('prints an entry without details when the details fetch fails', async () => {
    const real = memoryStorage([{ id: 'r0', time: T0 }]);
    const flaky: Storage = {
      ...real,
      find: () => Promise.reject(new Error('timeout')),
    };
    const { out, err } = await runTicks(options(['--details', 'jobs']), { default: flaky }, 2, () =>
      real.push({ id: 'r1', time: T0 + 1, method: 'POST', uri: '/x' })
    );
    expect(out).toEqual(['[default] 11:59:41Z POST /x id=r1']);
    expect(err).toEqual(['[default] details for r1 unavailable: timeout']);
  });

  it('retries an entry whose handling failed instead of skipping it', async () => {
    const real = memoryStorage([{ id: 'r0', time: T0 }]);
    let failOnce = true;
    const opts = options([]);
    // Fail the poll after r1 is listed but before it is printed.
    const flaky: Storage = {
      ...real,
      listAfter: async (id, n) => {
        const entries = await real.listAfter(id, n);
        if (failOnce && entries.length > 0) {
          failOnce = false;
          return entries.map((e) =>
            e.id === 'r1'
              ? {
                  ...e,
                  get uri(): string {
                    throw new Error('boom');
                  },
                }
              : e
          );
        }
        return entries;
      },
    };
    const { out } = await runTicks(opts, { default: flaky }, 3, (n) => {
      if (n === 1) real.push({ id: 'r1', time: T0 + 1, method: 'GET', uri: '/r1' });
    });
    expect(out).toEqual(['[default] 11:59:41Z GET /r1 id=r1']);
  });

  it('reports the very first entry of an app that was empty at start', async () => {
    const storage = memoryStorage([]);
    const { out } = await runTicks(options([]), { default: storage }, 3, (n) => {
      if (n === 1) {
        storage.push({ id: 'f1', time: T0, method: 'GET', uri: '/first' });
        storage.push({ id: 'f2', time: T0 + 1, method: 'GET', uri: '/second' });
      }
    });
    expect(out.map((l) => l.split(' ').at(-1))).toEqual(['id=f1', 'id=f2']);
  });
});

describe('HTTP listAfter and the built CLI against a fake Clockwork server', () => {
  let fake: Awaited<ReturnType<typeof startFakeClockwork>> | undefined;
  afterEach(async () => {
    await fake?.close();
    fake = undefined;
  });

  it('pages forward with /{id}/next/{n}', async () => {
    fake = await startFakeClockwork([
      { id: 'a', time: T0, type: 'request', uri: '/a' },
      { id: 'b', time: T0 + 1, type: 'request', uri: '/b' },
      { id: 'c', time: T0 + 2, type: 'request', uri: '/c' },
    ]);
    const storage = createHttpStorage({ baseUrl: fake.baseUrl });
    expect((await storage.listAfter('a', 10)).map((e) => e.id)).toEqual(['b', 'c']);
    expect((await storage.listAfter('a', 1)).map((e) => e.id)).toEqual(['b']);
    expect(await storage.listAfter('c', 10)).toEqual([]);
  });

  it('follows store order, so a slow request stored late is reported once', async () => {
    // X started before Y but finished after it, so the index holds A, Y, X.
    fake = await startFakeClockwork([
      { id: 'A', time: T0, type: 'request', method: 'GET', uri: '/a' },
      { id: 'Y', time: T0 + 12, type: 'request', method: 'GET', uri: '/y' },
      { id: 'X', time: T0 + 10, type: 'request', method: 'GET', uri: '/x' },
    ]);
    const storage = createHttpStorage({ baseUrl: fake.baseUrl });
    expect((await storage.listAfter('A', 10)).map((e) => e.id)).toEqual(['Y', 'X']);

    const { out } = await runTicks(options(['--since', 'A']), { default: storage }, 3);
    expect(out.map((l) => l.split(' ').at(-1))).toEqual(['id=Y', 'id=X']);
  });

  it('reports a base answering 404 as unreachable', async () => {
    fake = await startFakeClockwork([]);
    const storage = createHttpStorage({ baseUrl: `${fake.baseUrl}/not-clockwork` });
    const { out, err } = await runTicks(options([]), { default: storage }, 4);
    expect(err[0]).toMatch(/HTTP 404/);
    expect(out).toEqual([expect.stringMatching(/unreachable: Clockwork API not found/)]);
  });

  it('treats an empty Clockwork store as reachable and reports its first entries', async () => {
    fake = await startFakeClockwork([]);
    const storage = createHttpStorage({ baseUrl: fake.baseUrl });
    const { out, err } = await runTicks(options([]), { default: storage }, 3, (n) => {
      if (n === 1) {
        fake!.push({ id: 'f1', time: T0, type: 'request', method: 'GET', uri: '/1' });
        fake!.push({ id: 'f2', time: T0 + 1, type: 'request', method: 'GET', uri: '/2' });
      }
    });
    expect(err).toEqual([]);
    expect(out.map((l) => l.split(' ').at(-1))).toEqual(['id=f1', 'id=f2']);
  });

  it('names queue jobs from jobName and matches it', async () => {
    fake = await startFakeClockwork([
      { id: 'a', time: T0, type: 'request', uri: '/a' },
      {
        id: 'j',
        time: T0 + 1,
        type: 'queue-job',
        jobName: 'App\\Jobs\\SendInvoice',
        responseDuration: 12,
      },
    ]);
    const storage = createHttpStorage({ baseUrl: fake.baseUrl });
    const { out } = await runTicks(
      options(['--since', 'a', '--match', 'SendInvoice', '--once']),
      { default: storage },
      1
    );
    expect(out).toEqual(['[default] 11:59:41Z job App\\Jobs\\SendInvoice 12ms id=j']);
  });

  const cli = join(process.cwd(), 'dist', 'index.js');

  it.skipIf(!existsSync(cli))('`watch --once` prints matching entries and exits 0', async () => {
    fake = await startFakeClockwork([
      { id: 'a', time: T0, type: 'request', method: 'GET', uri: '/a', responseStatus: 200 },
      {
        id: 'b',
        time: T0 + 1,
        type: 'request',
        method: 'POST',
        uri: '/webhooks',
        responseStatus: 500,
        responseDuration: 12,
      },
      { id: 'c', time: T0 + 2, type: 'request', method: 'GET', uri: '/c', responseStatus: 200 },
    ]);

    const result = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [
        cli,
        'watch',
        '--base',
        fake!.baseUrl,
        '--label',
        'fake',
        '--since',
        'a',
        '--min-status',
        '400',
        '--format',
        'json',
        '--once',
      ]);
      let stdout = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout }));
    });

    expect(result.code).toBe(0);
    const lines = result.stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([
      {
        label: 'fake',
        id: 'b',
        timeIso: '2026-11-29T11:59:41Z',
        type: 'request',
        method: 'POST',
        uri: '/webhooks',
        status: 500,
        durationMs: 12,
      },
    ]);
  });

  it.skipIf(!existsSync(cli))('`watch` with bad arguments exits 2 with usage', async () => {
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [cli, 'watch', '--format', 'xml']);
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('Usage: clockwork-mcp-remote watch');
  });
});
