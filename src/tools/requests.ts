import type { Storage } from '../storage/storage.js';
import type {
  ClockworkRequest,
  IndexEntry,
  LogEntry,
  OutgoingHttpRequest,
  QueueJobRecord,
} from '../types/clockwork.js';
import type {
  GetRequestInput,
  ListRequestsInput,
  RequestSection,
  SearchRequestsInput,
} from '../types/tools.js';
import { createEntryMatcher } from './filters.js';
import { classifySql, decodeJsonStrings, toIso, truncateValues, withIso } from './shared.js';

/** How many entries one forward-cursor poll reads from storage. */
const CURSOR_PAGE_SIZE = 100;

/** Default string truncation when `sections` is requested. */
const DEFAULT_SECTION_VALUE_LENGTH = 2000;

/** Log levels counted as errors in the summary. */
const ERROR_LEVELS = new Set(['error', 'critical', 'alert', 'emergency']);

export interface CursorPage {
  entries: IndexEntry[];
  /** Pass back as `afterId` to receive only newer entries. */
  cursor: string;
  /** True when more matching entries are waiting past this page. */
  hasMore: boolean;
}

/**
 * Lists recent Clockwork requests with optional filtering and pagination.
 * With `afterId`, reads forward from that entry and returns a cursor page.
 * @param storage - Storage interface
 * @param input - Filter and pagination options
 * @returns Matching index entries (newest first), or a cursor page with `afterId`
 */
export async function listRequests(
  storage: Storage,
  input: ListRequestsInput & { afterId: string }
): Promise<CursorPage>;
export async function listRequests(
  storage: Storage,
  input: ListRequestsInput & { afterId?: undefined }
): Promise<IndexEntry[]>;
export async function listRequests(
  storage: Storage,
  input: ListRequestsInput
): Promise<IndexEntry[] | CursorPage>;
export async function listRequests(
  storage: Storage,
  input: ListRequestsInput
): Promise<IndexEntry[] | CursorPage> {
  const matches = createEntryMatcher(input);
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 20;

  if (input.afterId) {
    const fetched = await storage.listAfter(input.afterId, CURSOR_PAGE_SIZE);
    const matched = fetched.filter(matches);
    const entries = matched.slice(offset, offset + limit);
    const hasMore = matched.length > offset + limit || fetched.length >= CURSOR_PAGE_SIZE;

    // When matches were cut by the limit, resume after the last returned one
    // so nothing is skipped; otherwise skip everything already read.
    let cursor = input.afterId;
    if (matched.length > offset + limit && entries.length > 0) {
      cursor = entries[entries.length - 1].id;
    } else if (fetched.length > 0) {
      cursor = fetched[fetched.length - 1].id;
    }

    return { entries, cursor, hasMore };
  }

  const entries = (await storage.list()).filter(matches);
  return entries.slice(offset, offset + limit);
}

/**
 * Gets a request by ID: the full request, a compact summary, or selected sections.
 * @param storage - Storage interface
 * @param input - Request ID plus summary / sections / maxValueLength options
 * @returns Request data in the requested shape, or null if not found
 */
export async function getRequest(
  storage: Storage,
  input: string
): Promise<(ClockworkRequest & { timeIso?: string }) | null>;
export async function getRequest(storage: Storage, input: GetRequestInput): Promise<unknown>;
export async function getRequest(
  storage: Storage,
  input: GetRequestInput | string
): Promise<unknown> {
  const options: GetRequestInput = typeof input === 'string' ? { requestId: input } : input;
  const request = await storage.find(options.requestId);
  if (!request) return null;

  if (options.summary) {
    return buildSummary(request);
  }

  if (options.sections && options.sections.length > 0) {
    const picked = pickSections(request, options.sections);
    return truncateValues(picked, options.maxValueLength ?? DEFAULT_SECTION_VALUE_LENGTH);
  }

  const full = withIso(request);
  return options.maxValueLength !== undefined ? truncateValues(full, options.maxValueLength) : full;
}

