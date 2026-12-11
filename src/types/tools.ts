import { z } from 'zod';

// Common schemas
export const requestIdSchema = z.string().describe('Clockwork request ID');

// Connection schema - allows each tool call to target any Clockwork application
export const connectionSchema = z.object({
  baseUrl: z
    .string()
    .optional()
    .describe(
      'Clockwork application base URL (e.g. https://my-app.test). ' +
        'Overrides CLOCKWORK_BASE_URL / local storage for this call'
    ),
  username: z.string().optional().describe('Clockwork authentication username'),
  password: z.string().optional().describe('Clockwork authentication password'),
  token: z
    .string()
    .optional()
    .describe('Pre-authenticated X-Clockwork-Auth token (alternative to password)'),
});

export const timeRangeSchema = z.object({
  from: z.number().optional().describe('Unix timestamp start'),
  to: z.number().optional().describe('Unix timestamp end'),
});

// Request scope schema for multi-request analysis
export const requestScopeSchema = z.object({
  requestId: requestIdSchema.optional().describe('Specific request ID (highest priority)'),
  count: z.number().optional().describe('Number of recent HTTP requests to analyze'),
  since: z
    .string()
    .optional()
    .describe('Time duration to look back (e.g., "30m", "1h", "2d", "1w")'),
  all: z.boolean().optional().describe('Analyze all available requests (max 100)'),
  uri: z.string().optional().describe('Filter by URI pattern (substring match)'),
});

export const paginationSchema = z.object({
  limit: z.number().default(20).describe('Max results to return'),
  offset: z.number().default(0).describe('Number of results to skip'),
});

// Richer request filters shared by list_requests and search_requests
export const requestFilterSchema = z.object({
  uriRegex: z
    .string()
    .optional()
    .describe('Case-insensitive regex over uri (alternative to the uri substring)'),
  controllerRegex: z.string().optional().describe('Case-insensitive regex over controller'),
  methods: z.array(z.string()).optional().describe('Only these HTTP methods'),
  excludeMethods: z
    .array(z.string())
    .optional()
    .describe('Skip these HTTP methods (e.g. ["GET"])'),
  minStatus: z
    .number()
    .optional()
    .describe('Minimum HTTP status, inclusive (entries without a status are excluded)'),
  maxStatus: z.number().optional().describe('Maximum HTTP status, inclusive'),
});

// Request discovery tool schemas
export const listRequestsSchema = z.object({
  type: z
    .enum(['request', 'command', 'queue-job', 'test'])
    .optional()
    .describe('Filter by entry type'),
  status: z.number().optional().describe('Filter by HTTP status code'),
  uri: z.string().optional().describe('Filter by URI (case-insensitive substring match)'),
  method: z.string().optional().describe('Filter by HTTP method'),
  ...requestFilterSchema.shape,
  afterId: z
    .string()
    .optional()
    .describe(
      'Return only entries recorded after this ID, oldest first. The response becomes ' +
        '{ entries, cursor }; pass cursor back as afterId to poll for new entries'
    ),
  ...timeRangeSchema.shape,
  ...paginationSchema.shape,
  ...connectionSchema.shape,
});

export const searchRequestsSchema = z.object({
  controller: z.string().optional().describe('Filter by controller (case-insensitive substring)'),
  uri: z.string().optional().describe('Filter by URI (case-insensitive substring match)'),
  status: z.number().optional().describe('Filter by HTTP status code'),
  minDuration: z.number().optional().describe('Minimum response duration in ms'),
  maxDuration: z.number().optional().describe('Maximum response duration in ms'),
  ...requestFilterSchema.shape,
  ...timeRangeSchema.shape,
  ...paginationSchema.shape,
  ...connectionSchema.shape,
});

export const REQUEST_SECTIONS = [
  'meta',
  'headers',
  'input',
  'log',
  'databaseQueries',
  'httpRequests',
  'queueJobs',
  'events',
  'cache',
  'redis',
  'views',
  'timeline',
  'exceptions',
] as const;

export type RequestSection = (typeof REQUEST_SECTIONS)[number];

