import { dnsName, flag, identifier, iso, list, record, requireThat, text, utc } from '../contracts/value.mjs';
import { decodeEnvelope } from '../observations/receipt.mjs';
import { usable } from '../trust/assessment.mjs';
import { binding, scopeKey } from '../trust/policy.mjs';
import { evaluateEvidence } from './readiness.mjs';
import { activePolicy } from './policy-review.mjs';

export const ENDPOINT_STATES = ['planned', 'active', 'stopped'];

const STATE_PRIORITY = [
  'unregistered',
  'stopped_but_dispatched',
  'evidence_blocked',
  'conflict',
  'not_approved',
  'missing_evidence',
  'planned_not_serving',
  'evidence_no_response',
  'evidence_clock_uncertain',
  'evidence_expired',
  'evidence_not_yet_valid',
  'evidence_stale',
];

export function endpointKey(site, service, id) {
  return `${site}/${service}/${id}`;
}

function parseRegisterRequest(raw) {
  record(raw, 'endpoint-register',
    ['id', 'operator', 'site', 'service', 'state', 'approved', 'profiles'],
    ['hostname', 'label', 'address', 'basis']);
  identifier(raw.id, 'endpoint.id');
  identifier(raw.operator, 'endpoint.operator');
  identifier(raw.site, 'endpoint.site');
  identifier(raw.service, 'endpoint.service');
  requireThat(ENDPOINT_STATES.includes(raw.state), 'invalid_choice', '接入点状态只能是 planned、active 或 stopped');
  flag(raw.approved, 'endpoint.approved');
  const profiles = list(raw.profiles, 'endpoint.profiles', (value, field) => identifier(value, field),
    { min: 1, max: 12, key: (value) => value });
  if (Object.hasOwn(raw, 'hostname')) {
    raw.hostname = dnsName(raw.hostname, 'endpoint.hostname');
  }
  for (const [key, max] of [['label', 120], ['address', 120], ['basis', 160]]) {
    if (Object.hasOwn(raw, key)) raw[key] = text(raw[key], `endpoint.${key}`, max);
  }
  return { ...raw, profiles };
}

function transitionRequest(raw, command) {
  record(raw, command, ['id', 'operator', 'site', 'service']);
  identifier(raw.id, 'endpoint.id');
  identifier(raw.operator, 'endpoint.operator');
  identifier(raw.site, 'endpoint.site');
  identifier(raw.service, 'endpoint.service');
  return raw;
}

function policyService(journal, at, siteId, serviceId) {
  const policy = activePolicy(journal, at, at);
  const site = policy.sites.get(siteId);
  requireThat(site, 'unknown_site', `政策中没有站点 ${siteId}`);
  const service = site.services.find((item) => item.id === serviceId);
  requireThat(service, 'unknown_service', `站点 ${siteId} 没有服务 ${serviceId}`);
  return { policy, site, service };
}

export function loadRegistry(journal, known) {
  const registry = new Map();
  for (const event of journal.events('endpoint', undefined, known, 0, 5000)) {
    const registration = event.body.registration;
    registry.set(registration.key, {
      key: registration.key,
      registration,
      state: registration.state,
      registerSeq: event.seq,
      registeredAt: iso(event.at),
      stateEvents: [],
    });
  }
  for (const event of journal.events('endpoint-state', undefined, known, 0, 5000)) {
    const entry = registry.get(event.subject);
    if (entry) {
      entry.state = event.body.to;
      entry.stateEvents.push({
        seq: event.seq, at: iso(event.at), action: event.body.action,
        from: event.body.from, to: event.body.to,
      });
    }
  }
  return registry;
}

export function sameEndpointAssociations(journal, id, known, excludeKey = null) {
  const registry = loadRegistry(journal, known);
  return [...registry.values()]
    .filter((entry) => entry.registration.id === id && entry.key !== excludeKey)
    .map((entry) => ({
      site: entry.registration.site,
      service: entry.registration.service,
      key: entry.key,
      state: entry.state,
      approved: entry.registration.approved,
    }))
    .sort((left, right) => left.key.localeCompare(right.key));
}

