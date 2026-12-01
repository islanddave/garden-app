// public-share.int.test.js — 0A.5 Phase-1 leak-lock: GET /api/projects/public/:slug (handlePublicProject).
//
// The route was UNAUTHENTICATED (served before verifyToken) until 2026-09-09; it now sits behind
// the auth gate like every other path in the handler. This file is UNCHANGED by that and still
// asserts exactly what it always did — the harness attaches an authorization header to every
// request and stubs verifyToken, so these calls were always authenticated and simply used to
// arrive via the bypass instead. The auth boundary itself is NOT assertable here for that reason
// (a stub that always resolves cannot express "signed out"); it is pinned statically in
// lambda/projects/public-route.test.js. What THIS file locks is the projection, which outlived the
// bypass deliberately — it is the narrower boundary and still governs what a signed-in caller sees.
//
// IMPORTANT — what this locks and why. This route has TWO independent boundaries and this file
// proves each one WITHOUT the other able to mask it:
//
//   (1) ROW GATE — is_public on the project AND on its events. Added 2026-08-24, reversing the
//       earlier "post-PUBHIDE: no is_public gate, per Dave's LOCKED decision" that this file used
//       to document. Reversed by Dave ("add the filter and keep the route") after an audit found
//       the route serving is_public=false projects, with notes, to anyone who guesses a slug.
//   (2) COLUMN GATE — deny-by-default projection: the response is built key-by-key and a DB row
//       is NEVER spread.
//
// Seeding is deliberately split so the two cannot cover for each other. The sensitive-column event
// is seeded is_public=TRUE so it still reaches the projection — if it were non-public, the row gate
// would filter it out and the column assertions would pass vacuously whichever boundary you broke.
// A separate is_public=FALSE event exists solely to prove the row gate drops it. Break (1) and the
// row-gate tests fail; break (2) and the column tests fail; neither failure mode is hidden.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { directSql, callHandler, testRunId, insertProject, setTestUserId } from './_harness.js'
import { handler } from '../../lambda/projects/index.js'

const RUN = testRunId()
const OWNER = `pubshare_owner_${RUN}`
// The caller is a household member who does NOT own the row, so narrowing the predicate to the caller's own id reds
// every 200 below. FOREIGN is in neither's household (SEC-14).
const VIEWER = `pubshare_viewer_${RUN}`
const FOREIGN = `pubshare_foreign_${RUN}`
const SLUG = `pub-share-${RUN}`
const FOREIGN_SLUG = `pub-share-foreign-${RUN}`
const ENV_KEY = 'GARDEN_HOUSEHOLD_IDS'
let savedEnv
let projectId
let foreignProjectId
let locationId

// location_path was REMOVED from this projection 2026-08-27 (V4-PUBLICDISCLOSURE-001). It is
// absent from ALLOWED_TOP and named in FORBIDDEN_TOP below, so this file now fails in BOTH
// directions: the exact-set assertion catches it reappearing, and the explicit check states why.
// The site's top-level locations are House / Stable / Drive / Pasture — on an anonymous page that
// describes the property, not the garden.
const ALLOWED_TOP = ['name', 'slug', 'status', 'species', 'variety', 'description', 'start_date', 'events'].sort()
const FORBIDDEN_TOP = ['location_path', 'location_id', 'created_by', 'private_notes']
const ALLOWED_EVENT = ['id', 'event_type', 'event_date', 'notes', 'quantity'].sort()

