import { parseArgs } from 'node:util';
import {
  createStorage,
  resolveStorage,
  type ResolveEnv,
  type Storage,
} from '../storage/storage.js';
import { normalizeBaseUrl } from '../storage/http.js';
import type { ClockworkRequest, IndexEntry } from '../types/clockwork.js';
import { createEntryMatcher, type EntryFilters } from '../tools/filters.js';
import { describeHttpCall } from '../tools/requests.js';
import { compileRegex, toIso } from '../tools/shared.js';

/** Consecutive failed polls before a base is reported unreachable. */
const UNREACHABLE_AFTER = 3;
/** Entries read per forward page; a full page triggers another read in the same tick. */
const PAGE_SIZE = 100;
/** Upper bound on pages drained per tick, so one flooded base cannot stall the others. */
const MAX_PAGES_PER_TICK = 10;

const DETAIL_KINDS = ['errors', 'http', 'jobs'] as const;
const ENTRY_TYPES = ['request', 'command', 'queue-job', 'test'];
type DetailKind = (typeof DETAIL_KINDS)[number];

export const WATCH_USAGE = `Usage: clockwork-mcp-remote watch [options]

Polls one or more Clockwork apps and prints one line per new matching entry.

Apps:
  --base <url>              Clockwork app to watch (repeatable). Without --base,
                            CLOCKWORK_BASE_URL / local storage is used.
  --label <name>            Name for the preceding --base in output
  --token <token>           X-Clockwork-Auth token (after a --base: that base only)
  --username <name>         Clockwork username (same scoping as --token)
  --password <password>     Clockwork password (same scoping as --token)

Filters:
  --match <regex>           Case-insensitive regex over uri, controller, command/job/test name
  --method <m>              Only this HTTP method (repeatable)
  --exclude-method <m>      Skip this HTTP method (repeatable)
  --min-status <n>          Minimum HTTP status (entries without a status are skipped)
  --max-status <n>          Maximum HTTP status
  --types <list>            Entry types, comma-separated: request,command,queue-job,test

Output:
  --format line|json        One text line or one JSON object per entry (default line)
  --details <list>          Append errors,http,jobs (comma-separated) to each entry
  --exit-on <regex>         Exit with code 0 once an output line matches
  --since <id|latest>       Start after this entry ID (default latest: only new entries)
  --interval <seconds>      Poll interval (default 10)
  --once                    Poll once, then exit
  -h, --help                Show this help
`;

interface BaseConfig {
  label: string;
  baseUrl?: string;
  username?: string;
  password?: string;
  token?: string;
}

export interface WatchOptions {
  bases: BaseConfig[];
  filters: EntryFilters;
  format: 'line' | 'json';
  details: Set<DetailKind>;
  exitOn?: RegExp;
  since?: string;
  intervalSeconds: number;
  once: boolean;
}

export interface WatchIO {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Waits between polls; resolves early when the signal aborts. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  storageFor: (base: BaseConfig) => Storage;
  signal: AbortSignal;
}

/**
 * Parses watch CLI arguments. Auth flags given after a --base apply to that
 * base; given before any --base they apply to every base.
 * @param argv - Arguments after the `watch` subcommand
 * @returns Parsed options, or a usage error message
 */
