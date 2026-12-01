// WS-A1 static-source security regression guard for the project share route.
//
// `/garden/:slug` is served by GET /api/projects/public/:slug. It was an UNAUTHENTICATED
// surface until 2026-09-09; the ordering assertion below has been INVERTED to match, and now
// pins the opposite of what it originally pinned. Three properties, all by inspecting index.js
// source (the house static-test style — same as select-columns.test.js / pubhide.static.test.js):
//
//   1. Ordering: the route is matched + dispatched AFTER the verifyToken() call, so an
//      unauthenticated request 401s and never reaches handlePublicProject. This is the guard
//      that the retired bypass cannot be reinstated by accident.
//   2. Still dispatched: the auth bypass was removed, the dispatch was NOT. This remains the
//      only code path serving the path, so dropping it would 405 the route for signed-in users
//      as well — "no longer public" must not silently become "no longer works".
//   3. Deny-by-default projection: the handlePublicProject body never selects or returns any
//      sensitive column. Kept in full after the auth gate landed — it is a narrower boundary,
//      not a redundant one; a regression that spreads a DB row or widens the SELECT surfaces
//      here rather than in prod.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stubState, resetStubs } from '../_test-stubs/state.js';
import { handler } from './index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// A construct NAMED IN A COMMENT is not that construct: deleting live code and leaving
// `// was: <it>` or `TRUE -- dropped: <it>` behind made every raw-source guard below find its
// own epitaph and pass. Assertions run against decommented source. The `//` arm is URL-safe
// (the `[^:]` guard keeps `https://` intact); the `--` arm requires surrounding space so a JS
// decrement is never read as a SQL comment.
const decomment = (s) => s.split('\n')
  .map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1').replace(/(^|\s)--\s.*$/, '$1'))
  .join('\n');

const RAW = readFileSync(resolve(__dirname, 'index.js'), 'utf8');
const SRC = decomment(RAW);