export function resolveRoute(journal, site, service, reference, known) {
  const subject = `${site}/${service}`;
  const events = journal.events('route', subject, known, 0, 1000);
  const applicable = events.filter((event) => utc(event.body.request.effectiveAt) <= reference);
  if (!applicable.length) return null;
  return applicable
    .sort((left, right) => utc(left.body.request.effectiveAt) - utc(right.body.request.effectiveAt)
      || left.seq - right.seq)
    .at(-1);
}

export function registerEndpoint(journal, rawRequest, at) {
  const request = parseRegisterRequest(rawRequest);
  const { policy, service } = policyService(journal, at, request.site, request.service);
  for (const profile of request.profiles) {
    requireThat(service.profiles.includes(profile), 'unknown_profile',
      `服务 ${request.service} 没有登记终端组 ${profile}`);
  }
  if (Object.hasOwn(request, 'hostname')) {
    requireThat(request.hostname === service.hostname, 'endpoint_hostname_mismatch',
      '接入点主机名必须与该服务已登记的实际 TLS 主机名一致');
  }
  const key = endpointKey(request.site, request.service, request.id);
  requireThat(!journal.latest('endpoint', key, at), 'endpoint_exists',
    '该场站已登记同一接入点；状态变化请使用启用或停用');
  const registration = { ...request, key, hostname: request.hostname ?? service.hostname };
  const event = journal.append('endpoint', key, at, { request: rawRequest, registration });
  return {
    sequence: event.seq, key, id: request.id, site: request.site, service: request.service,
    state: registration.state, approved: registration.approved, policy: policy.id,
  };
}

function currentEntry(journal, request, at) {
  const key = endpointKey(request.site, request.service, request.id);
  const registered = journal.latest('endpoint', key, at);
  requireThat(registered, 'unknown_endpoint', '没有找到该场站的接入点登记');
  const stateEvent = journal.latest('endpoint-state', key, at);
  const state = stateEvent?.body.to ?? registered.body.registration.state;
  return { key, registration: registered.body.registration, state };
}

function endpointBatch(journal, scope, endpointId, policyId, reference, known) {
  const events = journal.events('observation', scopeKey(scope), known, 0, 5000);
  const matched = [];
  for (const event of events) {
    if (event.body.policyId !== policyId) continue;
    const receipt = decodeEnvelope(event.body.receipt);
    if (receipt.body.endpoint !== endpointId) continue;
    if (receipt.capturedAt > reference) continue;
    matched.push({ sequence: event.seq, recordedAt: iso(event.at), receipt, capturedAt: receipt.capturedAt });
  }
  if (!matched.length) return [];
  const latestCapture = Math.max(...matched.map((item) => item.capturedAt));
  return matched.filter((item) => item.capturedAt === latestCapture);
}

export function latestEndpointVerdict(journal, policy, scope, endpointId, reference, known) {
  const target = binding(policy, scope);
  requireThat(target, 'unknown_scope', '此时政策未登记该站点、服务与终端组');
  const records = endpointBatch(journal, scope, endpointId, policy.id, reference, known);
  if (!records.length) return null;
  const base = { scope, policy: policy.id, at: iso(reference), knownAt: iso(known) };
  return evaluateEvidence(target, records, base, reference);
}