beforeAll(async () => {
  savedEnv = process.env[ENV_KEY]
  process.env[ENV_KEY] = `${OWNER},${VIEWER}`
  setTestUserId(VIEWER)
  projectId = (await insertProject({ name: 'pub-share-' + RUN, slug: SLUG, createdBy: OWNER })).id
  // NON-VACUITY for the location assertion. The project is given a REAL location with a tracer in
  // its name, so the pre-2026-08-27 handler would have returned location_path = that tracer. Without
  // this the fixture's location_id is NULL, the old code would have returned location_path: null,
  // and "no location leaked" would pass for a project that simply has no location — proving nothing.
  const loc = await directSql`
    INSERT INTO locations (name, slug, level, is_active, sort_order, created_by)
    VALUES (${'LOCTRACER-' + RUN}, ${'loctracer-' + RUN}, 0, true, 999, ${OWNER})
    RETURNING id`
  locationId = loc[0].id
  await directSql`UPDATE plant_projects SET location_id = ${locationId} WHERE id = ${projectId}`
  // PUBLIC event carrying SENSITIVE columns — private_notes, flagged_as_issue. It passes the row
  // gate on purpose, so the column allowlist is the only thing standing between those values and
  // the response. This is what keeps the leak-gate non-vacuous.
  await directSql`
    INSERT INTO event_log (project_id, event_type, event_date, is_public, notes, private_notes, flagged_as_issue, severity, logged_by, created_by)
    VALUES (${projectId}, 'observation', NOW(), true, ${'PUBNOTE-' + RUN}, ${'SECRETNOTE-' + RUN}, true, 1, ${OWNER}, ${OWNER})`
  // NON-PUBLIC event. Nothing about it is sensitive by column; it exists only to prove the row gate
  // drops it. Its notes value is the tracer.
  await directSql`
    INSERT INTO event_log (project_id, event_type, event_date, is_public, notes, logged_by, created_by)
    VALUES (${projectId}, 'observation', NOW(), false, ${'HIDDENEVENT-' + RUN}, ${OWNER}, ${OWNER})`
  // Another household's project: public, live, unarchived, with a public event. Only the household predicate can
  // keep it from being served.
  foreignProjectId = (await insertProject({ name: FOREIGN_SLUG, createdBy: FOREIGN })).id
  await directSql`
    INSERT INTO event_log (project_id, event_type, event_date, is_public, notes, logged_by, created_by)
    VALUES (${foreignProjectId}, 'observation', NOW(), true, ${'FOREIGNEVENT-' + RUN}, ${FOREIGN}, ${FOREIGN})`
})

afterAll(async () => {
  if (savedEnv === undefined) delete process.env[ENV_KEY]; else process.env[ENV_KEY] = savedEnv
  await directSql`DELETE FROM event_log WHERE created_by IN (${OWNER}, ${FOREIGN})`
  await directSql`DELETE FROM plant_projects WHERE created_by IN (${OWNER}, ${FOREIGN})`
  await directSql`DELETE FROM locations WHERE created_by = ${OWNER}`
})

