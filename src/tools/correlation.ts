import type { Storage } from '../storage/storage.js';
import type { ClockworkRequest, IndexEntry, OutgoingHttpRequest } from '../types/clockwork.js';
import type { TraceDownstreamInput } from '../types/tools.js';
import { buildSummary, describeHttpCall, type RequestSummary } from './requests.js';
import { toIso } from './shared.js';

const DEFAULT_WINDOW_SECONDS = 30;
const DEFAULT_SKEW_SECONDS = 5;
const DEFAULT_CORRELATION_HEADER = 'x-request-id';
/** Entries the storage listing returns at most. */
const LISTING_CAP = 100;

export interface TracePair {
  call: string;
  matchedBy: 'header' | 'method+path';
  downstream: RequestSummary;
}

export interface TraceResult {
  upstream: { id: string; request: string; timeIso?: string; status?: number } | null;
  window: { fromIso?: string; toIso?: string };
  pairs: TracePair[];
  unmatchedCalls: string[];
  unmatchedDownstream: Array<{ id: string; request: string; timeIso?: string }>;
  /** Set when the downstream listing may not reach back to the window start. */
  warning?: string;
  error?: string;
}

/** Path part of a URL or URI, without query string or trailing slash. */
function pathOf(url: string | undefined): string {
  if (!url) return '';
  let path: string;
  try {
    path = new URL(url, 'http://placeholder').pathname;
  } catch {
    path = url.split('?')[0];
  }
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

/**
 * Whether two paths name the same endpoint. Allows one to carry a prefix the
 * other lacks (a gateway or sub-directory mount), but never matches on a bare "/".
 */
function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length > 1 && longer.endsWith(shorter);
}

/** First value of a header, looked up case-insensitively. */
function headerValue(
  headers: Record<string, string | string[]> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  if (!key) return undefined;
  const value = headers[key];
  return Array.isArray(value) ? value[0] : value;
}

function describeCall(call: OutgoingHttpRequest): string {
  const { method, url, status } = describeHttpCall(call);
  return `${method ?? '?'} ${url ?? '?'} → ${status ?? '?'}`;
}

function describeEntry(entry: IndexEntry | ClockworkRequest): string {
  return [entry.method, entry.uri].filter(Boolean).join(' ') || entry.commandName || entry.id;
}

/**
 * Matches the outgoing HTTP calls of an upstream request to the requests they
 * produced on a downstream app. Prefers a shared request-id header logged on
 * both sides; otherwise matches method plus path inside a time window.
 * @param upstream - Storage for the upstream app
 * @param downstream - Storage for the downstream app
 * @param input - Upstream request ID and window options
 * @returns Matched pairs plus unmatched calls on both sides
 */
export async function traceDownstream(
  upstream: Storage,
  downstream: Storage,
  input: TraceDownstreamInput
): Promise<TraceResult> {
  const windowSeconds = input.windowSeconds ?? DEFAULT_WINDOW_SECONDS;
  const skewSeconds = input.skewSeconds ?? DEFAULT_SKEW_SECONDS;
  const header = (input.correlationHeader ?? DEFAULT_CORRELATION_HEADER).toLowerCase();

  const empty: TraceResult = {
    upstream: null,
    window: {},
    pairs: [],
    unmatchedCalls: [],
    unmatchedDownstream: [],
  };

  const source = await upstream.find(input.requestId);
  if (!source) {
    return { ...empty, error: `Upstream request ${input.requestId} not found` };
  }

  const start = source.time - skewSeconds;
  const end = source.time + (source.responseDuration ?? 0) / 1000 + windowSeconds + skewSeconds;
  const listed = await downstream.list();
  const inWindow = listed.filter((e) => e.time >= start && e.time <= end);

  const result: TraceResult = {
    ...empty,
    upstream: {
      id: source.id,
      request: describeEntry(source),
      timeIso: toIso(source.time),
      status: source.responseStatus,
    },
    window: { fromIso: toIso(start), toIso: toIso(end) },
  };

  // Only a full listing can have cut off older entries.
  const oldestListed = listed.length > 0 ? Math.min(...listed.map((e) => e.time)) : undefined;
  if (listed.length >= LISTING_CAP && oldestListed !== undefined && oldestListed > start) {
    result.warning =
      'The downstream listing (latest 100 entries) does not reach back to the window start; ' +
      'older downstream requests may be missing from the match';
  }

  const calls = source.httpRequests ?? [];

  // Full downstream requests are only needed for matching (headers live there),
  // and fetching each one is slow on a busy app: skip the fetch when there is
  // nothing to match, and fetch only entries whose method some call used.
  const callMethods = new Set(calls.map((c) => describeHttpCall(c).method));
  const anyMethod = callMethods.has(undefined);
  const toFetch =
    calls.length === 0
      ? []
      : inWindow.filter((e) => anyMethod || callMethods.has(e.method?.toUpperCase()));
  const candidates = await downstream.findMany(toFetch.map((e) => e.id));
  candidates.sort((a, b) => a.time - b.time);
  const used = new Set<string>();

  // Pass 1: header matches for every call, so a method+path fallback for an
  // earlier call cannot take the request a later call's header points to.
  const matches = new Map<
    OutgoingHttpRequest,
    { request: ClockworkRequest; by: TracePair['matchedBy'] }
  >();
  for (const call of calls) {
    const correlationId = headerValue(call.request?.headers, header);
    if (!correlationId) continue;
    const match = candidates.find(
      (c) => !used.has(c.id) && headerValue(c.headers, header) === correlationId
    );
    if (match) {
      used.add(match.id);
      matches.set(call, { request: match, by: 'header' });
    }
  }

  // Pass 2: method + path for the rest, earliest unused candidate first.
  for (const call of calls) {
    if (matches.has(call)) continue;
    const { method, url } = describeHttpCall(call);
    const callPath = pathOf(url);
    const match = candidates.find(
      (c) =>
        !used.has(c.id) &&
        (!method || c.method?.toUpperCase() === method) &&
        samePath(callPath, pathOf(c.uri))
    );
    if (match) {
      used.add(match.id);
      matches.set(call, { request: match, by: 'method+path' });
    }
  }

  for (const call of calls) {
    const match = matches.get(call);
    if (match) {
      result.pairs.push({
        call: describeCall(call),
        matchedBy: match.by,
        downstream: buildSummary(match.request),
      });
    } else {
      result.unmatchedCalls.push(describeCall(call));
    }
  }

  result.unmatchedDownstream = inWindow
    .filter((e) => !used.has(e.id))
    .map((e) => ({ id: e.id, request: describeEntry(e), timeIso: toIso(e.time) }));

  return result;
}