export function activateEndpoint(journal, rawRequest, at) {
  const request = transitionRequest(rawRequest, 'endpoint-activate');
  const { policy } = policyService(journal, at, request.site, request.service);
  const entry = currentEntry(journal, request, at);
  requireThat(entry.state === 'planned', 'invalid_endpoint_state', '只有计划（planned）状态的接入点可以启用');
  requireThat(entry.registration.approved === true, 'endpoint_not_approved',
    '接入点缺少当前获准记录，不能启用');
  for (const profile of entry.registration.profiles) {
    const scope = { site: request.site, service: request.service, profile };
    const verdict = latestEndpointVerdict(journal, policy, scope, request.id, at, at);
    requireThat(verdict && usable(verdict.kind), 'endpoint_evidence_required',
      `启用接入点 ${request.id} 前，终端组 ${profile} 必须有该点名下的现行可用握手证据`);
  }
  const crossSite = sameEndpointAssociations(journal, request.id, at, entry.key);
  const event = journal.append('endpoint-state', entry.key, at, {
    request: rawRequest, action: 'activate', from: 'planned', to: 'active', crossSite,
  });
  return { sequence: event.seq, key: entry.key, id: request.id, site: request.site,
    service: request.service, state: 'active', crossSite };
}

export function stopEndpoint(journal, rawRequest, at) {
  const request = transitionRequest(rawRequest, 'endpoint-stop');
  policyService(journal, at, request.site, request.service);
  const entry = currentEntry(journal, request, at);
  requireThat(entry.state === 'active', 'invalid_endpoint_state', '只有正在送流（active）的接入点可以停用');
  const routeEvent = resolveRoute(journal, request.site, request.service, at, at);
  if (routeEvent) {
    const stillDispatched = routeEvent.body.request.assignments
      .filter((assignment) => entry.registration.profiles.includes(assignment.profile))
      .filter((assignment) => assignment.endpoints.includes(request.id))
      .map((assignment) => assignment.profile);
    requireThat(!stillDispatched.length, 'endpoint_still_dispatched',
      `路由分派说明 ${routeEvent.body.request.id} 仍把终端组分派给 ${request.id}（${stillDispatched.join(', ')}），请先发布停止送流的分派说明`);
  }
  const crossSite = sameEndpointAssociations(journal, request.id, at, entry.key);
  const event = journal.append('endpoint-state', entry.key, at, {
    request: rawRequest, action: 'stop', from: 'active', to: 'stopped', crossSite,
  });
  return {
    sequence: event.seq, key: entry.key, id: request.id, site: request.site,
    service: request.service, state: 'stopped', trafficStopped: true,
    route: routeEvent?.body.request.id ?? null, crossSite,
  };
}

function parseAssignment(raw, label) {
  record(raw, label, ['profile', 'endpoints']);
  identifier(raw.profile, `${label}.profile`);
  list(raw.endpoints, `${label}.endpoints`, (value, field) => identifier(value, field),
    { min: 1, max: 16, key: (value) => value });
  return raw;
}

export function registerRoute(journal, rawRequest, at) {
  record(rawRequest, 'routing-register',
    ['id', 'operator', 'effectiveAt', 'site', 'service', 'assignments'], ['note']);
  identifier(rawRequest.id, 'route.id');
  identifier(rawRequest.operator, 'route.operator');
  identifier(rawRequest.site, 'route.site');
  identifier(rawRequest.service, 'route.service');
  const effectiveAt = utc(rawRequest.effectiveAt, 'route.effectiveAt');
  if (Object.hasOwn(rawRequest, 'note')) text(rawRequest.note, 'route.note', 240);
  const { service } = policyService(journal, at, rawRequest.site, rawRequest.service);
  const assignments = list(rawRequest.assignments, 'route.assignments', parseAssignment,
    { min: 1, max: 12, key: (assignment) => assignment.profile });
  for (const assignment of assignments) {
    requireThat(service.profiles.includes(assignment.profile), 'unknown_profile',
      `路由引用了服务未登记的终端组 ${assignment.profile}`);
  }
  requireThat(effectiveAt <= at, 'future_route', '路由分派说明的生效时间不能晚于办理时间');
  const routeExists = journal.events('route', undefined, at, 0, 5000)
    .some((event) => event.body.request.id === rawRequest.id);
  requireThat(!routeExists, 'route_exists', '路由分派说明编号已使用');
  const event = journal.append('route', `${rawRequest.site}/${rawRequest.service}`, at, { request: rawRequest });
  return {
    sequence: event.seq, id: rawRequest.id, site: rawRequest.site, service: rawRequest.service,
    effectiveAt: rawRequest.effectiveAt, assignments,
  };
}