describe('WS-A1 public share route', () => {
  it('declares the two-segment public path matcher', () => {
    // Cannot collide with the one-segment by-id idMatch (/api/projects/:id).
    // Source literal is /^\/api\/projects\/public\/([^/]+)$/ — assert the escaped path segment.
    expect(SRC).toContain('projects\\/public\\/([^/]+)$');
  });

  // This assertion is what stops the retired pre-auth early return coming back. The handler signs in
  // through its kit copy (request-context.js: verifyToken, the 401s, the household gate); a kit refusal
  // reaches the caller only through the handler's `if (ctx.response) return ctx.response;`. Offsets are
  // compared against that return rather than the `requestContext(` call alone, so a dispatch moved
  // between the kit call and the return would not satisfy it.
  it('matches + dispatches the route AFTER verifyToken() (no unauthenticated reachability)', () => {
    const handlerIdx = SRC.indexOf('export const handler');
    expect(handlerIdx).toBeGreaterThan(-1);
    // The dispatch CALL inside the handler (not the function definition above it).
    const callIdx = SRC.indexOf('handlePublicProject(publicMatch[1]', handlerIdx);
    const kitIdx = SRC.indexOf('requestContext(', handlerIdx);
    const refusedIdx = SRC.indexOf('if (ctx.response) return ctx.response;', handlerIdx);
    expect(callIdx).toBeGreaterThan(-1);
    expect(kitIdx).toBeGreaterThan(-1);
    expect(refusedIdx).toBeGreaterThan(-1);
    expect(callIdx, 'public-slug dispatch is back above the sign-in kit — the WS-A1 bypass has returned')
      .toBeGreaterThan(kitIdx);
    expect(callIdx, 'public-slug dispatch precedes the kit-refusal return, so it is still reachable unauthenticated')
      .toBeGreaterThan(refusedIdx);
  });

  // Non-vacuity for the guard above: the dispatch must still EXIST. Only the auth bypass was
  // removed — this is the sole code path serving /api/projects/public/:slug (the two-segment path
  // cannot match the one-segment by-id idMatch), so deleting it would fall through to the handler's
  // trailing 405 and break the route for signed-in users too. An "is it after verifyToken" test
  // passes trivially against code that no longer serves the route at all; this one does not.
  it('still dispatches the route (removing the bypass must not remove the handler)', () => {
    expect(SRC).toContain('handlePublicProject(publicMatch[1]');
    expect(SRC).toContain('async function handlePublicProject');
  });

  it('only intercepts GET on the public path (other methods fall through to the 405)', () => {
    // Anchored on a COMMENT marker, so the offsets must come from RAW; the extracted block is
    // decommented before matching so the `=== 'GET'` below cannot be satisfied by prose.
    const start = RAW.indexOf('WS-A1 share route, now AUTH-GATED');
    const end = RAW.indexOf('Must check /types routes before idMatch', start);
    expect(start, 'WS-A1 anchor comment not found — this guard has gone blind').toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = decomment(RAW.slice(start, end));
    expect(block).toContain("=== 'GET'");
  });

  describe('handlePublicProject deny-by-default projection', () => {
    const start = SRC.indexOf('async function handlePublicProject');
    const end = SRC.indexOf('export const handler', start);
    const publicFn = SRC.slice(start, end);

    it('the public handler body exists and is isolated', () => {
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      expect(publicFn).toContain('public-slug: deny-by-default allowlist');
    });

    // The security assertion: none of these sensitive columns may appear in the public
    // handler's SELECTs or its response object.
    // location_path joined this list 2026-08-27. It was previously PUBLISHED here, so unlike the
    // others it is a removal being pinned, not a column that never shipped: the top-level location
    // names on this site are House / Stable / Drive / Pasture, which disclose the property rather
    // than the garden. Asserted against decommented source, so the explanatory comment left at the
    // removal site in index.js cannot satisfy this guard.
    // SEC-14's two household predicates are the only place an ownership column may appear. Each is cut out ONCE, by
    // its exact text, and the scan runs on everything left: created_by in a SELECT list, in the response, or in a
    // second predicate still reds.
    const OWNERSHIP = {
      project: 'AND c.created_by = ANY(${householdIds})',
      events: 'AND hc.created_by = ANY(${householdIds})',
    };
    const projection = Object.values(OWNERSHIP).reduce((src, predicate) => src.replace(predicate, ''), publicFn);

    for (const forbidden of ['private_notes', 'created_by', 'assignee_user_id', 'workspace_id', 'cover_photo_path', 'location_path']) {
      it(`never references ${forbidden}`, () => {
        expect(projection, `public handler leaks ${forbidden}`).not.toContain(forbidden);
      });
    }

    it('gates the project SELECT on the household (SEC-14)', () => {
      const projQuery = publicFn.slice(publicFn.indexOf('FROM public.container'), publicFn.indexOf('LIMIT 1'));
      expect(projQuery).toContain(OWNERSHIP.project);
    });

    it('gates the event SELECT on the household, independently of the project read (SEC-14)', () => {
      const evQuery = publicFn.slice(publicFn.indexOf('FROM event_log'), publicFn.indexOf('LIMIT 200'));
      expect(evQuery).toContain(OWNERSHIP.events);
    });

    it('builds the response key-by-key and never spreads a DB row', () => {
      // No object spread of a row/record inside the public handler.
      expect(publicFn).not.toMatch(/\.\.\.\s*row\b/);
      expect(publicFn).not.toMatch(/\.\.\.\s*rows\[/);
      // The response object carries the expected public keys.
      for (const key of ['name:', 'slug:', 'status:', 'species:', 'variety:', 'description:', 'start_date:', 'events:']) {
        expect(publicFn, `response missing ${key}`).toContain(key);
      }
    });

    it('binds slug as a tagged-template parameter (never string-interpolated into SQL)', () => {
      expect(publicFn).toContain('c.slug = ${slug}');
    });

    // ROW GATE (added 2026-08-24). Independent of the column allowlist above: that boundary
    // controls WHICH COLUMNS a visible row may expose, this one controls WHICH ROWS are visible
    // at all. Both queries must carry it — an is_public project with non-public events would
    // otherwise publish those events' notes. Asserted statically so the gate cannot be dropped
    // without a test failing; the integration suite proves the runtime behaviour separately.
    it('gates the project SELECT on is_public', () => {
      const projQuery = publicFn.slice(publicFn.indexOf('FROM public.container'), publicFn.indexOf('LIMIT 1'));
      expect(projQuery, 'project query missing is_public row gate').toMatch(/AND\s+c\.is_public\s+IS\s+TRUE/);
    });

    it('gates the event SELECT on is_public', () => {
      const evQuery = publicFn.slice(publicFn.indexOf('FROM event_log'), publicFn.indexOf('LIMIT 200'));
      expect(evQuery, 'event query missing is_public row gate').toMatch(/AND\s+is_public\s+IS\s+TRUE/);
    });
  });
});

// SEC-14, executed. The stub never evaluates SQL, so `answer` stands in for the one predicate under test: a
// statement that binds the household yields its row only to the owner's household, one that does not yields it to
// anyone. tests/integration/public-share.int.test.js is the real-Postgres twin.
describe('SEC-14 — the share route answers only the owning household', () => {
  const OWNER = 'user_share_owner';
  const MATE = 'user_share_mate';
  const STRANGER = 'user_share_stranger';
  const SLUG = 'garlic-2026';
  // Every column the row could carry, so a projection that widens has something to leak.
  const PROJECT = {
    id: '11111111-1111-4111-8111-111111111111', display_name: 'Garlic', slug: SLUG, status: 'active', species: 's',
    variety: 'v', description: 'd', start_date: '2026-03-01', created_by: OWNER, private_notes: 'LEAK-private',
    assignee_user_id: 'LEAK-assignee', workspace_id: 'LEAK-workspace', cover_photo_path: 'LEAK-cover', location_path: 'LEAK-location',
  };
  const EVENT = {
    id: 'ev-1', event_type: 'observation', event_date: '2026-04-01', notes: 'EVENT-NOTE', quantity: 2,
    created_by: OWNER, private_notes: 'LEAK-event',
  };
  const answer = (row) => (text, values) => {
    const scoped = /created_by = ANY\(\?\)/.test(text);
    return !scoped || values.some((v) => Array.isArray(v) && v.includes(OWNER)) ? [row] : [];
  };
  const projectRead = (text) => text.includes('public-slug');
  const eventsRead = (text) => /FROM event_log\b/.test(text);
  const db = ({ project = answer(PROJECT), events = answer(EVENT) } = {}) => {
    stubState.sqlHandler = (text, values) => {
      if (projectRead(text)) return values.includes(SLUG) ? project(text, values) : [];
      if (eventsRead(text)) return events(text, values);
      throw new Error(`unexpected statement: ${text}`);
    };
  };
  const get = async (as, slug = SLUG) => {
    stubState.verifyTokenResult = { sub: as };
    const r = await handler({
      requestContext: { http: { method: 'GET' } }, rawPath: `/api/projects/public/${slug}`,
      headers: { authorization: 'Bearer stub-token' },
    });
    return { status: r.statusCode, raw: r.body };
  };

  beforeEach(() => { resetStubs(); db(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('a household member who is not the owner gets the project, its events and only the allowlisted keys', async () => {
    vi.stubEnv('GARDEN_HOUSEHOLD_IDS', `${OWNER},${MATE}`);
    const { status, raw } = await get(MATE);
    expect(status).toBe(200);
    const body = JSON.parse(raw);
    expect(Object.keys(body).sort()).toEqual(['description', 'events', 'name', 'slug', 'species', 'start_date', 'status', 'variety']);
    expect(body.events).toEqual([{ id: 'ev-1', event_type: 'observation', event_date: '2026-04-01', notes: 'EVENT-NOTE', quantity: 2 }]);
    expect(raw).not.toContain('LEAK-');
    expect(raw).not.toContain(OWNER);
  });

  it('another household gets the missing-slug 404, byte for byte, and no events read happens', async () => {
    const missing = await get(STRANGER, 'no-such-slug');
    stubState.sqlCalls.length = 0;
    const foreign = await get(STRANGER);
    expect(foreign).toEqual(missing);
    expect(foreign).toEqual({ status: 404, raw: JSON.stringify({ error: 'Not found' }) });
    expect(stubState.sqlCalls.some((c) => eventsRead(c.text))).toBe(false);
  });

  it('the events read is scoped on its own: a project row that slipped through still yields no foreign events', async () => {
    db({ project: () => [PROJECT] });
    const { status, raw } = await get(STRANGER);
    expect(status).toBe(200);
    expect(JSON.parse(raw).events).toEqual([]);
    expect(raw).not.toContain('EVENT-NOTE');
  });
});
