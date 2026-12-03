import assert from 'node:assert/strict';
import test from 'node:test';
import { TerminalTrust } from '../src/application.mjs';
import { anchors, at, observation, policy, reply, scopes, signer, time } from '../examples/lab.mjs';
import { createQ008Scenario } from '../examples/q008-lab.mjs';

function fixture(t) {
  const app = new TerminalTrust(':memory:');
  t.after(() => app.close());
  const west = signer();
  const east = signer();
  const initial = policy(west, east);
  const run = (command, request, minute = 5) => app.execute(command, request, at(minute));
  const ingest = (body, minute, actor = west) => run('ingest', actor.envelope(body), minute);
  run('initialize', initial, 0);
  return { app, run, ingest, west, east, initial };
}

const westEndpoint = (overrides = {}) => ({
  id: 'ep-a', operator: 'ops-west', site: 'market-west', service: 'appointments',
  hostname: 'slots.west.example', state: 'active', approved: true, profiles: ['current'],
  ...overrides,
});

const routeWith = (id, endpoints, minute = 2, profile = 'current', site = 'market-west') => ({
  id, operator: 'dispatch', effectiveAt: time(minute), site, service: 'appointments',
  assignments: [{ profile, endpoints }],
});

test('endpoint registration validates states, references and duplicates', (t) => {
  const { run } = fixture(t);
  assert.throws(() => run('endpoint-register', westEndpoint({ state: 'draining' }), 1),
    { code: 'invalid_choice' });
  assert.throws(() => run('endpoint-register', westEndpoint({ site: 'market-nowhere' }), 1),
    { code: 'unknown_site' });
  assert.throws(() => run('endpoint-register', westEndpoint({ service: 'booking' }), 1),
    { code: 'unknown_service' });
  assert.throws(() => run('endpoint-register', westEndpoint({ profiles: ['ghost-group'] }), 1),
    { code: 'unknown_profile' });
  assert.throws(() => run('endpoint-register', westEndpoint({ hostname: 'other.example' }), 1),
    { code: 'endpoint_hostname_mismatch' });
  const registered = run('endpoint-register', westEndpoint(), 1);
  assert.equal(registered.state, 'active');
  assert.throws(() => run('endpoint-register', westEndpoint(), 2), { code: 'endpoint_exists' });
  assert.throws(() => run('routing-register', routeWith('r-bad-profile', ['ep-a'], 2, 'ghost'), 2),
    { code: 'unknown_profile' });
  run('routing-register', routeWith('r1', ['ep-a'], 2), 2);
  assert.throws(() => run('routing-register', routeWith('r1', ['ep-a'], 3), 3),
    { code: 'route_exists' });
  const aliased = run('route-register', routeWith('r-alias', ['ep-a'], 3), 3);
  assert.equal(aliased.id, 'r-alias');
});

test('signed observations must attribute to a registered endpoint serving the scope group', (t) => {
  const { run, ingest, west } = fixture(t);
  run('endpoint-register', westEndpoint(), 1);
  run('endpoint-register', westEndpoint({ id: 'ep-legacy', state: 'active', profiles: ['older'] }), 1);
  run('routing-register', routeWith('r1', ['ep-a']), 2);

  const good = observation('ep-hs', 3, { endpoint: 'ep-a' });
  const received = ingest(good, 3);
  assert.equal(received.verdict.kind, 'safe');
  assert.equal(received.endpoint, 'ep-a');

  const ghost = observation('ep-ghost-hs', 3, { endpoint: 'ep-ghost' });
  assert.throws(() => ingest(ghost, 4), { code: 'unknown_endpoint' });

  const wrongGroup = observation('ep-wrong-group', 3, { endpoint: 'ep-legacy' });
  assert.throws(() => ingest(wrongGroup, 4), { code: 'endpoint_scope_mismatch' });

  // The endpoint discriminator is covered by the Ed25519 signature: take a
  // fresh signed envelope and change the endpoint after signing (new id so the
  // duplicate-observation path is not involved).
  const tampered = west.envelope(observation('ep-tamper', 3, { endpoint: 'ep-a' }));
  tampered.body.endpoint = 'ep-ghost';
  assert.throws(() => run('ingest', tampered, 5), { code: 'invalid_signature' });
});