export function parseWatchArgs(argv: string[]): WatchOptions | { error: string } | { help: true } {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      tokens: true,
      allowPositionals: false,
      options: {
        base: { type: 'string', multiple: true },
        label: { type: 'string', multiple: true },
        token: { type: 'string', multiple: true },
        username: { type: 'string', multiple: true },
        password: { type: 'string', multiple: true },
        match: { type: 'string' },
        method: { type: 'string', multiple: true },
        'exclude-method': { type: 'string', multiple: true },
        'min-status': { type: 'string' },
        'max-status': { type: 'string' },
        types: { type: 'string' },
        format: { type: 'string' },
        details: { type: 'string' },
        'exit-on': { type: 'string' },
        since: { type: 'string' },
        interval: { type: 'string' },
        once: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  const values = parsed.values as Record<string, string | string[] | boolean | undefined>;
  if (values.help) return { help: true };

  // Walk tokens in order so per-base flags attach to the --base before them.
  const global: Omit<BaseConfig, 'label'> = {};
  const bases: BaseConfig[] = [];
  for (const token of parsed.tokens ?? []) {
    if (token.kind !== 'option' || token.value === undefined) continue;
    const current = bases[bases.length - 1];
    switch (token.name) {
      case 'base':
        bases.push({ label: '', baseUrl: token.value });
        break;
      case 'label':
        if (!current) return { error: '--label must follow a --base' };
        current.label = token.value;
        break;
      case 'token':
      case 'username':
      case 'password':
        (current ?? global)[token.name] = token.value;
        break;
    }
  }

  const resolved: BaseConfig[] =
    bases.length > 0
      ? bases.map((b) => ({
          ...global,
          ...b,
          label: b.label || hostOf(b.baseUrl!),
        }))
      : [{ ...global, label: 'default' }];

  const number = (name: string): number | undefined | { error: string } => {
    const raw = values[name] as string | undefined;
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : { error: `--${name} must be a number, got "${raw}"` };
  };
  const minStatus = number('min-status');
  const maxStatus = number('max-status');
  const interval = number('interval');
  for (const n of [minStatus, maxStatus, interval]) {
    if (typeof n === 'object') return n;
  }
  if (interval !== undefined && (interval as number) <= 0) {
    return { error: '--interval must be greater than 0' };
  }

  const format = (values.format as string | undefined) ?? 'line';
  if (format !== 'line' && format !== 'json') {
    return { error: `--format must be line or json, got "${format}"` };
  }

  const details = new Set<DetailKind>();
  for (const kind of splitList(values.details as string | undefined)) {
    if (!DETAIL_KINDS.includes(kind as DetailKind)) {
      return { error: `--details accepts ${DETAIL_KINDS.join(', ')}; got "${kind}"` };
    }
    details.add(kind as DetailKind);
  }

  const types = splitList(values.types as string | undefined);
  const unknownType = types.find((t) => !ENTRY_TYPES.includes(t));
  if (unknownType) {
    return { error: `--types accepts ${ENTRY_TYPES.join(', ')}; got "${unknownType}"` };
  }

  const filters: EntryFilters = {
    match: values.match as string | undefined,
    methods: values.method as string[] | undefined,
    excludeMethods: values['exclude-method'] as string[] | undefined,
    minStatus: minStatus as number | undefined,
    maxStatus: maxStatus as number | undefined,
    types,
  };

  let exitOn: RegExp | undefined;
  try {
    createEntryMatcher(filters); // validates --match early
    exitOn = values['exit-on'] ? compileRegex(values['exit-on'] as string, '--exit-on') : undefined;
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  const since = values.since as string | undefined;

  return {
    bases: resolved,
    filters,
    format,
    details,
    exitOn,
    since: since && since !== 'latest' ? since : undefined,
    intervalSeconds: (interval as number | undefined) ?? 10,
    once: Boolean(values.once),
  };
}

function splitList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function hostOf(url: string): string {
  try {
    return new URL(normalizeBaseUrl(url)).host;
  } catch {
    return url;
  }
}

/** `11:59:49Z` from an epoch time. */
function clock(time: number): string {
  return toIso(time)?.slice(11) ?? '?';
}

interface EntryDetails {
  errors?: { count: number; first?: string };
  http?: string[];
  jobs?: string[];
}

function collectDetails(request: ClockworkRequest, kinds: Set<DetailKind>): EntryDetails {
  const details: EntryDetails = {};
  if (kinds.has('errors')) {
    const errors = (request.log ?? []).filter((l) =>
      ['error', 'critical', 'alert', 'emergency'].includes((l.level ?? '').toLowerCase())
    );
    details.errors = {
      count: errors.length,
      first: errors[0] ? String(errors[0].message).slice(0, 160) : undefined,
    };
  }
  if (kinds.has('http')) {
    details.http = (request.httpRequests ?? []).map((call) => {
      const { method, url, status } = describeHttpCall(call);
      return `${method ?? '?'} ${url ?? '?'} → ${status ?? '?'}`;
    });
  }
  if (kinds.has('jobs')) {
    details.jobs = (request.queueJobs ?? []).map(
      (job) => `${job.name ?? '?'}${job.connection ? `[${job.connection}]` : ''}`
    );
  }
  return details;
}

function describe(entry: IndexEntry): string {
  if (entry.type === 'command') return `artisan ${entry.commandName ?? ''}`.trim();
  if (entry.type === 'queue-job')
    return `job ${entry.jobName ?? entry.controller ?? entry.commandName ?? ''}`.trim();
  if (entry.type === 'test')
    return `test ${entry.testName ?? entry.controller ?? entry.uri ?? ''}`.trim();
  const status = entry.responseStatus !== undefined ? ` → ${entry.responseStatus}` : '';
  return `${entry.method ?? ''} ${entry.uri ?? ''}${status}`.trim();
}

/**
 * Formats one entry as a text line or JSON.
 * @param label - Base label
 * @param entry - Index entry
 * @param details - Optional details
 * @param format - Output format
 * @returns Output line
 */
export function formatEntry(
  label: string,
  entry: IndexEntry,
  details: EntryDetails | undefined,
  format: 'line' | 'json'
): string {
  if (format === 'json') {
    return JSON.stringify({
      label,
      id: entry.id,
      timeIso: toIso(entry.time),
      type: entry.type,
      method: entry.method,
      uri: entry.uri,
      controller: entry.controller,
      commandName: entry.commandName,
      status: entry.responseStatus,
      durationMs:
        entry.responseDuration !== undefined ? Math.round(entry.responseDuration) : undefined,
      ...details,
    });
  }

  const duration =
    entry.responseDuration !== undefined ? ` ${Math.round(entry.responseDuration)}ms` : '';
  let line = `[${label}] ${clock(entry.time)} ${describe(entry)}${duration} id=${entry.id}`;
  if (details?.jobs) line += ` | jobs: ${details.jobs.join(', ') || '-'}`;
  if (details?.http) line += ` | http: ${details.http.join(', ') || '-'}`;
  if (details?.errors) {
    line += ` | errors: ${details.errors.count}`;
    if (details.errors.first) line += ` (${details.errors.first})`;
  }
  return line;
}

function formatEvent(
  label: string,
  event: 'unreachable' | 'recovered',
  format: 'line' | 'json',
  error?: string
): string {
  const now = Date.now() / 1000;
  if (format === 'json') {
    return JSON.stringify({ label, event, timeIso: toIso(now), error });
  }
  return `[${label}] ${clock(now)} ${event}${error ? `: ${error}` : ''}`;
}

interface BaseState {
  config: BaseConfig;
  storage: Storage;
  /** Last entry seen; undefined until anchored. */
  cursor?: string;
  anchored: boolean;
  failures: number;
  unreachable: boolean;
}

/**
 * Runs the watch loop until --exit-on matches, --once completes or the signal aborts.
 * @param options - Parsed watch options
 * @param io - Output, sleep, storage and abort hooks
 * @returns Process exit code
 */
export async function watch(options: WatchOptions, io: WatchIO): Promise<number> {
  const matches = createEntryMatcher(options.filters);
  const states: BaseState[] = options.bases.map((config) => ({
    config,
    storage: io.storageFor(config),
    cursor: options.since,
    anchored: options.since !== undefined,
    failures: 0,
    unreachable: false,
  }));

  /** Returns true when an --exit-on match was printed. */
  const emit = (line: string): boolean => {
    io.out(line);
    return options.exitOn?.test(line) ?? false;
  };

  const pollBase = async (state: BaseState): Promise<boolean> => {
    const { label } = state.config;
    try {
      if (!state.anchored) {
        // Start after the newest entry, so only new traffic is reported.
        const latest = await latestOrFail(state);
        state.anchored = true;
        state.cursor = latest?.id;
      } else if (state.cursor === undefined) {
        // Nothing was recorded when we anchored, so everything recorded since is
        // new. The listing pages back from the latest entry, so it holds all of
        // them (up to its 100-entry cap); report them oldest first.
        const latest = await latestOrFail(state);
        if (latest) {
          const entries = (await state.storage.list()).slice().reverse();
          for (const entry of entries) {
            if (await handleEntry(state, entry)) return true;
          }
          state.cursor = latest.id;
        }
      }

      for (let page = 0; state.cursor !== undefined && page < MAX_PAGES_PER_TICK; page++) {
        const entries = await state.storage.listAfter(state.cursor, PAGE_SIZE);
        for (const entry of entries) {
          const exited = await handleEntry(state, entry);
          // Advance only once the entry is handled, so a failed poll retries it.
          state.cursor = entry.id;
          if (exited) return true;
        }
        if (entries.length < PAGE_SIZE) break;
      }

      if (state.unreachable && emit(formatEvent(label, 'recovered', options.format))) return true;
      state.failures = 0;
      state.unreachable = false;
      return false;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.failures++;
      io.err(`[${label}] poll failed (${state.failures}): ${message}`);
      if (state.failures >= UNREACHABLE_AFTER && !state.unreachable) {
        state.unreachable = true;
        return emit(formatEvent(label, 'unreachable', options.format, message));
      }
      return false;
    }
  };

  /**
   * Latest entry, or null when nothing is recorded. A null from an HTTP base
   * may also mean the URL is wrong, so it is confirmed with a ping, which
   * throws on a 404 and makes the poll count as a failure.
   */
  const latestOrFail = async (state: BaseState) => {
    const latest = await state.storage.latest();
    if (!latest) await state.storage.ping?.();
    return latest;
  };

  const handleEntry = async (state: BaseState, entry: IndexEntry): Promise<boolean> => {
    if (!matches(entry)) return false;
    let details: EntryDetails | undefined;
    if (options.details.size > 0) {
      // A failed details fetch must not lose the entry: print it without details.
      try {
        const request = await state.storage.find(entry.id);
        details = request ? collectDetails(request, options.details) : undefined;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        io.err(`[${state.config.label}] details for ${entry.id} unavailable: ${message}`);
      }
    }
    return emit(formatEntry(state.config.label, entry, details, options.format));
  };

  while (!io.signal.aborted) {
    const results = await Promise.all(states.map(pollBase));
    if (results.some(Boolean)) return 0;
    if (options.once) return 0;
    await io.sleep(options.intervalSeconds * 1000, io.signal);
  }
  return 0;
}

/**
 * CLI entry point for `clockwork-mcp-remote watch`.
 * @param argv - Arguments after `watch`
 * @param env - Environment, used when no --base is given
 * @returns Process exit code
 */
export async function runWatch(
  argv: string[],
  env: ResolveEnv = process.env as ResolveEnv
): Promise<number> {
  const options = parseWatchArgs(argv);
  if ('help' in options) {
    process.stdout.write(WATCH_USAGE);
    return 0;
  }
  if ('error' in options) {
    process.stderr.write(`${options.error}\n\n${WATCH_USAGE}`);
    return 2;
  }

  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const timeout = env.CLOCKWORK_HTTP_TIMEOUT ? Number(env.CLOCKWORK_HTTP_TIMEOUT) : undefined;

  try {
    return await watch(options, {
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
      sleep: (ms, signal) =>
        new Promise((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          }, ms);
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      storageFor: (base) =>
        base.baseUrl
          ? createStorage({
              driver: 'http',
              timeout,
              http: {
                baseUrl: base.baseUrl,
                auth: { username: base.username, password: base.password, token: base.token },
              },
            })
          : resolveStorage({
              ...env,
              CLOCKWORK_AUTH_USERNAME: base.username ?? env.CLOCKWORK_AUTH_USERNAME,
              CLOCKWORK_AUTH_PASSWORD: base.password ?? env.CLOCKWORK_AUTH_PASSWORD,
              CLOCKWORK_AUTH_TOKEN: base.token ?? env.CLOCKWORK_AUTH_TOKEN,
            }),
      signal: controller.signal,
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
