import type { ClockworkRequest, IndexEntry } from '../types/clockwork.js';
import { toIso } from '../tools/shared.js';

export interface HttpStorageOptions {
  baseUrl: string;
  auth?: {
    username?: string;
    password?: string;
    token?: string;
  };
  timeout?: number;
  headers?: Record<string, string>;
}

interface ClockworkHttpClient {
  /** With strict404, a 404 throws instead of returning null. */
  fetchJson(path: string, init?: RequestInit, strict404?: boolean): Promise<unknown>;
}

/**
 * Normalizes a base URL, stripping any trailing /__clockwork path segment
 * so callers can pass either `https://app.test` or `https://app.test/__clockwork`.
 * @param baseUrl - User-provided base URL
 * @returns Normalized base URL
 */
export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  return trimmed.replace(/\/__clockwork$/, '');
}

/**
 * Extracts index-entry fields from a full or partial request payload.
 * The /__clockwork API returns full request objects even in list mode.
 * @param payload - Request object from the API
 * @returns Index entry
 */
export function toIndexEntry(payload: ClockworkRequest): IndexEntry {
  return {
    id: payload.id,
    time: payload.time,
    timeIso: toIso(payload.time),
    type: payload.type ?? 'request',
    method: payload.method,
    uri: payload.uri,
    controller: payload.controller,
    responseStatus: payload.responseStatus,
    responseDuration: payload.responseDuration,
    commandName: payload.commandName,
    // Clockwork sends null for fields that do not apply; leave them out.
    jobName: payload.jobName ?? undefined,
    testName: payload.testName ?? undefined,
  };
}

/**
 * Creates a fetch function with timeout and default headers.
 * @param options - HTTP storage options
 * @returns Function performing JSON requests against the Clockwork API
 */
function createClient(options: HttpStorageOptions): ClockworkHttpClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const timeout = options.timeout ?? 30000;
  const defaultHeaders: Record<string, string> = {
    Accept: 'application/json',
    ...options.headers,
  };

  return {
    async fetchJson(path: string, init: RequestInit = {}, strict404 = false): Promise<unknown> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);

      try {
        const response = await fetch(`${baseUrl}/__clockwork${path}`, {
          ...init,
          headers: {
            ...defaultHeaders,
            ...(init.headers as Record<string, string> | undefined),
          },
          signal: controller.signal,
        });

        if (response.status === 403) {
          const body = (await response.json().catch(() => null)) as
            | { message?: string | string[]; requires?: string[] }
            | null;
          const requires = body?.requires?.join(', ') ?? 'authentication';
          const message = Array.isArray(body?.message)
            ? body!.message.join(', ')
            : body?.message ?? 'authentication failed';
          throw new Error(
            `Clockwork API returned 403 (${message}). ` +
              `The API requires ${requires}. Set CLOCKWORK_AUTH_PASSWORD or CLOCKWORK_AUTH_TOKEN, ` +
              `and make sure Clockwork is enabled for this host (clockwork.enable).`
          );
        }

        if (response.status === 404) {
          if (strict404) {
            throw new Error(
              'Clockwork API not found (HTTP 404) at this base URL: check the URL and that ' +
                'Clockwork is enabled for this host (clockwork.enable)'
            );
          }
          return null;
        }

        if (!response.ok) {
          throw new Error(`Clockwork API returned HTTP ${response.status}`);
        }

        const text = await response.text();
        if (!text) {
          return null;
        }

        return JSON.parse(text);
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          throw new Error(`Clockwork API request timed out after ${timeout}ms`);
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Ensures an authentication token is available.
 * Uses an explicit token, or performs POST /__clockwork/auth with username/password
 * and caches the returned token for subsequent requests.
 * @param client - HTTP client
 * @param auth - Auth configuration
 * @param state - Shared mutable state holding the cached token
 */
async function ensureToken(
  client: ClockworkHttpClient,
  auth: NonNullable<HttpStorageOptions['auth']>,
  state: { token?: string }
): Promise<string | undefined> {
  if (auth.token) {
    return auth.token;
  }

  if (state.token) {
    return state.token;
  }

  if (auth.password) {
    const result = (await client.fetchJson('/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: auth.username, password: auth.password }),
    })) as { token?: string } | null;

    if (!result?.token) {
      throw new Error('Clockwork authentication failed: no token returned');
    }

    state.token = result.token;
    return result.token;
  }

  return undefined;
}

