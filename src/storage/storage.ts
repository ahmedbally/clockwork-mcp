import type { ClockworkRequest, IndexEntry } from '../types/clockwork.js';
import * as artisan from './artisan.js';
import * as reader from './reader.js';
import { parseIndex } from './index-parser.js';
import { findProjectPath, findStoragePath, type LocatorEnv } from './locator.js';
import { createHttpStorage, type HttpStorageOptions } from './http.js';
import type { ArtisanOptions } from './artisan.js';
import { toIso } from '../tools/shared.js';

export type StorageDriver = 'artisan' | 'file' | 'http';

export interface StorageOptions {
  driver: StorageDriver;
  projectPath?: string;
  storagePath?: string;
  phpPath?: string;
  timeout?: number;
  http?: Omit<HttpStorageOptions, 'baseUrl' | 'timeout'> & { baseUrl?: string };
}

export interface Storage {
  find(requestId: string): Promise<ClockworkRequest | null>;
  findMany(requestIds: string[]): Promise<ClockworkRequest[]>;
  latest(): Promise<ClockworkRequest | null>;
  list(): Promise<IndexEntry[]>;
  /**
   * Entries recorded after `afterId`, oldest first, at most `limit`.
   * Returns an empty array when `afterId` is unknown to a local driver.
   */
  listAfter(afterId: string, limit?: number): Promise<IndexEntry[]>;
  /**
   * Throws when the backend is not there at all (HTTP 404 from the base URL).
   * Local drivers omit it.
   */
  ping?(): Promise<void>;
}

/**
 * Emulates forward paging for drivers that can only list newest-first:
 * takes the entries newer than `afterId` and returns them oldest first.
 * @param entries - Entries, newest first
 * @param afterId - Cursor entry ID
 * @param limit - Maximum entries returned
 * @returns Entries after the cursor, oldest first
 */
export function entriesAfter(entries: IndexEntry[], afterId: string, limit = 100): IndexEntry[] {
  const index = entries.findIndex((e) => e.id === afterId);
  if (index === -1) return [];
  return entries.slice(0, index).reverse().slice(0, limit);
}

/** Adds `timeIso` to entries coming from local drivers. */
function withIsoEntries(entries: IndexEntry[]): IndexEntry[] {
  return entries.map((e) => (e.timeIso ? e : { ...e, timeIso: toIso(e.time) }));
}

/**
 * Creates a unified storage interface that routes to the appropriate backend.
 * @param options - Storage configuration
 * @returns Storage interface
 */
export function createStorage(options: StorageOptions): Storage {
  if (options.driver === 'artisan') {
    if (!options.projectPath) {
      throw new Error('projectPath is required for artisan driver');
    }

    const artisanOpts: ArtisanOptions = {
      phpPath: options.phpPath,
      timeout: options.timeout,
    };

    return {
      find: (requestId) =>
        Promise.resolve(
          artisan.getRequestViaArtisan(options.projectPath!, requestId, artisanOpts)
        ),
      findMany: (requestIds) =>
        Promise.resolve(
          artisan.getRequestsViaArtisan(options.projectPath!, requestIds, artisanOpts)
        ),
      latest: () =>
        Promise.resolve(artisan.getLatestRequestViaArtisan(options.projectPath!, artisanOpts)),
      list: () =>
        Promise.resolve(
          withIsoEntries(artisan.listRequestsViaArtisan(options.projectPath!, artisanOpts))
        ),
      listAfter: (afterId, limit) =>
        Promise.resolve(
          withIsoEntries(
            entriesAfter(
              artisan.listRequestsViaArtisan(options.projectPath!, artisanOpts),
              afterId,
              limit
            )
          )
        ),
    };
  }

  if (options.driver === 'file') {
    if (!options.storagePath) {
      throw new Error('storagePath is required for file driver');
    }

    return {
      find: (requestId) =>
        Promise.resolve(reader.readRequest(options.storagePath!, requestId)),
      findMany: (requestIds) =>
        Promise.resolve(reader.readRequests(options.storagePath!, requestIds)),
      latest: () => {
        const entries = parseIndex(options.storagePath!);
        if (entries.length === 0) return Promise.resolve(null);
        return Promise.resolve(reader.readRequest(options.storagePath!, entries[0].id));
      },
      list: () => Promise.resolve(withIsoEntries(parseIndex(options.storagePath!))),
      listAfter: (afterId, limit) =>
        Promise.resolve(
          withIsoEntries(entriesAfter(parseIndex(options.storagePath!), afterId, limit))
        ),
    };
  }

  if (options.driver === 'http') {
    const baseUrl = options.http?.baseUrl;
    if (!baseUrl) {
      throw new Error('baseUrl is required for http driver');
    }

    const httpStorage = createHttpStorage({
      baseUrl,
      timeout: options.timeout,
      auth: options.http?.auth,
      headers: options.http?.headers,
    });

    return {
      find: (requestId) => httpStorage.find(requestId),
      findMany: (requestIds) => httpStorage.findMany(requestIds),
      latest: () => httpStorage.latest(),
      list: () => httpStorage.list(),
      listAfter: (afterId, limit) => httpStorage.listAfter(afterId, limit),
      ping: () => httpStorage.ping(),
    };
  }

  throw new Error(`Unknown storage driver: ${options.driver}`);
}

