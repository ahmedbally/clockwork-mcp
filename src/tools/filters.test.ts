import { describe, it, expect } from 'vitest';
import { createEntryMatcher } from './filters.js';
import type { IndexEntry } from '../types/clockwork.js';

const entries: IndexEntry[] = [
  {
    id: '1',
    time: 100,
    type: 'request',
    method: 'GET',
    uri: '/api/webhooks',
    controller: 'WebhookController@index',
    responseStatus: 200,
    responseDuration: 10,
  },
  {
    id: '2',
    time: 200,
    type: 'request',
    method: 'POST',
    uri: '/api/app/publish',
    controller: 'PublishController@store',
    responseStatus: 422,
    responseDuration: 300,
  },
  {
    id: '3',
    time: 300,
    type: 'request',
    method: 'put',
    uri: '/rest-hook/9/settings',
    controller: 'RestHookController@update',
    responseStatus: 500,
    responseDuration: 90,
  },
  { id: '4', time: 400, type: 'command', commandName: 'app:sync-webhooks' },
];

const ids = (filters: Parameters<typeof createEntryMatcher>[0]) =>
  entries.filter(createEntryMatcher(filters)).map((e) => e.id);

describe('createEntryMatcher', () => {
  it('passes everything with no filters', () => {
    expect(ids({})).toEqual(['1', '2', '3', '4']);
  });

  it('matches uriRegex case-insensitively', () => {
    expect(ids({ uriRegex: 'WEBHOOK|publish' })).toEqual(['1', '2']);
  });

  it('includes and excludes methods case-insensitively', () => {
    expect(ids({ excludeMethods: ['get'] })).toEqual(['2', '3', '4']);
    expect(ids({ methods: ['PUT', 'post'] })).toEqual(['2', '3']);
    expect(ids({ method: 'PUT' })).toEqual(['3']);
  });

  it('applies status ranges and drops entries without a status', () => {
    expect(ids({ minStatus: 400 })).toEqual(['2', '3']);
    expect(ids({ minStatus: 400, maxStatus: 499 })).toEqual(['2']);
    expect(ids({ minStatus: 0 })).toEqual(['1', '2', '3']);
  });

  it('matches `match` over uri, controller and command name', () => {
    expect(ids({ match: 'webhook' })).toEqual(['1', '4']);
  });

  it('combines controllerRegex, types, time and duration', () => {
    expect(ids({ controllerRegex: '^(Publish|RestHook)' })).toEqual(['2', '3']);
    expect(ids({ types: ['command'] })).toEqual(['4']);
    expect(ids({ from: 200, to: 300 })).toEqual(['2', '3']);
    expect(ids({ minDuration: 50, maxDuration: 100 })).toEqual(['3']);
  });

  it('keeps substring filters case-insensitive', () => {
    expect(ids({ uri: 'API' })).toEqual(['1', '2']);
    expect(ids({ controller: 'resthook' })).toEqual(['3']);
  });

  it('throws on invalid regex', () => {
    expect(() => createEntryMatcher({ uriRegex: '[' })).toThrow(/Invalid uriRegex/);
  });
});