export const getRequestSchema = z.object({
  requestId: requestIdSchema,
  summary: z
    .boolean()
    .optional()
    .describe(
      'Return a compact digest (status, duration, errors, DB counts, outgoing HTTP, jobs) ' +
        'instead of the full request. Recommended first call; it stays small on any request'
    ),
  sections: z
    .array(z.enum(REQUEST_SECTIONS))
    .optional()
    .describe('Only return these parts of the request (default: the full request)'),
  maxValueLength: z
    .number()
    .optional()
    .describe(
      'Truncate string values longer than this. Defaults to 2000 when sections is set; ' +
        'no truncation otherwise'
    ),
  ...connectionSchema.shape,
});

// Database tool schemas
export const getQueriesSchema = z.object({
  requestId: requestIdSchema,
  slow: z.boolean().optional().describe('Only return slow queries'),
  threshold: z.number().optional().describe('Slow query threshold in ms'),
  sqlRegex: z.string().optional().describe('Case-insensitive regex over the SQL'),
  table: z
    .string()
    .optional()
    .describe('Only queries touching this table (FROM, JOIN, UPDATE, INTO clauses)'),
  kind: z
    .enum(['select', 'insert', 'update', 'delete', 'other'])
    .optional()
    .describe('Only queries of this statement kind'),
  countOnly: z.boolean().optional().describe('Return { count } instead of the queries'),
  ...connectionSchema.shape,
});

export const analyzeSlowQueriesSchema = z.object({
  ...requestScopeSchema.shape,
  threshold: z.number().default(100).describe('Slow query threshold in ms'),
  limit: z.number().default(20).describe('Max queries to return'),
  ...connectionSchema.shape,
});

export const detectNPlusOneSchema = z.object({
  ...requestScopeSchema.shape,
  threshold: z.number().default(2).describe('Min repetitions to flag as N+1'),
  ...connectionSchema.shape,
});

export const getQueryStatsSchema = z.object({
  requestId: requestIdSchema
    .optional()
    .describe('Stats for specific request, or aggregate if omitted'),
  ...timeRangeSchema.shape,
  ...connectionSchema.shape,
});

// Performance tool schemas
export const getPerformanceSummarySchema = z.object({
  requestId: requestIdSchema.optional(),
  ...timeRangeSchema.shape,
  ...connectionSchema.shape,
});

export const getTimelineSchema = z.object({
  requestId: requestIdSchema,
  ...connectionSchema.shape,
});

export const compareRequestsSchema = z.object({
  requestId1: requestIdSchema.describe('First request ID'),
  requestId2: requestIdSchema.describe('Second request ID'),
  ...connectionSchema.shape,
});

// Cache tool schemas
export const getCacheOperationsSchema = z.object({
  requestId: requestIdSchema,
  ...connectionSchema.shape,
});

export const getCacheStatsSchema = z.object({
  requestId: requestIdSchema.optional(),
  ...timeRangeSchema.shape,
  ...connectionSchema.shape,
});

export const getRedisCommandsSchema = z.object({
  requestId: requestIdSchema,
  ...connectionSchema.shape,
});

// Context tool schemas
export const LOG_LEVELS = [
  'debug',
  'info',
  'notice',
  'warning',
  'error',
  'critical',
  'alert',
  'emergency',
] as const;

export const getLogsSchema = z.object({
  requestId: requestIdSchema,
  level: z.enum(LOG_LEVELS).optional().describe('Minimum log level'),
  messageRegex: z.string().optional().describe('Case-insensitive regex over the log message'),
  excludeDeprecations: z
    .boolean()
    .optional()
    .describe('Drop PHP deprecation warnings ("Deprecated", "is deprecated")'),
  decodeJson: z
    .boolean()
    .optional()
    .describe('Parse JSON strings inside context into structured data'),
  ...connectionSchema.shape,
});

export const getEventsSchema = z.object({
  requestId: requestIdSchema,
  ...connectionSchema.shape,
});

export const getViewsSchema = z.object({
  requestId: requestIdSchema,
  ...connectionSchema.shape,
});