/**
 * Creates a Storage backed by the Clockwork HTTP API (/__clockwork).
 * Works with any remote or local Laravel application exposing the API.
 * @param options - Base URL, optional auth, timeout, and extra headers
 * @returns Storage object
 */
export function createHttpStorage(options: HttpStorageOptions) {
  const client = createClient(options);
  const authState: { token?: string } = {};

  /**
   * Performs an authenticated JSON request, retrying once after a fresh
   * authentication attempt if the server rejects the cached token.
   */
  async function authedFetch(
    path: string,
    init: RequestInit = {},
    strict404 = false
  ): Promise<unknown> {
    const token = options.auth ? await ensureToken(client, options.auth, authState) : undefined;

    if (token) {
      init = {
        ...init,
        headers: {
          ...((init.headers as Record<string, string>) ?? {}),
          'X-Clockwork-Auth': token,
        },
      };
    }

    try {
      return await client.fetchJson(path, init, strict404);
    } catch (error) {
      // Token may have expired (tokens are password hashes with static cost) - retry once
      const isAuthError = error instanceof Error && error.message.includes('403');
      if (isAuthError && options.auth?.password && authState.token) {
        authState.token = undefined;
        const freshToken = await ensureToken(client, options.auth, authState);
        if (freshToken) {
          return client.fetchJson(
            path,
            {
              ...init,
              headers: {
                ...((init.headers as Record<string, string>) ?? {}),
                'X-Clockwork-Auth': freshToken,
              },
            },
            strict404
          );
        }
      }
      throw error;
    }
  }

  return {
    async find(requestId: string): Promise<ClockworkRequest | null> {
      const data = await authedFetch(`/${encodeURIComponent(requestId)}`);
      // Clockwork answers "nothing" with a false body as well as with 404.
      return (data as ClockworkRequest | null) || null;
    },

    async findMany(requestIds: string[]): Promise<ClockworkRequest[]> {
      if (requestIds.length === 0) {
        return [];
      }

      const requests = await Promise.all(
        requestIds.map((id) => authedFetch(`/${encodeURIComponent(id)}`))
      );

      return requests.filter((r): r is ClockworkRequest => Boolean(r));
    },

    async latest(): Promise<ClockworkRequest | null> {
      const data = await authedFetch('/latest');
      return (data as ClockworkRequest | null) || null;
    },

    async list(limit = 100): Promise<IndexEntry[]> {
      // The API anchors 'previous' pagination on a concrete request ID, not the
      // literal 'latest' - fetch the latest first, then page backwards from it.
      const latest = (await authedFetch('/latest')) as ClockworkRequest | null;
      if (!latest) {
        return [];
      }

      const count = Math.max(0, limit - 1);
      if (count === 0) {
        return [toIndexEntry(latest)];
      }

      const data = await authedFetch(
        `/${encodeURIComponent(latest.id)}/previous/${count}`
      );
      const requests = Array.isArray(data)
        ? (data as ClockworkRequest[])
        : data
          ? [data as ClockworkRequest]
          : [];

      // Ensure the latest request itself is included and newest-first
      const seen = new Set(requests.map((r) => r.id));
      const all = seen.has(latest.id) ? requests : [latest, ...requests];

      return all.map(toIndexEntry).sort((a, b) => b.time - a.time);
    },

    async listAfter(afterId: string, limit = 100): Promise<IndexEntry[]> {
      // /{id}/next/{n} returns up to n requests recorded after the given one.
      const data = await authedFetch(
        `/${encodeURIComponent(afterId)}/next/${Math.max(1, limit)}`
      );
      const requests = Array.isArray(data)
        ? (data as ClockworkRequest[])
        : data
          ? [data as ClockworkRequest]
          : [];

      // Keep the server's order: it is storage order, which the next cursor
      // must follow. File storage stores a request when it ends, so a slow
      // request can sit after one that started later; sorting by start time
      // would move the cursor past entries not yet returned.
      return requests.filter((r) => r && r.id && r.id !== afterId).map(toIndexEntry);
    },

    /**
     * Confirms the Clockwork API answers at this base URL. A real Clockwork
     * answers /latest with 200 even when nothing is recorded yet, so a 404
     * means a wrong URL or Clockwork disabled; throws in that case.
     */
    async ping(): Promise<void> {
      await authedFetch('/latest', {}, true);
    },
  };
}
