import { day, iso, requireThat } from '../contracts/value.mjs';
import { scopeKey } from '../trust/policy.mjs';
import { classify } from '../trust/assessment.mjs';
import { authenticate, decodeEnvelope, observationIdentity } from './receipt.mjs';

export function registerObservation(journal, policyAt, request, at) {
  const receipt = decodeEnvelope(request);
  const previous = journal.observation(receipt.body.id);
  if (previous) {
    requireThat(previous.body.identity.digest === receipt.digest,
      'observation_conflict', '观察编号已经绑定不同的来件');
    return { duplicate: true, sequence: previous.seq, ...previous.body.summary };
  }
  requireThat(receipt.capturedAt <= at, 'future_observation', '采集时间晚于登记时间');
  requireThat(at - receipt.capturedAt <= 30 * day, 'observation_too_old', '来件超过三十日归档窗口');
  const policy = policyAt(receipt.capturedAt, at);
  const target = authenticate(receipt, policy);
  if (receipt.body.endpoint) {
    // The endpoint discriminator must name a registered access point at this
    // station/service and be one the point is registered to serve; otherwise
    // the evidence cannot be attributed to any actual access point.
    const key = `${receipt.body.scope.site}/${receipt.body.scope.service}/${receipt.body.endpoint}`;
    const registered = journal.latest('endpoint', key, at)?.body.registration ?? null;
    requireThat(registered, 'unknown_endpoint', '观察声明的接入点未在该场站登记');
    requireThat(registered.profiles.includes(receipt.body.scope.profile), 'endpoint_scope_mismatch',
      '该接入点未登记服务此终端组');
  }
  const verdict = classify(receipt, target, receipt.capturedAt);
  const identity = observationIdentity(receipt);
  const summary = {
    ...identity,
    policy: policy.id,
    recordedAt: iso(at),
    verdict,
  };
  const event = journal.append('observation', scopeKey(receipt.body.scope), at, {
    receipt: receipt.raw,
    capturedAt: receipt.capturedAt,
    policyId: policy.id,
    identity,
    summary,
  });
  return { duplicate: false, sequence: event.seq, ...summary };
}

export function showObservation(journal, id) {
  const event = journal.observation(id);
  requireThat(event, 'unknown_observation', '没有找到观察记录');
  return { sequence: event.seq, ...event.body.summary };
}

export function selectedEvidence(journal, scope, policyId, instant, known = instant) {
  const records = journal.observationCandidates(scopeKey(scope), instant, known, policyId);
  return records.map((event) => ({
    sequence: event.seq,
    recordedAt: iso(event.at),
    receipt: decodeEnvelope(event.body.receipt),
  }));
}
