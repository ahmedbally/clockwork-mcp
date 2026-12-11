import { describe, it, expect } from 'vitest';
import {
  classifySql,
  compileRegex,
  decodeJsonStrings,
  tablesOf,
  toIso,
  truncateValues,
  withIso,
} from './shared.js';

describe('toIso', () => {
  it('formats epoch seconds as UTC with second precision', () => {
    expect(toIso(1795953589.9128)).toBe('2026-11-29T11:59:49Z');
  });

  it('returns undefined for missing or invalid times', () => {
    expect(toIso(undefined)).toBeUndefined();
    expect(toIso(Number.NaN)).toBeUndefined();
  });

  it('withIso adds timeIso and leaves objects without time alone', () => {
    expect(withIso({ id: 'a', time: 0 })).toEqual({
      id: 'a',
      time: 0,
      timeIso: '1970-01-01T00:00:00Z',
    });
    expect(withIso({ id: 'b' })).toEqual({ id: 'b' });
  });
});

describe('compileRegex', () => {
  it('compiles case-insensitive regexes', () => {
    expect(compileRegex('WEBHOOK|publish', 'uriRegex').test('/api/webhooks')).toBe(true);
  });

  it('names the parameter on invalid patterns', () => {
    expect(() => compileRegex('(', 'uriRegex')).toThrow(/Invalid uriRegex regex/);
  });

  it('rejects overly long patterns', () => {
    expect(() => compileRegex('a'.repeat(501), 'match')).toThrow(/longer than 500/);
  });
});

describe('truncateValues', () => {
  it('cuts long strings deeply and reports the cut size', () => {
    const result = truncateValues({ a: 'x'.repeat(10), b: ['y'.repeat(3)], c: 5 }, 4) as Record<
      string,
      unknown
    >;
    expect(result.a).toBe('xxxx…[truncated 6 chars]');
    expect(result.b).toEqual(['yyy']);
    expect(result.c).toBe(5);
  });
});

describe('decodeJsonStrings', () => {
  it('parses JSON nested in strings, recursively, and unescapes unicode', () => {
    const inner = JSON.stringify({ status: 422, error: { fields: { slug: ['الرابط مستخدم'] } } });
    const decoded = decodeJsonStrings({ response: inner, note: 'plain {text' }) as {
      response: { status: number; error: { fields: { slug: string[] } } };
      note: string;
    };
    expect(decoded.response.status).toBe(422);
    expect(decoded.response.error.fields.slug[0]).toBe('الرابط مستخدم');
    expect(decoded.note).toBe('plain {text');
  });

  it('keeps strings that look like JSON but do not parse', () => {
    expect(decodeJsonStrings('{not json}')).toBe('{not json}');
  });
});

describe('SQL helpers', () => {
  it('classifies statements', () => {
    expect(classifySql('  select 1')).toBe('select');
    expect(classifySql('UPDATE `rest_hook` SET a = 1')).toBe('update');
    expect(classifySql('(SELECT 1) UNION (SELECT 2)')).toBe('select');
    expect(classifySql('SHOW TABLES')).toBe('other');
  });

  it('extracts table names from common clauses', () => {
    expect(tablesOf('select * from `users` inner join `orders` on 1')).toEqual(['users', 'orders']);
    expect(tablesOf('update "app"."rest_hook" set x = 1')).toEqual(['app.rest_hook', 'rest_hook']);
    expect(tablesOf('insert into jobs (id) values (1)')).toEqual(['jobs']);
  });
});
