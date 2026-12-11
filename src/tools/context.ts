import type { Storage } from '../storage/storage.js';
import type {
  LogEntry,
  DispatchedEvent,
  RenderedView,
  OutgoingHttpRequest,
} from '../types/clockwork.js';
import type {
  GetLogsInput,
  GetEventsInput,
  GetViewsInput,
  GetHttpRequestsInput,
  GetAuthUserInput,
  GetSessionDataInput,
  GetMiddlewareChainInput,
  GetRouteDetailsInput,
} from '../types/tools.js';
import { LOG_LEVELS } from '../types/tools.js';
import { compileRegex, decodeJsonStrings, withIso } from './shared.js';

/** PHP deprecation notices, which drown out real warnings on older codebases. */
const DEPRECATION_PATTERN = /\bdeprecated\b/i;

/**
 * Severity rank of a PSR-3 log level; unknown levels rank as 'info'
 * so they are neither lost by a low threshold nor promoted by a high one.
 */
function levelRank(level: string | undefined): number {
  const index = LOG_LEVELS.indexOf((level ?? '').toLowerCase() as (typeof LOG_LEVELS)[number]);
  return index === -1 ? LOG_LEVELS.indexOf('info') : index;
}

/**
 * Gets log entries for a request with optional level, message and
 * deprecation filtering, and optional decoding of JSON nested in context.
 * @param storage - Storage interface
 * @param input - Request ID and filter options
 * @returns Array of log entries
 */
export async function getLogs(storage: Storage, input: GetLogsInput): Promise<LogEntry[]> {
  const messageRegex = input.messageRegex
    ? compileRegex(input.messageRegex, 'messageRegex')
    : undefined;
  const request = await storage.find(input.requestId);

  if (!request?.log) {
    return [];
  }

  let logs = request.log;

  if (input.level) {
    const minRank = levelRank(input.level);
    logs = logs.filter((l) => levelRank(l.level) >= minRank);
  }
  if (messageRegex) {
    logs = logs.filter((l) => messageRegex.test(String(l.message ?? '')));
  }
  if (input.excludeDeprecations) {
    logs = logs.filter((l) => !DEPRECATION_PATTERN.test(String(l.message ?? '')));
  }
  if (input.decodeJson) {
    logs = logs.map((l) =>
      l.context === undefined
        ? l
        : { ...l, context: decodeJsonStrings(l.context) as Record<string, unknown> }
    );
  }

  return logs.map(withIso);
}

/**
 * Gets events dispatched during a request.
 * @param storage - Storage interface
 * @param input - Request ID
 * @returns Array of dispatched events with their listeners
 */
export async function getEvents(
  storage: Storage,
  input: GetEventsInput
): Promise<DispatchedEvent[]> {
  const request = await storage.find(input.requestId);

  if (!request?.events) {
    return [];
  }

  return request.events;
}

/**
 * Gets views rendered during a request.
 * @param storage - Storage interface
 * @param input - Request ID
 * @returns Array of rendered views with their data
 */
export async function getViews(
  storage: Storage,
  input: GetViewsInput
): Promise<RenderedView[]> {
  const request = await storage.find(input.requestId);

  // Clockwork stores views in either 'views' or 'viewsData'
  const views = request?.views ?? request?.viewsData;

  if (!views) {
    return [];
  }

  return views;
}

/**
 * Gets outgoing HTTP requests made during a request.
 * @param storage - Storage interface
 * @param input - Request ID
 * @returns Array of outgoing HTTP requests
 */
export async function getHttpRequests(
  storage: Storage,
  input: GetHttpRequestsInput
): Promise<OutgoingHttpRequest[]> {
  const request = await storage.find(input.requestId);

  if (!request?.httpRequests) {
    return [];
  }

  return request.httpRequests;
}

export interface AuthUser {
  id?: string | number;
  email?: string;
  name?: string;
  [key: string]: unknown;
}

/**
 * Gets the authenticated user for a request.
 * @param storage - Storage interface
 * @param input - Request ID
 * @returns Authenticated user object or null
 */
export async function getAuthUser(
  storage: Storage,
  input: GetAuthUserInput
): Promise<AuthUser | null> {
  const request = await storage.find(input.requestId);

  if (!request?.authenticatedUser) {
    return null;
  }

  return request.authenticatedUser;
}

/**
 * Gets session data for a request.
 * @param storage - Storage interface
 * @param input - Request ID and optional keys filter
 * @returns Session data object
 */
export async function getSessionData(
  storage: Storage,
  input: GetSessionDataInput
): Promise<Record<string, unknown>> {
  const request = await storage.find(input.requestId);

  if (!request?.sessionData) {
    return {};
  }

  // Filter by specific keys if provided
  if (input.keys && input.keys.length > 0) {
    const filtered: Record<string, unknown> = {};
    for (const key of input.keys) {
      if (key in request.sessionData) {
        filtered[key] = request.sessionData[key];
      }
    }
    return filtered;
  }

  return request.sessionData;
}

/**
 * Gets the middleware chain for a request.
 * @param storage - Storage interface
 * @param input - Request ID
 * @returns Array of middleware names
 */
export async function getMiddlewareChain(
  storage: Storage,
  input: GetMiddlewareChainInput
): Promise<string[]> {
  const request = await storage.find(input.requestId);

  if (!request?.middleware) {
    return [];
  }

  return request.middleware;
}

export interface RouteDetails {
  route: string | null;
  routeName: string | null;
  uri: string | null;
  method: string | null;
  controller: string | null;
}

/**
 * Gets route details for a request.
 * @param storage - Storage interface
 * @param input - Request ID
 * @returns Route information
 */
export async function getRouteDetails(
  storage: Storage,
  input: GetRouteDetailsInput
): Promise<RouteDetails> {
  const request = await storage.find(input.requestId);

  if (!request) {
    return {
      route: null,
      routeName: null,
      uri: null,
      method: null,
      controller: null,
    };
  }

  return {
    route: request.route ?? null,
    routeName: request.routeName ?? null,
    uri: request.uri ?? null,
    method: request.method ?? null,
    controller: request.controller ?? null,
  };
}