/**
 * Gets the most recent Clockwork request.
 * @param storage - Storage interface
 * @returns Most recent request data or null if no requests exist
 */
export async function getLatestRequest(storage: Storage): Promise<ClockworkRequest | null> {
  const request = await storage.latest();
  return request ? withIso(request) : null;
}

/**
 * Searches requests by controller, URI, status code, duration, method or time.
 * @param storage - Storage interface
 * @param input - Search criteria and pagination options
 * @returns Array of matching index entries
 */
export async function searchRequests(
  storage: Storage,
  input: SearchRequestsInput
): Promise<IndexEntry[]> {
  const matches = createEntryMatcher(input);
  const entries = (await storage.list()).filter(matches);

  const offset = input.offset ?? 0;
  const limit = input.limit ?? 20;

  return entries.slice(offset, offset + limit);
}

/** Rounds a millisecond value to two decimals. */
const ms = (value: number | undefined) =>
  value === undefined ? undefined : Math.round(value * 100) / 100;

export interface HttpCallSummary {
  method?: string;
  url?: string;
  status?: number;
  durationMs?: number;
}

/**
 * Normalizes an outgoing HTTP call; Clockwork stores method/url/status either
 * at the top level or under `request` / `response` depending on the client.
 * @param call - Outgoing HTTP call as recorded by Clockwork
 * @returns Method, URL, status and duration
 */
export function describeHttpCall(call: OutgoingHttpRequest): HttpCallSummary {
  return {
    method: (call.method ?? call.request?.method)?.toUpperCase(),
    url: call.url ?? call.request?.url,
    status: call.responseStatus ?? call.response?.status,
    durationMs: ms(call.duration),
  };
}

export interface JobSummary {
  name?: string;
  connection?: string;
  queue?: string;
  timeIso?: string;
}

/**
 * Summarizes a job dispatched during a request.
 * @param job - Queue job record from `queueJobs`
 * @returns Name, connection, queue and dispatch time
 */
export function describeJob(job: QueueJobRecord): JobSummary {
  return {
    name: job.name,
    connection: job.connection,
    queue: job.queue,
    timeIso: toIso(job.time),
  };
}

/**
 * Whether a log entry records an exception. Clockwork writes `exception` on
 * every log entry, as null when nothing was thrown.
 */
function isExceptionLog(entry: LogEntry): boolean {
  return entry.exception !== null && typeof entry.exception === 'object';
}

/**
 * Human-readable one-line description of what the entry is.
 */
function describeEntry(request: ClockworkRequest): string {
  if (request.type === 'command') return `artisan ${request.commandName ?? ''}`.trim();
  if (request.type === 'queue-job')
    return `job ${request.jobName ?? request.controller ?? request.commandName ?? ''}`.trim();
  if (request.type === 'test')
    return `test ${request.testName ?? request.controller ?? request.uri ?? ''}`.trim();
  return [request.method, request.uri].filter(Boolean).join(' ');
}

export interface RequestSummary {
  id: string;
  type: string;
  timeIso?: string;
  request: string;
  controller?: string;
  status?: number;
  /** Exit code, for artisan commands. */
  exitCode?: number;
  durationMs?: number;
  memoryMB?: number;
  errors: Array<{ level: string; message: string; context?: unknown }>;
  warningsCount: number;
  db: {
    queries: number;
    selects: number;
    inserts: number;
    updates: number;
    deletes: number;
    others: number;
    slow: number;
    durationMs?: number;
  };
  httpOut: HttpCallSummary[];
  jobs: JobSummary[];
  exceptions: Array<{ type?: string; message: string; file?: string; line?: number }>;
}

/**
 * Builds a compact, fixed-shape digest of a request: small enough for any
 * request, and enough to decide which section to read next.
 * @param request - Full Clockwork request
 * @returns Summary
 */