function dispatchInfo(journal, site, service, id, profiles, reference, known, cache) {
  const cacheKey = `${site}/${service}`;
  if (!cache.has(cacheKey)) cache.set(cacheKey, resolveRoute(journal, site, service, reference, known));
  const routeEvent = cache.get(cacheKey);
  if (!routeEvent) return { routeId: null, dispatchedProfiles: [] };
  const dispatchedProfiles = routeEvent.body.request.assignments
    .filter((assignment) => profiles.includes(assignment.profile) && assignment.endpoints.includes(id))
    .map((assignment) => assignment.profile);
  return { routeId: routeEvent.body.request.id, dispatchedProfiles };
}

export function listEndpoints(journal, raw, reference, known) {
  record(raw, 'endpoint-list', [], ['site', 'service', 'endpoint']);
  for (const key of ['site', 'service', 'endpoint']) {
    if (Object.hasOwn(raw, key)) identifier(raw[key], `endpoint-list.${key}`);
  }
  const registry = loadRegistry(journal, known);
  const routeCache = new Map();
  const registrations = [...registry.values()]
    .filter((entry) => !raw.site || entry.registration.site === raw.site)
    .filter((entry) => !raw.service || entry.registration.service === raw.service)
    .filter((entry) => !raw.endpoint || entry.registration.id === raw.endpoint)
    .map((entry) => {
      const dispatch = dispatchInfo(journal, entry.registration.site, entry.registration.service,
        entry.registration.id, entry.registration.profiles, reference, known, routeCache);
      const lastState = entry.stateEvents.at(-1);
      return {
        key: entry.key,
        id: entry.registration.id,
        site: entry.registration.site,
        service: entry.registration.service,
        hostname: entry.registration.hostname,
        address: entry.registration.address ?? null,
        label: entry.registration.label ?? null,
        basis: entry.registration.basis ?? null,
        profiles: entry.registration.profiles,
        state: entry.state,
        approved: entry.registration.approved,
        registeredAt: entry.registeredAt,
        stateUpdatedAt: lastState ? lastState.at : entry.registeredAt,
        currentRoute: dispatch.routeId,
        dispatchedProfiles: dispatch.dispatchedProfiles,
      };
    })
    .sort((left, right) => left.key.localeCompare(right.key));
  const byEndpoint = new Map();
  for (const row of registrations) {
    const group = byEndpoint.get(row.id) ?? [];
    group.push({ site: row.site, service: row.service, key: row.key, state: row.state, approved: row.approved });
    byEndpoint.set(row.id, group);
  }
  const shared = [...byEndpoint.entries()]
    .filter(([, associations]) => associations.length > 1)
    .map(([id, associations]) => ({ id, associations: associations.sort((a, b) => a.key.localeCompare(b.key)) }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return { reference: iso(reference), knownAt: iso(known), registrations, shared };
}

function assessRow(journal, policy, scope, endpointId, registry, reference, known, routeSource, routeId) {
  const key = endpointKey(scope.site, scope.service, endpointId);
  const entry = registry.get(key);
  if (!entry) {
    return {
      endpoint: endpointId, registered: false, state: null, approved: null,
      covered: false, status: 'unregistered', reasons: ['endpoint_not_registered'],
      routeSource, routeId, evidence: null,
    };
  }
  const { registration, state } = entry;
  const records = endpointBatch(journal, scope, endpointId, policy.id, reference, known);
  let verdict = null;
  if (records.length) {
    const target = binding(policy, scope);
    verdict = evaluateEvidence(target, records,
      { scope, policy: policy.id, at: iso(reference), knownAt: iso(known) }, reference);
  }
  const reasons = [];
  if (state === 'planned') reasons.push('endpoint_planned');
  if (state === 'stopped') reasons.push('endpoint_stopped');
  if (registration.approved !== true) reasons.push('endpoint_not_approved');
  if (!records.length) reasons.push('no_endpoint_evidence');
  else if (verdict.kind === 'blocked') reasons.push(...(verdict.reasons ?? []));
  else if (verdict.kind === 'conflict') reasons.push('evidence_conflict');
  else if (!usable(verdict.kind)) reasons.push(`evidence_${verdict.kind}`);
  if (routeSource === 'routing' && state === 'stopped') reasons.push('stopped_endpoint_still_in_dispatch');

  const covered = state === 'active' && registration.approved === true
    && records.length > 0 && usable(verdict.kind);

  let status;
  if (covered) status = verdict.kind;
  else if (routeSource === 'routing' && state === 'stopped') status = 'stopped_but_dispatched';
  else if (registration.approved !== true) status = 'not_approved';
  else if (!records.length) status = 'missing_evidence';
  else if (state === 'planned') status = 'planned_not_serving';
  else if (verdict.kind === 'blocked') status = 'evidence_blocked';
  else if (verdict.kind === 'conflict') status = 'conflict';
  else status = `evidence_${verdict.kind}`;

  return {
    endpoint: endpointId,
    registered: true,
    state,
    approved: registration.approved,
    basis: registration.basis ?? null,
    hostname: registration.hostname,
    address: registration.address ?? null,
    label: registration.label ?? null,
    profiles: registration.profiles,
    covered,
    status,
    reasons: [...new Set(reasons)],
    routeSource,
    routeId,
    evidence: records.length ? {
      kind: verdict.kind,
      evidenceIds: verdict.evidenceIds,
      capturedAt: verdict.capturedAt,
      leaf: verdict.leaf ?? null,
      anchor: verdict.anchor ?? null,
      usableUntil: verdict.usableUntil ?? null,
      reasons: verdict.reasons ?? null,
    } : null,
  };
}

export function evaluateScopeCoverage(journal, policy, scope, reference, known, registry = loadRegistry(journal, known)) {
  const target = binding(policy, scope);
  requireThat(target, 'unknown_scope', '此时政策未登记该站点、服务与终端组');
  const routeEvent = resolveRoute(journal, scope.site, scope.service, reference, known);
  const assignment = routeEvent?.body.request.assignments
    .find((item) => item.profile === scope.profile) ?? null;
  let expected;
  let route;
  let routeSource;
  if (assignment) {
    expected = assignment.endpoints;
    routeSource = 'routing';
    route = { id: routeEvent.body.request.id, effectiveAt: routeEvent.body.request.effectiveAt };
  } else {
    expected = [...registry.values()]
      .filter((entry) => entry.registration.site === scope.site
        && entry.registration.service === scope.service
        && entry.registration.profiles.includes(scope.profile)
        && entry.state === 'active')
      .map((entry) => entry.registration.id)
      .sort();
    routeSource = 'registrations';
    route = null;
  }
  const rows = expected.map((endpointId) => assessRow(
    journal, policy, scope, endpointId, registry, reference, known, routeSource, route?.id ?? null));

  const scopeEvents = journal.events('observation', scopeKey(scope), known, 0, 5000);
  let attributed = 0;
  let unattributed = 0;
  for (const event of scopeEvents) {
    if (event.body.policyId !== policy.id) continue;
    const receipt = decodeEnvelope(event.body.receipt);
    if (receipt.capturedAt > reference) continue;
    if (Object.hasOwn(receipt.body, 'endpoint')) attributed += 1;
    else unattributed += 1;
  }

  const ready = rows.length > 0 && rows.every((row) => row.covered);
  const kind = ready ? 'ready'
    : (STATE_PRIORITY.find((code) => rows.some((row) => row.status === code)) ?? 'not_ready');
  return {
    scope,
    policy: policy.id,
    reference: iso(reference),
    knownAt: iso(known),
    routing: route ? { source: 'routing', ...route } : { source: 'registrations' },
    endpoints: rows,
    ready,
    kind,
    missingEndpoints: rows.filter((row) => !row.covered)
      .map((row) => ({ endpoint: row.endpoint, status: row.status, reasons: row.reasons })),
    evidenceAttribution: { attributed, unattributed },
  };
}

export function endpointCoverage(journal, policy, raw, reference, known) {
  record(raw, 'endpoint-coverage', ['site'], ['service', 'profile']);
  identifier(raw.site, 'coverage.site');
  const site = policy.sites.get(raw.site);
  requireThat(site, 'unknown_site', `政策中没有站点 ${raw.site}`);
  let scopes;
  if (Object.hasOwn(raw, 'profile')) {
    identifier(raw.profile, 'coverage.profile');
    requireThat(Object.hasOwn(raw, 'service'), 'missing_field', '按终端组核对时必须给出 service');
    identifier(raw.service, 'coverage.service');
    const service = site.services.find((item) => item.id === raw.service);
    requireThat(service, 'unknown_service', `站点 ${raw.site} 没有服务 ${raw.service}`);
    requireThat(service.profiles.includes(raw.profile), 'unknown_profile',
      `服务 ${raw.service} 没有登记终端组 ${raw.profile}`);
    scopes = [{ site: raw.site, service: raw.service, profile: raw.profile }];
  } else if (Object.hasOwn(raw, 'service')) {
    identifier(raw.service, 'coverage.service');
    const service = site.services.find((item) => item.id === raw.service);
    requireThat(service, 'unknown_service', `站点 ${raw.site} 没有服务 ${raw.service}`);
    scopes = service.profiles.map((profile) => ({ site: raw.site, service: service.id, profile }));
  } else {
    scopes = site.services.flatMap((service) =>
      service.profiles.map((profile) => ({ site: raw.site, service: service.id, profile })));
  }
  const registry = loadRegistry(journal, known);
  return {
    site: raw.site,
    reference: iso(reference),
    knownAt: iso(known),
    policy: policy.id,
    scopes: scopes.map((scope) => evaluateScopeCoverage(journal, policy, scope, reference, known, registry)),
  };
}

export function endpointCoverageForScope(journal, policy, scope, reference, known) {
  if (!endpointMaterialPresent(journal, scope.site, scope.service, known)) return null;
  const report = endpointCoverage(journal, policy,
    { site: scope.site, service: scope.service, profile: scope.profile }, reference, known);
  return report.scopes[0];
}

export function endpointMaterialPresent(journal, site, service, known) {
  if (journal.events('route', `${site}/${service}`, known, 0, 1).length) return true;
  return journal.events('endpoint', undefined, known, 0, 5000)
    .some((event) => event.body.registration.site === site && event.body.registration.service === service);
}

export function endpointEvidenceTrail(journal, raw, reference, known) {
  record(raw, 'endpoint-evidence', ['id', 'site', 'service']);
  identifier(raw.id, 'endpoint-evidence.id');
  identifier(raw.site, 'endpoint-evidence.site');
  identifier(raw.service, 'endpoint-evidence.service');
  const entry = loadRegistry(journal, known).get(endpointKey(raw.site, raw.service, raw.id));
  requireThat(entry, 'unknown_endpoint', '没有找到该场站的接入点登记');
  const trail = [];
  for (const profile of entry.registration.profiles) {
    const scope = { site: raw.site, service: raw.service, profile };
    for (const event of journal.events('observation', scopeKey(scope), known, 0, 5000)) {
      if (event.body.capturedAt > reference) continue;
      const identity = event.body.identity;
      if (identity.endpoint !== raw.id) continue;
      trail.push({
        sequence: event.seq,
        observation: identity.id,
        observer: identity.observer,
        profile,
        capturedAt: iso(event.body.capturedAt),
        recordedAt: iso(event.at),
        policy: event.body.policyId,
        verdict: event.body.summary.verdict,
      });
    }
  }
  trail.sort((left, right) => left.sequence - right.sequence);
  return {
    endpoint: raw.id, site: raw.site, service: raw.service,
    state: entry.state, approved: entry.registration.approved,
    reference: iso(reference), knownAt: iso(known), evidence: trail,
  };
}