export interface ResolveEnv extends LocatorEnv {
  CLOCKWORK_STORAGE_DRIVER?: string;
  CLOCKWORK_PHP_PATH?: string;
  CLOCKWORK_BASE_URL?: string;
  CLOCKWORK_AUTH_USERNAME?: string;
  CLOCKWORK_AUTH_PASSWORD?: string;
  CLOCKWORK_AUTH_TOKEN?: string;
  CLOCKWORK_HTTP_TIMEOUT?: string;
}

/**
 * Resolves and creates a storage instance based on environment and auto-detection.
 * @param env - Environment variables
 * @param cwd - Current working directory override
 * @returns Configured storage instance
 */
export function resolveStorage(env: ResolveEnv = {}, cwd?: string): Storage {
  const driver = env.CLOCKWORK_STORAGE_DRIVER as StorageDriver | undefined;

  // Explicit driver selection
  if (driver === 'http') {
    if (!env.CLOCKWORK_BASE_URL) {
      throw new Error(
        'CLOCKWORK_BASE_URL is required for http driver. ' +
          'Set it to your application URL (e.g. https://my-app.test).'
      );
    }

    return createStorage({
      driver: 'http',
      timeout: env.CLOCKWORK_HTTP_TIMEOUT ? Number(env.CLOCKWORK_HTTP_TIMEOUT) : undefined,
      http: {
        baseUrl: env.CLOCKWORK_BASE_URL,
        auth: {
          username: env.CLOCKWORK_AUTH_USERNAME,
          password: env.CLOCKWORK_AUTH_PASSWORD,
          token: env.CLOCKWORK_AUTH_TOKEN,
        },
      },
    });
  }

  if (driver === 'artisan') {
    const projectPath = findProjectPath(env, cwd);
    if (!projectPath) {
      throw new Error('Could not find Laravel project for artisan driver');
    }
    return createStorage({
      driver: 'artisan',
      projectPath,
      phpPath: env.CLOCKWORK_PHP_PATH,
    });
  }

  if (driver === 'file') {
    const storagePath = findStoragePath(env, cwd);
    if (!storagePath) {
      throw new Error('Could not find Clockwork storage path for file driver');
    }
    return createStorage({
      driver: 'file',
      storagePath,
    });
  }

  // Auto-detection: explicit base URL selects the http driver
  if (env.CLOCKWORK_BASE_URL) {
    return createStorage({
      driver: 'http',
      timeout: env.CLOCKWORK_HTTP_TIMEOUT ? Number(env.CLOCKWORK_HTTP_TIMEOUT) : undefined,
      http: {
        baseUrl: env.CLOCKWORK_BASE_URL,
        auth: {
          username: env.CLOCKWORK_AUTH_USERNAME,
          password: env.CLOCKWORK_AUTH_PASSWORD,
          token: env.CLOCKWORK_AUTH_TOKEN,
        },
      },
    });
  }

  // Auto-detection: prefer artisan (works with all backends)
  const projectPath = findProjectPath(env, cwd);
  if (projectPath) {
    return createStorage({
      driver: 'artisan',
      projectPath,
      phpPath: env.CLOCKWORK_PHP_PATH,
    });
  }

  // Fallback to file-based if storage path exists
  const storagePath = findStoragePath(env, cwd);
  if (storagePath) {
    return createStorage({
      driver: 'file',
      storagePath,
    });
  }

  throw new Error(
    'Could not find Clockwork storage. Ensure you are in a Laravel project with Clockwork installed, ' +
      'or set CLOCKWORK_BASE_URL for the HTTP API, or CLOCKWORK_PROJECT_PATH / CLOCKWORK_STORAGE_PATH.'
  );
}