test('coverage requires every routed endpoint to carry its own usable evidence', (t) => {
  const { run, ingest } = fixture(t);
  // Two points share slots.west.example: ep-old runs the legacy-root config and
  // is not currently approved; ep-new runs the current chain.
  run('endpoint-register', westEndpoint({ id: 'ep-old', approved: false, basis: 'past-approval' }), 1);
  run('endpoint-register', westEndpoint({ id: 'ep-new', state: 'planned', approved: true }), 1);
  run('routing-register', routeWith('r-mix', ['ep-old', 'ep-new'], 2), 2);

  const oldBody = observation('old-point-hs', 4, {
    endpoint: 'ep-old',
    reply: reply('leaf-old', { anchor: anchors.legacy, tlsVersion: 'TLSv1.2' }),
  });
  ingest(oldBody, 4);
  ingest(observation('new-point-hs', 6, { endpoint: 'ep-new' }), 6);

  // Enable the planned new point only after its own usable evidence is on file.
  run('endpoint-activate',
    { id: 'ep-new', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 7);

  const report = run('endpoint-coverage',
    { site: 'market-west', service: 'appointments', profile: 'current' }, 8);
  const scope = report.scopes[0];
  assert.equal(scope.ready, false);
  assert.equal(scope.kind, 'not_approved');
  const oldRow = scope.endpoints.find((row) => row.endpoint === 'ep-old');
  const newRow = scope.endpoints.find((row) => row.endpoint === 'ep-new');
  assert.equal(oldRow.covered, false);
  assert.equal(oldRow.status, 'not_approved');
  assert.ok(oldRow.reasons.includes('endpoint_not_approved'));
  assert.ok(oldRow.reasons.includes('anchor_not_allowed'));
  assert.deepEqual(oldRow.evidence.evidenceIds, ['old-point-hs']);
  assert.equal(newRow.covered, true);
  assert.equal(newRow.evidence.kind, 'safe');
  assert.deepEqual(newRow.evidence.evidenceIds, ['new-point-hs']);
  assert.equal(scope.evidenceAttribution.attributed, 2);
  assert.equal(scope.evidenceAttribution.unattributed, 0);

  // The legacy single-scope view sees only the newest capture (new point) and
  // says safe; the attached per-endpoint verdict keeps the group gated.
  const readiness = run('readiness', { scope: scopes.current }, 8);
  assert.equal(readiness.kind, 'safe');
  assert.deepEqual(readiness.evidenceIds, ['new-point-hs']);
  assert.equal(readiness.endpointCoverage.ready, false);

  // Alias command names reach the same projection.
  const alias = run('endpoint-readiness',
    { site: 'market-west', service: 'appointments', profile: 'current' }, 8);
  assert.equal(alias.scopes[0].ready, false);
});

test('activation is gated on current approval and the endpoint own usable evidence', (t) => {
  const { run, ingest } = fixture(t);
  run('endpoint-register', westEndpoint({ id: 'ep-ready', state: 'planned', approved: true }), 1);
  run('endpoint-register', westEndpoint({ id: 'ep-unapproved', state: 'planned', approved: false }), 1);
  run('endpoint-register', westEndpoint({ id: 'ep-noproof', state: 'planned', approved: true }), 1);

  assert.throws(() => run('endpoint-activate',
    { id: 'ep-missing', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 2),
    { code: 'unknown_endpoint' });
  assert.throws(() => run('endpoint-activate',
    { id: 'ep-unapproved', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 2),
    { code: 'endpoint_not_approved' });
  assert.throws(() => run('endpoint-activate',
    { id: 'ep-noproof', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 2),
    { code: 'endpoint_evidence_required' });

  ingest(observation('proof-for-ready', 3, { endpoint: 'ep-ready' }), 3);
  const activated = run('endpoint-activate',
    { id: 'ep-ready', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 4);
  assert.equal(activated.state, 'active');
  assert.throws(() => run('endpoint-activate',
    { id: 'ep-ready', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 5),
    { code: 'invalid_endpoint_state' });
});

test('stopping a point requires routing removal and stays site-scoped across stations', (t) => {
  const { run } = fixture(t);
  // Same endpoint identity registered at west and east; east keeps serving.
  run('endpoint-register', westEndpoint({ id: 'ep-shared' }), 1);
  run('endpoint-register', westEndpoint({
    id: 'ep-shared', operator: 'ops-east', site: 'market-east',
    hostname: 'slots.east.example',
  }), 1);
  run('routing-register', routeWith('r-west', ['ep-shared']), 2);
  run('routing-register', routeWith('r-east', ['ep-shared'], 2, 'current', 'market-east'), 2);

  // Routing still dispatches the point: stop is refused.
  assert.throws(() => run('endpoint-stop',
    { id: 'ep-shared', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 3),
    { code: 'endpoint_still_dispatched' });

  // Publish the drain dispatch at west only, then stop the west registration.
  run('routing-register', routeWith('r-west-drained', ['ep-new-only'], 4), 4);
  const stopped = run('endpoint-stop',
    { id: 'ep-shared', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 5);
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.route, 'r-west-drained');
  assert.deepEqual(stopped.crossSite, [{
    site: 'market-east', service: 'appointments', key: 'market-east/appointments/ep-shared',
    state: 'active', approved: true,
  }]);

  const listed = run('endpoints', { endpoint: 'ep-shared' }, 6);
  const west = listed.registrations.find((row) => row.site === 'market-west');
  const east = listed.registrations.find((row) => row.site === 'market-east');
  assert.equal(west.state, 'stopped');
  assert.equal(east.state, 'active');
  assert.equal(east.currentRoute, 'r-east');
  assert.deepEqual(listed.shared[0].associations.map((item) => [item.site, item.state]),
    [['market-east', 'active'], ['market-west', 'stopped']]);

  // West coverage now follows the new routing set; the stopped shared point is
  // no longer expected, while east coverage still includes it.
  const westCoverage = run('endpoint-coverage',
    { site: 'market-west', service: 'appointments', profile: 'current' }, 6);
  assert.deepEqual(westCoverage.scopes[0].endpoints.map((row) => row.endpoint), ['ep-new-only']);
  assert.equal(westCoverage.scopes[0].endpoints[0].status, 'unregistered');
  const eastCoverage = run('endpoint-coverage', { site: 'market-east' }, 6);
  assert.equal(eastCoverage.scopes[0].endpoints[0].endpoint, 'ep-shared');
});

test('deployments without endpoint material keep the original readiness shape', (t) => {
  const { run, ingest } = fixture(t);
  ingest(observation('plain', 2), 2);
  const ready = run('readiness', { scope: scopes.current }, 3);
  assert.equal(ready.kind, 'safe');
  assert.equal(Object.hasOwn(ready, 'endpointCoverage'), false);
  const list = run('endpoint-list', {}, 3);
  assert.deepEqual(list.registrations, []);
});

test('the q008 synthetic rollout diagnoses the missing south point and replays all events', (t) => {
  const app = new TerminalTrust(':memory:');
  t.after(() => app.close());
  const s = createQ008Scenario();
  const run = (command, request, minute) => app.execute(command, request, s.qAt(minute));

  run('initialize', s.policy, 0);
  for (const item of s.registrations) run('endpoint-register', item.request, 1);
  for (const route of s.routes.slice(0, 3)) run('routing-register', route.request, route.callMinute);

  const byId = Object.fromEntries(s.observations.map((item) => [item.body.id, item]));
  run('ingest', byId['q008-west-old-hs'].envelope, 4);
  run('finding-open', {
    id: 'q008-finding-west-old', operator: 'duty-west', owner: 'net-west',
    scope: { site: 'market-west', service: 'appointments', profile: 'current' },
  }, 5);
  run('ingest', byId['q008-west-new-hs'].envelope, 6);
  run('endpoint-activate',
    { id: 'ep-west-new', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 7);

  const atCutover = run('endpoint-coverage',
    { site: 'market-west', service: 'appointments', profile: 'current' }, 8);
  assert.equal(atCutover.scopes[0].ready, false);

  run('ingest', byId['q008-north-shared-hs'].envelope, 9);
  run('ingest', byId['q008-south-old-hs'].envelope, 9);

  const south = run('endpoint-coverage', { site: 'market-south' }, 10);
  assert.deepEqual(south.scopes[0].missingEndpoints.map((item) => item.endpoint), ['ep-south-new']);
  const north = run('endpoint-coverage', { site: 'market-north' }, 10);
  assert.equal(north.scopes[0].ready, true);

  run('routing-register', s.routes[3].request, 11);
  const stopped = run('endpoint-stop',
    { id: 'ep-shared-01', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 12);
  assert.equal(stopped.crossSite[0].site, 'market-north');

  const after = run('endpoint-coverage',
    { site: 'market-west', service: 'appointments', profile: 'current' }, 13);
  assert.equal(after.scopes[0].ready, true);

  run('finding-resolve', {
    id: 'q008-finding-west-old', operator: 'net-west', decision: 'recovered',
    reason: '路由移除旧点并完成本站停用；新点安全证据到位',
  }, 15);

  const audit = run('audit', { limit: 200 }, 16);
  const kinds = new Set(audit.items.map((item) => item.kind));
  for (const kind of ['endpoint', 'endpoint-state', 'route']) assert.ok(kinds.has(kind));
  const verified = run('verify', {}, 16);
  // 1 policy + 5 endpoint registers + 4 routes + 4 observations +
  // 1 finding + 1 finding-close + 1 activate + 1 stop = 18 journal events.
  assert.equal(verified.sequence, audit.head.sequence);
  assert.equal(verified.sequence, 18);
});
