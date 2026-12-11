import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { createStorage, resolveStorage, type Storage } from './storage/storage.js';
import { normalizeBaseUrl } from './storage/http.js';
import { findStoragePath } from './storage/locator.js';
import * as requestTools from './tools/requests.js';
import * as dbTools from './tools/database.js';
import * as perfTools from './tools/performance.js';
import * as cacheTools from './tools/cache.js';
import * as contextTools from './tools/context.js';
import * as cmdTools from './tools/commands.js';
import * as utilTools from './tools/utility.js';
import * as traceTools from './tools/traces.js';
import * as profilingTools from './tools/profiling.js';
import * as queueTools from './tools/queue.js';
import * as testTools from './tools/tests.js';
import * as analysisTools from './tools/analysis.js';
import * as correlationTools from './tools/correlation.js';
import * as schemas from './types/tools.js';

/**
 * Creates and configures the MCP server with all Clockwork debugging tools.
 * @returns Configured McpServer instance ready to connect
 * @example
 * ```ts
 * const server = createServer();
 * await server.connect(transport);
 * ```
 */
// package.json sits one level above both src/server.ts and dist/index.js.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

export function createServer() {
  const server = new McpServer({
    name: 'clockwork-mcp-remote',
    version,
  });

  // Storage cache keyed by connection target. The 'default' entry uses env
  // config (local artisan/file storage or CLOCKWORK_BASE_URL). Other entries
  // are dynamic connections created via per-call connection params.
  const storageCache = new Map<string, Storage>();

  const getEnvStorage = (): Storage => {
    const cached = storageCache.get('default');
    if (cached) return cached;

    const storage = resolveStorage({
      CLOCKWORK_STORAGE_PATH: process.env.CLOCKWORK_STORAGE_PATH,
      CLOCKWORK_PROJECT_PATH: process.env.CLOCKWORK_PROJECT_PATH,
      CLOCKWORK_STORAGE_DRIVER: process.env.CLOCKWORK_STORAGE_DRIVER,
      CLOCKWORK_PHP_PATH: process.env.CLOCKWORK_PHP_PATH,
      CLOCKWORK_BASE_URL: process.env.CLOCKWORK_BASE_URL,
      CLOCKWORK_AUTH_USERNAME: process.env.CLOCKWORK_AUTH_USERNAME,
      CLOCKWORK_AUTH_PASSWORD: process.env.CLOCKWORK_AUTH_PASSWORD,
      CLOCKWORK_AUTH_TOKEN: process.env.CLOCKWORK_AUTH_TOKEN,
      CLOCKWORK_HTTP_TIMEOUT: process.env.CLOCKWORK_HTTP_TIMEOUT,
    });
    storageCache.set('default', storage);
    return storage;
  };

  /**
   * Resolves storage for a tool call. If the call provides a baseUrl,
   * a dynamic HTTP-backed storage is created (and cached per target+credentials).
   * Otherwise falls back to env-configured storage.
   */
  const getStorageForCall = (input: schemas.ConnectionInput = {}): Storage => {
    if (!input.baseUrl) {
      return getEnvStorage();
    }

    const key = [
      normalizeBaseUrl(input.baseUrl),
      input.username ?? '',
      input.password ?? '',
      input.token ?? '',
    ].join('|');

    let storage = storageCache.get(key);
    if (!storage) {
      storage = createStorage({
        driver: 'http',
        timeout: process.env.CLOCKWORK_HTTP_TIMEOUT
          ? Number(process.env.CLOCKWORK_HTTP_TIMEOUT)
          : undefined,
        http: {
          baseUrl: input.baseUrl,
          auth: {
            username: input.username,
            password: input.password,
            token: input.token,
          },
        },
      });
      storageCache.set(key, storage);
    }
    return storage;
  };

  // Helper to get storage path for status tool (file size calculation)
  const getStoragePath = (): string => {
    const path = findStoragePath({
      CLOCKWORK_STORAGE_PATH: process.env.CLOCKWORK_STORAGE_PATH,
      CLOCKWORK_PROJECT_PATH: process.env.CLOCKWORK_PROJECT_PATH,
    });
    return path ?? '';
  };

  // Connection management
  server.tool(
    'connect_clockwork',
    'Connect to a Clockwork application (any URL with optional password). Verifies the API is reachable and authentication works, then caches the connection for subsequent calls. All other tools also accept the same baseUrl/username/password/token parameters directly.',
    schemas.connectionSchema.shape,
    async (input) => {
      if (!input.baseUrl) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  connected: false,
                  error:
                    'baseUrl is required. Provide the application URL, e.g. https://my-app.test',
                },
                null,
                2
              ),
            },
          ],
        };
      }

      try {
        const storage = getStorageForCall(input);
        const latest = await storage.latest();

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  connected: true,
                  baseUrl: normalizeBaseUrl(input.baseUrl),
                  authenticated: true,
                  latestRequestId: latest?.id ?? null,
                  hint: latest
                    ? 'Connection ready. Other tools work with the same baseUrl parameter.'
                    : 'Connection ready, but no requests recorded yet. Generate traffic in the app first.',
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  connected: false,
                  baseUrl: normalizeBaseUrl(input.baseUrl),
                  error: error instanceof Error ? error.message : String(error),
                },
                null,
                2
              ),
            },
          ],
        };
      }
    }
  );

  // Request discovery tools
  server.tool(
    'list_requests',
    'List recent Clockwork requests (newest first) with filters: uri / uriRegex, method / methods / excludeMethods, status / minStatus / maxStatus, controllerRegex, type, from / to. ' +
      'Pass afterId to read forward from an entry instead: the response becomes { entries (oldest first), cursor, hasMore }, and passing cursor back as afterId returns only newer entries. Every entry carries timeIso.',
    schemas.listRequestsSchema.shape,
    async (input) => {
      const result = await requestTools.listRequests(getStorageForCall(input), input as schemas.ListRequestsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_request',
    'Get a request by ID. Full requests can be very large: start with summary: true (status, duration, errors, DB counts, outgoing HTTP, jobs), then read only the sections you need (sections: ["log", "databaseQueries", ...]). maxValueLength truncates long strings.',
    schemas.getRequestSchema.shape,
    async (input) => {
      const result = await requestTools.getRequest(
        getStorageForCall(input),
        input as schemas.GetRequestInput
      );
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_latest_request',
    'Get the most recent Clockwork request',
    { ...schemas.connectionSchema.shape },
    async (input) => {
      const result = await requestTools.getLatestRequest(getStorageForCall(input));
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'search_requests',
    'Search requests by controller, URI, status (exact or range), duration, method, regex or time range',
    schemas.searchRequestsSchema.shape,
    async (input) => {
      const result = await requestTools.searchRequests(getStorageForCall(input), input as schemas.SearchRequestsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Database tools
  server.tool(
    'get_queries',
    'Get database queries for a request. Filters: sqlRegex, table, kind (select/insert/update/delete/other), slow + threshold. countOnly returns { count }, e.g. to prove a request ran no UPDATE on a table.',
    schemas.getQueriesSchema.shape,
    async (input) => {
      const result = await dbTools.getQueries(getStorageForCall(input), input as schemas.GetQueriesInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'analyze_slow_queries',
    'Find slow database queries above threshold',
    schemas.analyzeSlowQueriesSchema.shape,
    async (input) => {
      const result = await dbTools.analyzeSlowQueriesForRequest(getStorageForCall(input), input as schemas.AnalyzeSlowQueriesInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'detect_n_plus_one',
    'Detect N+1 query patterns in a request',
    schemas.detectNPlusOneSchema.shape,
    async (input) => {
      const result = await dbTools.detectNPlusOneForRequest(getStorageForCall(input), input as schemas.DetectNPlusOneInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_query_stats',
    'Get aggregate query statistics for a request',
    schemas.getQueryStatsSchema.shape,
    async (input) => {
      const result = await dbTools.getQueryStats(getStorageForCall(input), input as schemas.GetQueryStatsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Performance tools
  server.tool(
    'get_performance_summary',
    'Get performance overview for a request',
    schemas.getPerformanceSummarySchema.shape,
    async (input) => {
      const result = await perfTools.getPerformanceSummary(getStorageForCall(input), input as schemas.GetPerformanceSummaryInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_timeline',
    'Get timeline events for a request',
    schemas.getTimelineSchema.shape,
    async (input) => {
      const result = await perfTools.getTimeline(getStorageForCall(input), input as schemas.GetTimelineInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'compare_requests',
    'Compare two requests side by side',
    schemas.compareRequestsSchema.shape,
    async (input) => {
      const result = await perfTools.compareRequests(getStorageForCall(input), input as schemas.CompareRequestsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Cache tools
  server.tool(
    'get_cache_operations',
    'Get cache operations for a request',
    schemas.getCacheOperationsSchema.shape,
    async (input) => {
      const result = await cacheTools.getCacheOperations(getStorageForCall(input), input as schemas.GetCacheOperationsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_cache_stats',
    'Get cache statistics (hit ratio, totals)',
    schemas.getCacheStatsSchema.shape,
    async (input) => {
      const result = await cacheTools.getCacheStats(getStorageForCall(input), input as schemas.GetCacheStatsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_redis_commands',
    'Get Redis commands for a request',
    schemas.getRedisCommandsSchema.shape,
    async (input) => {
      const result = await cacheTools.getRedisCommands(getStorageForCall(input), input as schemas.GetRedisCommandsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Context tools
  server.tool(
    'get_logs',
    'Get log entries for a request. Filters: level (minimum), messageRegex, excludeDeprecations. decodeJson parses JSON strings inside context (e.g. a downstream API error body) into structured data.',
    schemas.getLogsSchema.shape,
    async (input) => {
      const result = await contextTools.getLogs(getStorageForCall(input), input as schemas.GetLogsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_events',
    'Get dispatched events for a request',
    schemas.getEventsSchema.shape,
    async (input) => {
      const result = await contextTools.getEvents(getStorageForCall(input), input as schemas.GetEventsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_views',
    'Get rendered views for a request',
    schemas.getViewsSchema.shape,
    async (input) => {
      const result = await contextTools.getViews(getStorageForCall(input), input as schemas.GetViewsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_http_requests',
    'Get outgoing HTTP requests made during a request',
    schemas.getHttpRequestsSchema.shape,
    async (input) => {
      const result = await contextTools.getHttpRequests(getStorageForCall(input), input as schemas.GetHttpRequestsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Command tools
  server.tool(
    'list_commands',
    'List profiled Artisan command executions',
    schemas.listCommandsSchema.shape,
    async (input) => {
      const result = await cmdTools.listCommands(getStorageForCall(input), input as schemas.ListCommandsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_command',
    'Get full details of an Artisan command execution',
    schemas.getCommandSchema.shape,
    async (input) => {
      const result = await cmdTools.getCommand(getStorageForCall(input), input as schemas.GetCommandInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Utility tools
  server.tool(
    'get_clockwork_status',
    'Check Clockwork storage status and statistics',
    { ...schemas.connectionSchema.shape },
    async (input) => {
      const result = await utilTools.getClockworkStatus(
        getStorageForCall(input),
        getStoragePath()
      );
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'explain_request_flow',
    'Get high-level summary of what happened in a request',
    { requestId: z.string().describe('Clockwork request ID'), ...schemas.connectionSchema.shape },
    async (input) => {
      const result = await utilTools.explainRequestFlow(getStorageForCall(input), input.requestId);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Call graph & stack trace tools
  server.tool(
    'get_call_graph',
    'Build hierarchical execution tree from timeline events',
    schemas.getCallGraphSchema.shape,
    async (input) => {
      const result = await traceTools.getCallGraph(getStorageForCall(input), input as schemas.GetCallGraphInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_query_stack_trace',
    'Get source location for a database query',
    schemas.getQueryStackTraceSchema.shape,
    async (input) => {
      const result = await traceTools.getQueryStackTrace(getStorageForCall(input), input as schemas.GetQueryStackTraceInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_log_stack_trace',
    'Get source location for a log entry',
    schemas.getLogStackTraceSchema.shape,
    async (input) => {
      const result = await traceTools.getLogStackTrace(getStorageForCall(input), input as schemas.GetLogStackTraceInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Xdebug profiling tools (stubs)
  server.tool(
    'get_xdebug_profile',
    'Get Xdebug profiling data for a request (stub - not available in Clockwork)',
    schemas.getXdebugProfileSchema.shape,
    async (input) => {
      const result = profilingTools.getXdebugProfile(getEnvStorage(), input as schemas.GetXdebugProfileInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_xdebug_hotspots',
    'Get Xdebug hotspots for a request (stub - not available in Clockwork)',
    schemas.getXdebugHotspotsSchema.shape,
    async (input) => {
      const result = profilingTools.getXdebugHotspots(getEnvStorage(), input as schemas.GetXdebugHotspotsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Queue job tools
  server.tool(
    'list_queue_jobs',
    'List queue jobs with optional filtering. includeInRequest also returns jobs dispatched inside recent requests (sync connection jobs never appear as separate queue-job entries); the response becomes { jobs, inRequestJobs }.',
    schemas.listQueueJobsSchema.shape,
    async (input) => {
      const result = await queueTools.listQueueJobs(getStorageForCall(input), input as schemas.ListQueueJobsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_queue_job',
    'Get full details of a queue job',
    schemas.getQueueJobSchema.shape,
    async (input) => {
      const result = await queueTools.getQueueJob(getStorageForCall(input), input as schemas.GetQueueJobInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Test tools
  server.tool(
    'list_tests',
    'List test executions with optional filtering',
    schemas.listTestsSchema.shape,
    async (input) => {
      const result = await testTools.listTests(getStorageForCall(input), input as schemas.ListTestsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_test',
    'Get full details of a test execution',
    schemas.getTestSchema.shape,
    async (input) => {
      const result = await testTools.getTest(getStorageForCall(input), input as schemas.GetTestInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Context tools
  server.tool(
    'get_auth_user',
    'Get authenticated user for a request',
    schemas.getAuthUserSchema.shape,
    async (input) => {
      const result = await contextTools.getAuthUser(getStorageForCall(input), input as schemas.GetAuthUserInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_session_data',
    'Get session data for a request',
    schemas.getSessionDataSchema.shape,
    async (input) => {
      const result = await contextTools.getSessionData(getStorageForCall(input), input as schemas.GetSessionDataInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_middleware_chain',
    'Get middleware chain for a request',
    schemas.getMiddlewareChainSchema.shape,
    async (input) => {
      const result = await contextTools.getMiddlewareChain(getStorageForCall(input), input as schemas.GetMiddlewareChainInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'get_route_details',
    'Get route details for a request',
    schemas.getRouteDetailsSchema.shape,
    async (input) => {
      const result = await contextTools.getRouteDetails(getStorageForCall(input), input as schemas.GetRouteDetailsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Analysis tools
  server.tool(
    'analyze_exceptions',
    'Analyze exceptions across requests, grouping by message pattern',
    schemas.analyzeExceptionsSchema.shape,
    async (input) => {
      const result = await analysisTools.analyzeExceptions(getStorageForCall(input), input as schemas.AnalyzeExceptionsInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'analyze_route_performance',
    'Analyze route performance with percentile statistics',
    schemas.analyzeRoutePerformanceSchema.shape,
    async (input) => {
      const result = await analysisTools.analyzeRoutePerformance(getStorageForCall(input), input as schemas.AnalyzeRoutePerformanceInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    'detect_memory_issues',
    'Detect high memory usage and growth patterns',
    schemas.detectMemoryIssuesSchema.shape,
    async (input) => {
      const result = await analysisTools.detectMemoryIssues(getStorageForCall(input), input as schemas.DetectMemoryIssuesInput);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Cross-app correlation
  server.tool(
    'trace_downstream',
    'Match the outgoing HTTP calls of a request on one Clockwork app to the requests they caused on another (downstream) app. Prefers a shared request-id header, else method + path within a time window. Returns pairs with a summary of each downstream request, plus unmatched calls on both sides.',
    schemas.traceDownstreamSchema.shape,
    async (input) => {
      const result = await correlationTools.traceDownstream(
        getStorageForCall(input),
        getStorageForCall({
          baseUrl: input.downstreamBaseUrl,
          username: input.downstreamUsername,
          password: input.downstreamPassword,
          token: input.downstreamToken,
        }),
        input as schemas.TraceDownstreamInput
      );
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  return server;
}

/**
 * Creates the server and starts it using stdio transport.
 * This is the main entry point for the CLI.
 */
export async function startServer() {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