describe('LEAK-GATE public share — GET /api/projects/public/:slug row gate + deny-by-default column projection', () => {
  it('serves a public, non-deleted project by slug with ONLY the allowlisted top-level keys', async () => {
    const { status, body } = await callHandler(handler, { method: 'GET', path: `/api/projects/public/${SLUG}` })
    expect(status).toBe(200)
    expect(body.slug).toBe(SLUG)
    expect(Object.keys(body).sort()).toEqual(ALLOWED_TOP) // no created_by / is_public / location_id / project-id leak
  })

  it('leaks NO location — not the key, not the path, not the tracer (V4-PUBLICDISCLOSURE-001)', async () => {
    const { body } = await callHandler(handler, { method: 'GET', path: `/api/projects/public/${SLUG}` })
    // The fixture project HAS a location (see beforeAll), so the pre-removal handler would have
    // returned its full_path here. That is what makes this assertion mean something.
    for (const k of FORBIDDEN_TOP) expect(Object.keys(body)).not.toContain(k)
    expect(JSON.stringify(body)).not.toContain('LOCTRACER-' + RUN)
  })

  it('event rows expose ONLY the 5 allowlisted columns — private_notes/flagged/created_by NEVER leak', async () => {
    const { body } = await callHandler(handler, { method: 'GET', path: `/api/projects/public/${SLUG}` })
    // Non-vacuity: the sensitive-column event is public, so it MUST be present for this assertion
    // to mean anything. A zero-length events array here is a broken fixture, not a pass.
    expect(body.events.length).toBeGreaterThan(0)
    expect(JSON.stringify(body)).toContain('PUBNOTE-' + RUN)
    for (const e of body.events) {
      expect(Object.keys(e).sort()).toEqual(ALLOWED_EVENT)
    }
    const blob = JSON.stringify(body)
    expect(blob).not.toContain('SECRETNOTE-')  // private_notes value must not appear anywhere
    expect(blob).not.toContain('flagged')      // no flagged_as_issue key
    expect(blob).not.toContain('created_by')   // no ownership column
  })

  it('ROW GATE — a non-public event is not served, even on a public project', async () => {
    const { status, body } = await callHandler(handler, { method: 'GET', path: `/api/projects/public/${SLUG}` })
    expect(status).toBe(200)
    expect(JSON.stringify(body)).not.toContain('HIDDENEVENT-' + RUN)
  })

  it('ROW GATE — a non-public project → 404, then restored', async () => {
    await directSql`UPDATE plant_projects SET is_public = false WHERE id = ${projectId}`
    const { status } = await callHandler(handler, { method: 'GET', path: `/api/projects/public/${SLUG}` })
    expect(status).toBe(404)
    await directSql`UPDATE plant_projects SET is_public = true WHERE id = ${projectId}`
    const after = await callHandler(handler, { method: 'GET', path: `/api/projects/public/${SLUG}` })
    expect(after.status).toBe(200) // restore actually restored — guards against a poisoned fixture
  })

  it('non-existent slug → 404', async () => {
    const { status } = await callHandler(handler, { method: 'GET', path: `/api/projects/public/nope-${RUN}` })
    expect(status).toBe(404)
  })

  it('soft-deleted project → 404 (deleted_at gate), then restored', async () => {
    await directSql`UPDATE plant_projects SET deleted_at = NOW() WHERE id = ${projectId}`
    const { status } = await callHandler(handler, { method: 'GET', path: `/api/projects/public/${SLUG}` })
    expect(status).toBe(404)
    await directSql`UPDATE plant_projects SET deleted_at = NULL WHERE id = ${projectId}`
  })

  it('archived project → 404 (archived_at gate), then restored', async () => {
    await directSql`UPDATE plant_projects SET archived_at = NOW() WHERE id = ${projectId}`
    const { status } = await callHandler(handler, { method: 'GET', path: `/api/projects/public/${SLUG}` })
    expect(status).toBe(404)
    await directSql`UPDATE plant_projects SET archived_at = NULL WHERE id = ${projectId}`
  })
})

describe('HOUSEHOLD GATE public share (SEC-14)', () => {
  it('another household\'s public project answers the missing slug\'s exact 404', async () => {
    const [row] = await directSql`SELECT is_public, deleted_at, archived_at FROM public.container WHERE id = ${foreignProjectId}`
    expect(row, 'fixture must be refused by the household predicate alone').toEqual({ is_public: true, deleted_at: null, archived_at: null })
    const missing = await callHandler(handler, { method: 'GET', path: `/api/projects/public/nope-${RUN}` })
    const foreign = await callHandler(handler, { method: 'GET', path: `/api/projects/public/${FOREIGN_SLUG}` })
    expect(foreign.status).toBe(404)
    expect(foreign.raw).toEqual(missing.raw)
  })

  it('the same project is served to its own household, so the 404 above is the caller and not the fixture', async () => {
    setTestUserId(FOREIGN)
    try {
      const { status, body } = await callHandler(handler, { method: 'GET', path: `/api/projects/public/${FOREIGN_SLUG}` })
      expect(status).toBe(200)
      expect(JSON.stringify(body)).toContain('FOREIGNEVENT-' + RUN)
    } finally {
      setTestUserId(VIEWER)
    }
  })
})