export function buildSummary(request: ClockworkRequest): RequestSummary {
  const logs = request.log ?? [];
  const queries = request.databaseQueries ?? [];

  const counted = { select: 0, insert: 0, update: 0, delete: 0, other: 0 };
  for (const q of queries) counted[classifySql(q.query ?? '')]++;

  const errors = logs
    .filter((l) => ERROR_LEVELS.has((l.level ?? '').toLowerCase()))
    .map((l) => ({
      level: l.level,
      message: String(l.message ?? '').slice(0, 1000),
      ...(l.context !== undefined
        ? { context: truncateValues(decodeJsonStrings(l.context), 500) }
        : {}),
    }));

  return {
    id: request.id,
    type: request.type ?? 'request',
    timeIso: toIso(request.time),
    request: describeEntry(request),
    controller: request.controller,
    status: request.responseStatus,
    exitCode: request.commandExitCode ?? undefined,
    durationMs: ms(request.responseDuration),
    memoryMB:
      request.memoryUsage !== undefined
        ? Math.round((request.memoryUsage / 1024 / 1024) * 10) / 10
        : undefined,
    errors,
    warningsCount: logs.filter((l) => (l.level ?? '').toLowerCase() === 'warning').length,
    db: {
      queries: request.databaseQueriesCount ?? queries.length,
      selects: request.databaseSelects ?? counted.select,
      inserts: request.databaseInserts ?? counted.insert,
      updates: request.databaseUpdates ?? counted.update,
      deletes: request.databaseDeletes ?? counted.delete,
      others: request.databaseOthers ?? counted.other,
      slow: request.databaseSlowQueries ?? 0,
      durationMs: ms(request.databaseDuration),
    },
    httpOut: (request.httpRequests ?? []).map(describeHttpCall),
    jobs: (request.queueJobs ?? []).map(describeJob),
    exceptions: logs.filter(isExceptionLog).map((l) => ({
      type: l.exception?.type,
      message: String(l.exception?.message ?? l.message ?? '').slice(0, 1000),
      file: l.exception?.file,
      line: l.exception?.line,
    })),
  };
}

/**
 * Picks the requested parts of a request. `id` is always included.
 * @param request - Full Clockwork request
 * @param sections - Sections to keep
 * @returns Object holding only the selected fields
 */
export function pickSections(
  request: ClockworkRequest,
  sections: RequestSection[]
): Record<string, unknown> {
  const out: Record<string, unknown> = { id: request.id };
  const copy = (...keys: Array<keyof ClockworkRequest>) => {
    for (const key of keys) {
      if (request[key] !== undefined) out[key] = request[key];
    }
  };

  for (const section of new Set(sections)) {
    switch (section) {
      case 'meta':
        copy(
          'type',
          'time',
          'method',
          'uri',
          'url',
          'controller',
          'route',
          'routeName',
          'responseStatus',
          'responseDuration',
          'memoryUsage',
          'commandName',
          'commandExitCode'
        );
        out.timeIso = toIso(request.time);
        break;
      case 'headers':
        copy('headers');
        break;
      case 'input':
        copy('getData', 'postData', 'requestData', 'commandArguments', 'commandOptions');
        break;
      case 'log':
        copy('log');
        break;
      case 'databaseQueries':
        copy(
          'databaseQueries',
          'databaseQueriesCount',
          'databaseSlowQueries',
          'databaseSelects',
          'databaseInserts',
          'databaseUpdates',
          'databaseDeletes',
          'databaseOthers',
          'databaseDuration'
        );
        break;
      case 'httpRequests':
        copy('httpRequests');
        break;
      case 'queueJobs':
        copy('queueJobs');
        break;
      case 'events':
        copy('events');
        break;
      case 'cache':
        copy(
          'cacheQueries',
          'cacheReads',
          'cacheHits',
          'cacheWrites',
          'cacheDeletes',
          'cacheDuration'
        );
        break;
      case 'redis':
        copy('redisCommands');
        break;
      case 'views':
        copy('viewsData', 'views');
        break;
      case 'timeline':
        copy('timelineData');
        break;
      case 'exceptions':
        out.exceptions = (request.log ?? []).filter(isExceptionLog);
        break;
    }
  }

  return out;
}
