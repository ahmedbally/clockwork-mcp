import type { IndexEntry } from '../types/clockwork.js';
import { compileRegex } from './shared.js';

/**
 * Filters over Clockwork index entries, shared by list_requests,
 * search_requests and the watch CLI. Every filter is optional; an entry must
 * pass all of the filters that are set.
 */
export interface EntryFilters {
  /** Single entry type (legacy list_requests filter). */
  type?: string;
  /** Any of these entry types (request, command, queue-job, test). */
  types?: string[];
  /** Exact HTTP status. */
  status?: number;
  minStatus?: number;
  maxStatus?: number;
  /** Case-insensitive substring over uri. */
  uri?: string;
  /** Case-insensitive regex over uri. */
  uriRegex?: string;
  /** Case-insensitive substring over controller. */
  controller?: string;
  /** Case-insensitive regex over controller. */
  controllerRegex?: string;
  /** Case-insensitive regex over uri, controller, command, job and test names together. */
  match?: string;
  /** Single HTTP method (case-insensitive). */
  method?: string;
  /** Only these HTTP methods (case-insensitive). */
  methods?: string[];
  /** Skip these HTTP methods (case-insensitive). */
  excludeMethods?: string[];
  /** Epoch seconds, inclusive. */
  from?: number;
  /** Epoch seconds, inclusive. */
  to?: number;
  /** Response duration in ms, inclusive. */
  minDuration?: number;
  maxDuration?: number;
}

const upper = (values: string[] | undefined) =>
  values && values.length > 0 ? new Set(values.map((v) => v.toUpperCase())) : undefined;

/**
 * Compiles filters into a predicate. Regexes are compiled once, so the
 * predicate is cheap to run over many entries.
 * @param filters - Filters to apply
 * @returns Predicate returning true for entries that pass every set filter
 * @throws Error when a regex filter is invalid
 */
export function createEntryMatcher(filters: EntryFilters): (entry: IndexEntry) => boolean {
  const uriRegex = filters.uriRegex ? compileRegex(filters.uriRegex, 'uriRegex') : undefined;
  const controllerRegex = filters.controllerRegex
    ? compileRegex(filters.controllerRegex, 'controllerRegex')
    : undefined;
  const match = filters.match ? compileRegex(filters.match, 'match') : undefined;
  const types = filters.types && filters.types.length > 0 ? new Set(filters.types) : undefined;
  const methods = upper(filters.methods);
  const excludeMethods = upper(filters.excludeMethods);
  const method = filters.method?.toUpperCase();
  const uri = filters.uri?.toLowerCase();
  const controller = filters.controller?.toLowerCase();
  const hasStatusRange = filters.minStatus !== undefined || filters.maxStatus !== undefined;

  return (entry) => {
    if (filters.type && entry.type !== filters.type) return false;
    if (types && !types.has(entry.type)) return false;

    if (filters.status !== undefined && entry.responseStatus !== filters.status) return false;
    if (hasStatusRange) {
      // Entries without a status (commands, jobs) cannot satisfy a status range.
      if (entry.responseStatus === undefined) return false;
      if (filters.minStatus !== undefined && entry.responseStatus < filters.minStatus) return false;
      if (filters.maxStatus !== undefined && entry.responseStatus > filters.maxStatus) return false;
    }

    if (uri && !entry.uri?.toLowerCase().includes(uri)) return false;
    if (uriRegex && !uriRegex.test(entry.uri ?? '')) return false;
    if (controller && !entry.controller?.toLowerCase().includes(controller)) return false;
    if (controllerRegex && !controllerRegex.test(entry.controller ?? '')) return false;
    if (match) {
      const haystacks = [
        entry.uri,
        entry.controller,
        entry.commandName,
        entry.jobName,
        entry.testName,
      ];
      if (!haystacks.some((h) => h !== undefined && match.test(h))) return false;
    }

    const entryMethod = entry.method?.toUpperCase();
    if (method && entryMethod !== method) return false;
    if (methods && (!entryMethod || !methods.has(entryMethod))) return false;
    if (excludeMethods && entryMethod && excludeMethods.has(entryMethod)) return false;

    if (filters.from !== undefined && entry.time < filters.from) return false;
    if (filters.to !== undefined && entry.time > filters.to) return false;

    const duration = entry.responseDuration ?? 0;
    if (filters.minDuration !== undefined && duration < filters.minDuration) return false;
    if (filters.maxDuration !== undefined && duration > filters.maxDuration) return false;

    return true;
  };
}