export const getHttpRequestsSchema = z.object({
  requestId: requestIdSchema,
  ...connectionSchema.shape,
});

// Command tool schemas
export const listCommandsSchema = z.object({
  name: z.string().optional().describe('Filter by command name'),
  ...timeRangeSchema.shape,
  ...paginationSchema.shape,
  ...connectionSchema.shape,
});

export const getCommandSchema = z.object({
  requestId: requestIdSchema,
  ...connectionSchema.shape,
});

// Call graph & stack trace schemas
export const getCallGraphSchema = z.object({
  requestId: requestIdSchema,
  minDuration: z.number().optional().describe('Minimum duration in ms to include in graph'),
  ...connectionSchema.shape,
});

export const getQueryStackTraceSchema = z.object({
  requestId: requestIdSchema,
  queryIndex: z.number().describe('0-based index of the query'),
  ...connectionSchema.shape,
});

export const getLogStackTraceSchema = z.object({
  requestId: requestIdSchema,
  logIndex: z.number().describe('0-based index of the log entry'),
  ...connectionSchema.shape,
});

// Xdebug profiling schemas (stubs)
export const getXdebugProfileSchema = z.object({
  requestId: requestIdSchema,
});

export const getXdebugHotspotsSchema = z.object({
  requestId: requestIdSchema,
  limit: z.number().default(10).describe('Max hotspots to return'),
});

// Queue job schemas
export const listQueueJobsSchema = z.object({
  queue: z.string().optional().describe('Filter by queue name'),
  job: z.string().optional().describe('Filter by job class name'),
  status: z
    .enum(['pending', 'processing', 'completed', 'failed'])
    .optional()
    .describe('Filter by job status'),
  includeInRequest: z
    .boolean()
    .optional()
    .describe(
      'Also return jobs dispatched inside recent requests (sync connection jobs never ' +
        'appear as separate queue-job entries). Scans up to 100 recent requests'
    ),
  ...timeRangeSchema.shape,
  ...paginationSchema.shape,
  ...connectionSchema.shape,
});

export const getQueueJobSchema = z.object({
  requestId: requestIdSchema,
  ...connectionSchema.shape,
});

// Test schemas
export const listTestsSchema = z.object({
  name: z.string().optional().describe('Filter by test name'),
  status: z.enum(['passed', 'failed', 'skipped']).optional().describe('Filter by test status'),
  ...timeRangeSchema.shape,
  ...paginationSchema.shape,
  ...connectionSchema.shape,
});

export const getTestSchema = z.object({
  requestId: requestIdSchema,
  ...connectionSchema.shape,
});

// Context schemas
export const getAuthUserSchema = z.object({
  requestId: requestIdSchema,
  ...connectionSchema.shape,
});

export const getSessionDataSchema = z.object({
  requestId: requestIdSchema,
  keys: z.array(z.string()).optional().describe('Specific session keys to retrieve'),
  ...connectionSchema.shape,
});

export const getMiddlewareChainSchema = z.object({
  requestId: requestIdSchema,
  ...connectionSchema.shape,
});

export const getRouteDetailsSchema = z.object({
  requestId: requestIdSchema,
  ...connectionSchema.shape,
});

// Analysis schemas
export const analyzeExceptionsSchema = z.object({
  ...requestScopeSchema.shape,
  groupByMessage: z.boolean().default(true).describe('Group exceptions by normalized message'),
  limit: z.number().default(20).describe('Max exception groups to return'),
  ...connectionSchema.shape,
});

export const analyzeRoutePerformanceSchema = z.object({
  ...requestScopeSchema.shape,
  groupBy: z.enum(['uri', 'route', 'controller']).default('uri').describe('How to group routes'),
  minSamples: z.number().default(1).describe('Minimum samples required for a route'),
  ...connectionSchema.shape,
});

export const detectMemoryIssuesSchema = z.object({
  ...requestScopeSchema.shape,
  thresholdMB: z.number().default(128).describe('Memory threshold in MB to flag as high'),
  detectGrowth: z.boolean().default(true).describe('Detect memory growth patterns'),
  ...connectionSchema.shape,
});

