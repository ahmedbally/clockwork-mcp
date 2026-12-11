export type RequestType = 'request' | 'command' | 'queue-job' | 'test';

export interface DatabaseQuery {
  query: string;
  bindings?: unknown[];
  duration: number;
  connection?: string;
  file?: string;
  line?: number;
  model?: string;
  tags?: string[];
}

export interface CacheQuery {
  type: 'hit' | 'miss' | 'write' | 'delete' | 'read';
  key: string;
  value?: unknown;
  duration?: number;
  connection?: string;
}

export interface RedisCommand {
  command: string;
  parameters?: unknown[];
  duration?: number;
  connection?: string;
}

/** An exception attached to a log entry, as Clockwork's Log::formatException writes it. */
export interface LoggedException {
  type?: string;
  message?: string;
  code?: number | string;
  file?: string;
  line?: number;
  trace?: unknown;
  previous?: LoggedException | null;
}

export interface LogEntry {
  level: string;
  message: string;
  context?: Record<string, unknown>;
  /** Present on every entry; null unless the entry logged an exception. */
  exception?: LoggedException | null;
  time?: number;
  file?: string;
  line?: number;
}

export interface TimelineEvent {
  description: string;
  start: number;
  end: number;
  duration: number;
  color?: string;
  data?: Record<string, unknown>;
}

export interface DispatchedEvent {
  event: string;
  listeners?: string[];
  data?: unknown;
  time?: number;
  duration?: number;
}

export interface RenderedView {
  name: string;
  path?: string;
  data?: Record<string, unknown>;
  duration?: number;
}

/**
 * An outgoing HTTP call. Depending on the Clockwork version and client,
 * method/url/status sit at the top level or under `request` / `response`.
 */
export interface OutgoingHttpRequest {
  method?: string;
  url?: string;
  duration?: number;
  responseStatus?: number;
  request?: {
    method?: string;
    url?: string;
    headers?: Record<string, string | string[]>;
    body?: unknown;
    content?: unknown;
  };
  response?: {
    status?: number;
    headers?: Record<string, string | string[]>;
    body?: unknown;
    content?: unknown;
  };
  [key: string]: unknown;
}

/**
 * A job dispatched during a request, as Clockwork records it in `queueJobs`.
 * Clockwork records the dispatch, not the outcome, so there is no status field.
 */
export interface QueueJobRecord {
  id?: string;
  name?: string;
  connection?: string;
  queue?: string;
  data?: unknown;
  maxTries?: number;
  timeout?: number;
  time?: number;
  [key: string]: unknown;
}

export interface ClockworkRequest {
  id: string;
  version: number;
  type: RequestType;
  time: number;

  // HTTP request fields
  method?: string;
  uri?: string;
  url?: string;
  controller?: string;
  headers?: Record<string, string>;
  getData?: Record<string, unknown>;
  postData?: Record<string, unknown>;
  requestData?: Record<string, unknown>;
  responseStatus?: number;
  responseDuration?: number;
  memoryUsage?: number;
  middleware?: string[];

  // Route info
  route?: string;
  routeName?: string;

  // Command fields
  commandName?: string;
  jobName?: string;
  testName?: string;
  commandArguments?: Record<string, unknown>;
  commandArgumentsDefaults?: Record<string, unknown>;
  commandOptions?: Record<string, unknown>;
  commandOptionsDefaults?: Record<string, unknown>;
  commandExitCode?: number;
  commandOutput?: string;

  // Collected data
  databaseQueries?: DatabaseQuery[];
  databaseQueriesCount?: number;
  databaseSlowQueries?: number;
  databaseSelects?: number;
  databaseInserts?: number;
  databaseUpdates?: number;
  databaseDeletes?: number;
  databaseOthers?: number;
  databaseDuration?: number;

  cacheQueries?: CacheQuery[];
  cacheReads?: number;
  cacheHits?: number;
  cacheWrites?: number;
  cacheDeletes?: number;
  cacheDuration?: number;

  redisCommands?: RedisCommand[];

  log?: LogEntry[];

  events?: DispatchedEvent[];

  views?: RenderedView[];
  viewsData?: RenderedView[];

  timelineData?: TimelineEvent[];

  httpRequests?: OutgoingHttpRequest[];

  // Jobs dispatched during the request. Jobs on the `sync` connection run
  // inside the request, so they never appear as separate queue-job entries.
  queueJobs?: QueueJobRecord[];

  // User info
  authenticatedUser?: {
    id?: string | number;
    email?: string;
    name?: string;
    [key: string]: unknown;
  };

  // Session
  sessionData?: Record<string, unknown>;
}

export interface IndexEntry {
  id: string;
  time: number;
  /** `time` as ISO-8601 UTC (second precision). */
  timeIso?: string;
  method?: string;
  uri?: string;
  controller?: string;
  responseStatus?: number;
  responseDuration?: number;
  type: RequestType;
  commandName?: string;
  /** Job class, for queue-job entries. */
  jobName?: string;
  /** Test name, for test entries. */
  testName?: string;
}