// Cross-app correlation
export const traceDownstreamSchema = z.object({
  requestId: requestIdSchema.describe('Request ID on the upstream app'),
  ...connectionSchema.shape,
  downstreamBaseUrl: z.string().describe('Base URL of the downstream Clockwork app'),
  downstreamUsername: z.string().optional().describe('Downstream Clockwork username'),
  downstreamPassword: z.string().optional().describe('Downstream Clockwork password'),
  downstreamToken: z.string().optional().describe('Downstream X-Clockwork-Auth token'),
  windowSeconds: z
    .number()
    .optional()
    .describe('Seconds after the upstream request ends to search downstream (default 30)'),
  skewSeconds: z
    .number()
    .optional()
    .describe('Allowed clock skew between the two hosts, in seconds (default 5)'),
  correlationHeader: z
    .string()
    .optional()
    .describe('Request-id header both apps log, preferred for matching (default X-Request-Id)'),
});

// Export all schema types - use z.input to get the input type (with optional defaults)
export type ConnectionInput = z.input<typeof connectionSchema>;
export type RequestScopeInput = z.input<typeof requestScopeSchema>;
export type ListRequestsInput = z.input<typeof listRequestsSchema>;
export type SearchRequestsInput = z.input<typeof searchRequestsSchema>;
export type GetRequestInput = z.input<typeof getRequestSchema>;
export type TraceDownstreamInput = z.input<typeof traceDownstreamSchema>;
export type GetQueriesInput = z.input<typeof getQueriesSchema>;
export type AnalyzeSlowQueriesInput = z.input<typeof analyzeSlowQueriesSchema>;
export type DetectNPlusOneInput = z.input<typeof detectNPlusOneSchema>;
export type GetQueryStatsInput = z.input<typeof getQueryStatsSchema>;
export type GetPerformanceSummaryInput = z.input<typeof getPerformanceSummarySchema>;
export type GetTimelineInput = z.input<typeof getTimelineSchema>;
export type CompareRequestsInput = z.input<typeof compareRequestsSchema>;
export type GetCacheOperationsInput = z.input<typeof getCacheOperationsSchema>;
export type GetCacheStatsInput = z.input<typeof getCacheStatsSchema>;
export type GetRedisCommandsInput = z.input<typeof getRedisCommandsSchema>;
export type GetLogsInput = z.input<typeof getLogsSchema>;
export type GetEventsInput = z.input<typeof getEventsSchema>;
export type GetViewsInput = z.input<typeof getViewsSchema>;
export type GetHttpRequestsInput = z.input<typeof getHttpRequestsSchema>;
export type ListCommandsInput = z.input<typeof listCommandsSchema>;
export type GetCommandInput = z.input<typeof getCommandSchema>;
export type GetCallGraphInput = z.input<typeof getCallGraphSchema>;
export type GetQueryStackTraceInput = z.input<typeof getQueryStackTraceSchema>;
export type GetLogStackTraceInput = z.input<typeof getLogStackTraceSchema>;
export type GetXdebugProfileInput = z.input<typeof getXdebugProfileSchema>;
export type GetXdebugHotspotsInput = z.input<typeof getXdebugHotspotsSchema>;
export type ListQueueJobsInput = z.input<typeof listQueueJobsSchema>;
export type GetQueueJobInput = z.input<typeof getQueueJobSchema>;
export type ListTestsInput = z.input<typeof listTestsSchema>;
export type GetTestInput = z.input<typeof getTestSchema>;
export type GetAuthUserInput = z.input<typeof getAuthUserSchema>;
export type GetSessionDataInput = z.input<typeof getSessionDataSchema>;
export type GetMiddlewareChainInput = z.input<typeof getMiddlewareChainSchema>;
export type GetRouteDetailsInput = z.input<typeof getRouteDetailsSchema>;
export type AnalyzeExceptionsInput = z.input<typeof analyzeExceptionsSchema>;
export type AnalyzeRoutePerformanceInput = z.input<typeof analyzeRoutePerformanceSchema>;
export type DetectMemoryIssuesInput = z.input<typeof detectMemoryIssuesSchema>;
