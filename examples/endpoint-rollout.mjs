import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createQ008Scenario, oldWestLeaf } from './q008-lab.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const materialRoot = join(root, 'materials', 'q008');
const inputRoot = join(materialRoot, 'inputs');
const stateRoot = join(materialRoot, 'state');
const resultRoot = join(materialRoot, 'result');
const database = join(stateRoot, 'q008.sqlite');
const cli = join(root, 'bin', 'trust.mjs');

rmSync(stateRoot, { recursive: true, force: true });
mkdirSync(stateRoot, { recursive: true });
mkdirSync(inputRoot, { recursive: true });
mkdirSync(join(inputRoot, 'endpoints'), { recursive: true });
mkdirSync(join(inputRoot, 'routes'), { recursive: true });
mkdirSync(join(inputRoot, 'observations'), { recursive: true });
mkdirSync(resultRoot, { recursive: true });

const scenario = createQ008Scenario();
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8');

// ---- 落盘合成材料（路由分派说明、登记请求、签署握手观察） ----
writeJson(join(inputRoot, 'policy.json'), scenario.policy);
for (const item of scenario.registrations) {
  writeJson(join(inputRoot, 'endpoints', item.file), item.request);
}
for (const item of scenario.routes) {
  writeJson(join(inputRoot, 'routes', item.file), item.request);
}
for (const item of scenario.observations) {
  writeJson(join(inputRoot, 'observations', item.file), item.envelope);
}
writeJson(join(inputRoot, 'scenario-plan.json'), {
  task: 'pq-20261203-005-q008',
  baseTime: scenario.qTime(0),
  story: '同一主机名 slots.*.example 下旧/新两处接入点替换；终端按合成路由分派可能落到任一点；证据按 endpoint 归因。',
  timeline: [
    'm0 initialize 三站三采集方与 current/legacy-access 两组政策',
    'm1 登记 5 个场站接入点（旧共享点 west 未获准、新点 west-new 计划、同 id 北站在用、南站两点）',
    'm2-m3 发布 west/north/south 路由分派说明',
    'm4 登记旧点 ep-shared-01@west 的旧根握手（链合法但不满足 current 政策）',
    'm5 登记 west 异常 finding',
    'm6 登记新点 ep-west-new 的现行根握手',
    'm7 凭新点证据启用 ep-west-new',
    'm8 对比旧 readiness 单结果与 endpoint-coverage 逐点结论',
    'm9 登记北站共享点与南站旧点握手；南站新点无观察',
    'm10 查出 market-south 暂缺 ep-south-new 证据；北站共享点覆盖完整',
    'm11 发布 west 路由 r2，移除旧点（停止送流指令）',
    'm12 停用 ep-shared-01@west；同 id 北站登记保持 active',
    'm13 跨站查询与 west 覆盖复查',
    'm14 分别核验旧证书不再是现行依据、旧点观察轨迹',
    'm15 经办人 recovered 关闭 finding',
    'm16 audit/verify 全量重放',
  ],
});

const transcript = {
  task: 'pq-20261203-005-q008',
  generatedAt: new Date().toISOString(),
  baseTime: scenario.qTime(0),
  materials: { inputRoot, resultRoot, database },
  steps: [],
};
let successfulWrites = 0;

function call(command, request, minute, options = {}) {
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli,
    '--db', database, '--at', scenario.qTime(minute), command],
  { input: JSON.stringify(request), encoding: 'utf8', timeout: 10_000, cwd: root });
  const entry = {
    n: transcript.steps.length + 1, phase: options.phase ?? command, minute,
    at: scenario.qTime(minute), command, request,
  };
  if (run.status !== 0) {
    entry.stderr = run.stderr.trim();
    try { entry.error = JSON.parse(run.stderr); } catch { entry.error = { raw: run.stderr }; }
    transcript.steps.push(entry);
    if (!options.expectError) throw new Error(`${command}@m${minute} 失败: ${run.stderr || run.error?.message}`);
    return entry.error;
  }
  entry.response = JSON.parse(run.stdout);
  transcript.steps.push(entry);
  if (options.write) successfulWrites += 1;
  return entry.response;
}

// ---- m0 初始政策 ----
const initialized = call('initialize', scenario.policy, 0, { phase: '初始化政策', write: true });
assert.equal(initialized.policy, scenario.policy.id);

// ---- m1 登记场站可送达接入点（三种状态/两种获准情况/跨站同 id） ----
for (const item of scenario.registrations) {
  const result = call('endpoint-register', item.request, 1,
    { phase: `登记接入点 ${item.request.id}@${item.request.site}`, write: true });
  assert.equal(result.state, item.request.state);
}

// ---- m2-m3 合成路由分派说明 ----
for (const route of scenario.routes.slice(0, 3)) {
  call('routing-register', route.request, route.callMinute,
    { phase: `路由分派 ${route.request.id}`, write: true });
}

// ---- m4 旧点握手：链结构合法、pathVerified，但仍是过去旧根配置 ----
const oldWestObs = scenario.observations.find((item) => item.body.id === 'q008-west-old-hs');
const oldIngest = call('ingest', oldWestObs.envelope, 4, { phase: '登记旧点握手观察', write: true });
assert.equal(oldIngest.verdict.kind, 'blocked');
assert.deepEqual(oldIngest.verdict.reasons, ['anchor_not_allowed']);

// ---- m5 逐点覆盖首次快照 + 登记需要处置的异常 ----
const coverageBefore = call('endpoint-coverage',
  { site: 'market-west', service: 'appointments', profile: 'current' }, 5,
  { phase: '覆盖核对（启用前）' });
const oldRowBefore = coverageBefore.scopes[0].endpoints
  .find((row) => row.endpoint === 'ep-shared-01');
const newRowBefore = coverageBefore.scopes[0].endpoints
  .find((row) => row.endpoint === 'ep-west-new');
assert.equal(oldRowBefore.covered, false);
assert.ok(oldRowBefore.reasons.includes('endpoint_not_approved'));
assert.ok(oldRowBefore.evidence.reasons.includes('anchor_not_allowed'));
assert.equal(newRowBefore.state, 'planned');
assert.equal(newRowBefore.status, 'missing_evidence');

const finding = call('finding-open', {
  id: 'q008-finding-west-old', operator: 'duty-west', owner: 'net-west',
  scope: { site: 'market-west', service: 'appointments', profile: 'current' },
}, 5, { phase: '登记旧点处置事项', write: true });
assert.equal(finding.snapshot.kind, 'blocked');

// ---- m6 新点握手（现行根、现代套件，链合法且符合 current 政策） ----
const newWestObs = scenario.observations.find((item) => item.body.id === 'q008-west-new-hs');
const newIngest = call('ingest', newWestObs.envelope, 6, { phase: '登记新点握手观察', write: true });
assert.equal(newIngest.verdict.kind, 'safe');
assert.equal(newIngest.verdict.leaf, scenario.newWestLeaf);

// ---- m7 凭该点名下可用证据启用新点 ----
const activated = call('endpoint-activate',
  { id: 'ep-west-new', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 7,
  { phase: '启用新接入点', write: true });
assert.equal(activated.state, 'active');
assert.equal(activated.crossSite.length, 0);

// 没有证据的计划点不能启用（负向契约）：用南站新点（active 已登记，这里改测一个
// 未登记证据的 planned 场景由单元测试覆盖；此处验证重复启用已 active 的点被拒）。
const reactivateError = call('endpoint-activate',
  { id: 'ep-west-new', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 7,
  { phase: '重复启用被拒（负向）', expectError: true });
assert.equal(reactivateError.error, 'invalid_endpoint_state');

// ---- m8 关键对照：旧工具按主机名+组只给一份 safe；逐点覆盖仍判定不能整体就绪 ----
const coverageCutover = call('endpoint-coverage',
  { site: 'market-west', service: 'appointments', profile: 'current' }, 8,
  { phase: '割接前逐点覆盖核对' });
const westScope = coverageCutover.scopes[0];
const oldRow = westScope.endpoints.find((row) => row.endpoint === 'ep-shared-01');
const newRow = westScope.endpoints.find((row) => row.endpoint === 'ep-west-new');
assert.equal(westScope.ready, false);
assert.equal(westScope.kind, 'not_approved');
assert.equal(oldRow.covered, false);
assert.deepEqual(oldRow.reasons.sort(), ['anchor_not_allowed', 'endpoint_not_approved'].sort());
assert.equal(newRow.covered, true);
assert.equal(newRow.status, 'safe');

const legacyView = call('readiness',
  { scope: { site: 'market-west', service: 'appointments', profile: 'current' } }, 8,
  { phase: '原 readiness 单结果对照' });
assert.equal(legacyView.kind, 'safe');
assert.deepEqual(legacyView.evidenceIds, ['q008-west-new-hs']);
assert.equal(legacyView.endpointCoverage.ready, false);
assert.equal(legacyView.endpointCoverage.scope.profile, 'current');

// ---- m9 北站共享点握手（旧配置在北站 legacy-access 组获准）；南站旧点握手 ----
const northObs = scenario.observations.find((item) => item.body.id === 'q008-north-shared-hs');
call('ingest', northObs.envelope, 9, { phase: '登记北站共享点握手', write: true });
const southOldObs = scenario.observations.find((item) => item.body.id === 'q008-south-old-hs');
call('ingest', southOldObs.envelope, 9, { phase: '登记南站旧点握手', write: true });

// ---- m10 查出某场站暂缺哪个接入点证据；北站同 id 点仍完整覆盖 ----
const southCoverage = call('endpoint-coverage', { site: 'market-south' }, 10,
  { phase: '查询南站证据缺口' });
const southScope = southCoverage.scopes[0];
assert.equal(southScope.scope.profile, 'current');
assert.deepEqual(southScope.missingEndpoints.map((item) => item.endpoint), ['ep-south-new']);
const southNewRow = southScope.endpoints.find((row) => row.endpoint === 'ep-south-new');
assert.equal(southNewRow.status, 'missing_evidence');
assert.ok(southNewRow.reasons.includes('no_endpoint_evidence'));
const southOldRow = southScope.endpoints.find((row) => row.endpoint === 'ep-south-old');
assert.equal(southOldRow.covered, true);

const northCoverage = call('endpoint-coverage', { site: 'market-north' }, 10,
  { phase: '查询北站共享点覆盖' });
const northScope = northCoverage.scopes[0];
assert.equal(northScope.ready, true);
const northSharedRow = northScope.endpoints.find((row) => row.endpoint === 'ep-shared-01');
assert.equal(northSharedRow.covered, true);
assert.equal(northSharedRow.evidence.kind, 'safe');

// ---- m11 发布 west 路由 r2：旧点移出分派（停止送流的分派指令） ----
const routeWestR2 = scenario.routes.find((item) => item.request.id === 'q008-route-west-r2');
call('routing-register', routeWestR2.request, 11,
  { phase: '发布 west 割接路由（旧点停止送流）', write: true });

// 路由仍分派旧点时禁止登记停用（用 m11 之前的状态已由单元测试覆盖；这里直接办理停用）。
// ---- m12 停用旧点在 west 本场站的登记；同一接入点在北站不受影响 ----
const stopped = call('endpoint-stop',
  { id: 'ep-shared-01', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 12,
  { phase: '停用西场站旧接入点', write: true });
assert.equal(stopped.state, 'stopped');
assert.equal(stopped.trafficStopped, true);
assert.equal(stopped.route, 'q008-route-west-r2');
assert.deepEqual(stopped.crossSite, [{
  site: 'market-north', service: 'appointments', key: 'market-north/appointments/ep-shared-01',
  state: 'active', approved: true,
}]);

const duplicateStop = call('endpoint-stop',
  { id: 'ep-shared-01', operator: 'ops-west', site: 'market-west', service: 'appointments' }, 12,
  { phase: '重复停用被拒（负向）', expectError: true });
assert.equal(duplicateStop.error, 'invalid_endpoint_state');

// ---- m13 跨站登记查询：同一个接入点在北站仍 active；west 覆盖只剩新点且 ready ----
const sharedList = call('endpoint-list', { endpoint: 'ep-shared-01' }, 13,
  { phase: '查询同一接入点的跨站登记' });
const westAssoc = sharedList.registrations.find((row) => row.site === 'market-west');
const northAssoc = sharedList.registrations.find((row) => row.site === 'market-north');
assert.equal(westAssoc.state, 'stopped');
assert.equal(northAssoc.state, 'active');
assert.equal(northAssoc.approved, true);
assert.deepEqual(sharedList.shared[0].associations.map((item) => [item.site, item.state]),
  [['market-north', 'active'], ['market-west', 'stopped']]);

const coverageAfter = call('endpoint-coverage',
  { site: 'market-west', service: 'appointments', profile: 'current' }, 13,
  { phase: '停用后 west 覆盖复查' });
assert.equal(coverageAfter.scopes[0].ready, true);
assert.equal(coverageAfter.scopes[0].kind, 'ready');
assert.deepEqual(coverageAfter.scopes[0].endpoints.map((row) => row.endpoint), ['ep-west-new']);

// ---- m14 两项核验分别进行：旧证书不再是现行依据；旧点观察轨迹留痕 ----
const certUse = call('certificate-use',
  { certificate: oldWestLeaf, site: 'market-west', service: 'appointments', profile: 'current' }, 14,
  { phase: '核验旧证书用途（certificate-use）' });
assert.deepEqual(certUse.counts, { in_use: 0, seen_without_clearance: 0, unresolved: 0, other_path: 1 });
assert.equal(certUse.groups[0].status, 'other_path');
assert.deepEqual(certUse.groups[0].evidence, []);

const oldTrail = call('endpoint-evidence',
  { id: 'ep-shared-01', site: 'market-west', service: 'appointments' }, 14,
  { phase: '核验旧接入点握手轨迹' });
assert.equal(oldTrail.state, 'stopped');
const oldRecord = oldTrail.evidence.find((item) => item.observation === 'q008-west-old-hs');
assert.ok(oldRecord);
assert.equal(oldRecord.verdict.kind, 'blocked');
assert.deepEqual(oldRecord.verdict.reasons, ['anchor_not_allowed']);
const northTrail = call('endpoint-evidence',
  { id: 'ep-shared-01', site: 'market-north', service: 'appointments' }, 14,
  { phase: '北站同接入点轨迹仍为安全' });
assert.equal(northTrail.state, 'active');
assert.equal(northTrail.evidence[0].verdict.kind, 'safe');

// ---- m15 责任人凭割接后新点安全证据 recovered 关闭异常 ----
const resolved = call('finding-resolve', {
  id: 'q008-finding-west-old', operator: 'net-west', decision: 'recovered',
  reason: 'route-west-r2 已将旧点 ep-shared-01 移出分派并完成本站停用；新点 ep-west-new 名下有现行安全证据；旧叶证书仅见于 blocked 历史观察，不再是现行依据；同 id 点在 market-north 仍独立送流，未受本次变更影响。',
}, 15, { phase: '关闭处置事项', write: true });
assert.equal(resolved.decision, 'recovered');
assert.deepEqual(resolved.evidenceIds, ['q008-west-new-hs']);
const findingStatus = call('finding', { id: 'q008-finding-west-old' }, 15, { phase: '查询事项状态' });
assert.equal(findingStatus.status, 'recovered');

// ---- m16 审计分页 + 全量内存重放（含新事件类型） ----
const audit = call('audit', { limit: 200 }, 16, { phase: '审计分页' });
const kinds = audit.items.map((item) => item.kind);
for (const kind of ['endpoint', 'endpoint-state', 'route']) assert.ok(kinds.includes(kind), `审计缺少 ${kind}`);
const verified = call('verify', {}, 16, { phase: '完整性校验与重放' });
assert.equal(verified.sequence, successfulWrites);
assert.equal(audit.head.sequence, successfulWrites);

// ---- 落盘 transcript 与中文报告 ----
writeJson(join(resultRoot, 'transcript.json'), transcript);

const stepRows = transcript.steps
  .map((step) => `| ${step.n} | m${step.minute} | ${step.command} | ${step.phase} | ${summarize(step)} |`)
  .join('\n');

const report = `# q008 接入点替换演练结果（合成本地材料）

- 任务：pq-20261203-005-q008
- 合成基准时间：${scenario.qTime(0)}（Node \`--at\` 受控核验时间）
- 材料目录：\`materials/q008/inputs/\`（策略、5 份接入点登记、4 份路由分派说明、4 份签署握手观察）
- 本地数据库：\`materials/q008/state/q008.sqlite\`（仅本地合成写入，可 \`node bin/trust.mjs --db <库> audit\` 复查）
- 审计重放事件数：${verified.sequence}，\`verify\` 通过

## 查出的缺口

**场站 \`market-south\` 暂缺接入点 \`ep-south-new\` 的握手证据**：路由 \`q008-route-south-r1\` 把终端组 \`current\` 分派到 \`ep-south-old\` 与 \`ep-south-new\`，前者有安全观察 \`q008-south-old-hs\`，后者已登记为 active/approved 但没有任何该点名下的握手观察；\`endpoint-coverage\` 给出 \`kind=missing_evidence\`、\`missingEndpoints=[ep-south-new]\`。

## 西场站割接结论

1. 同一主机名 \`slots.west.example\` 后有两个实际接入点：旧共享点 \`ep-shared-01\`（旧根 \`root-legacy\` + TLS1.2 + rsa-sha256，链本身合法且 pathVerified，但只符合过去获准的 \`legacy-access\` 配置；在 west 的 \`current\` 组下判定 \`blocked: anchor_not_allowed\`，且登记 \`approved=false\`）与新点 \`ep-west-new\`（现行根、TLS1.3，\`safe\`）。
2. m8 的原 \`readiness\`（按主机名+终端组）因最新一条观察来自新点而给出 \`kind=safe\`；同一响应附加的 \`endpointCoverage.ready=false\` 指出旧点仍在路由 r1 分派集合中且未获准、证据不合规——**同名新点的合规链不能替代旧点证据**。
3. 新点启用：m6 登记 \`q008-west-new-hs\`（归因 \`endpoint=ep-west-new\`），m7 \`endpoint-activate\` 校验该点名下存在现行可用证据后由 planned 转 active。
4. 旧点停止送流（可独立核验一）：m11 发布 \`q008-route-west-r2\` 将 \`ep-shared-01\` 从分派表移除；m12 \`endpoint-stop\` 在“路由仍分派则拒绝停用”的守卫下把 west 本场站登记置为 stopped；m13 \`endpoint-coverage\` 只覆盖 \`ep-west-new\` 且 \`ready=true\`，\`endpoint-list\` 显示 west 为 stopped。
5. 旧证书不再使用（可独立核验二）：m14 \`certificate-use\` 对旧叶证书 \`${oldWestLeaf}\` 在 west/current 返回 \`other_path\`（现行依据是新链，旧叶不在当前证据中）；\`endpoint-evidence\` 保留旧点观察 \`q008-west-old-hs\` 的 \`blocked/anchor_not_allowed\` 轨迹。两项分别来自路由/状态命令与证书用途/轨迹命令，互不替代。
6. 跨站隔离：同一接入点标识 \`ep-shared-01\` 在 \`market-north\` 的登记（主机名 \`slots.north.example\`、终端组 \`legacy-access\`、approved=true）全程保持 active，北站覆盖 \`ready=true\`、观察 \`q008-north-shared-hs\` 为 safe；west 的停用事件 \`crossSite\` 明确列出北站关联，未对其产生任何写入。
7. 异常闭环：\`q008-finding-west-old\` 由 owner \`net-west\` 在 m15 以 recovered 关闭，依据为割接后采集的新点安全证据 \`q008-west-new-hs\`。

## 办理步骤与关键响应

| # | 时刻 | 命令 | 阶段 | 摘要 |
| --- | --- | --- | --- | --- |
${stepRows}

## 复跑

\`\`\`bash
npm run rollout
# 或：node --disable-warning=ExperimentalWarning examples/endpoint-rollout.mjs
\`\`\`

完整请求/响应见 \`materials/q008/result/transcript.json\`。
`;
writeFileSync(join(resultRoot, 'REPORT.md'), report, 'utf8');

const summary = {
  ok: true,
  verifySequence: verified.sequence,
  missingSite: 'market-south',
  missingEndpoint: 'ep-south-new',
  westCoverageBeforeCutoverReady: westScope.ready,
  westCoverageAfterCutoverReady: coverageAfter.scopes[0].ready,
  oldWestState: westAssoc.state,
  northSharedState: northAssoc.state,
  northCoverageReady: northScope.ready,
  oldCertificateStatus: certUse.groups[0].status,
  findingStatus: findingStatus.status,
  transcript: join(resultRoot, 'transcript.json'),
  report: join(resultRoot, 'REPORT.md'),
};
writeJson(join(resultRoot, 'summary.json'), summary);
console.log(JSON.stringify(summary, null, 2));

function summarize(step) {
  const r = step.response;
  if (!r) return `已拒绝 \`${step.error?.error ?? 'error'}\`：${step.error?.message ?? ''}`;
  if (step.command === 'initialize') return `policy=${r.policy} seq=${r.sequence}`;
  if (step.command === 'endpoint-register') return `${r.id}@${r.site} state=${r.state}`;
  if (step.command === 'routing-register') return `${r.id} endpoints=${r.assignments.map((a) => a.endpoints.join('+')).join('|')}`;
  if (step.command === 'ingest') return `${r.id} verdict=${r.verdict.kind}${r.verdict.reasons ? `(${r.verdict.reasons.join(',')})` : ''}`;
  if (step.command === 'endpoint-coverage') {
    return r.scopes.map((s) => `${s.scope.site}/${s.scope.profile} ready=${s.ready} kind=${s.kind} missing=[${s.missingEndpoints.map((m) => m.endpoint).join(',')}]`).join(' ; ');
  }
  if (step.command === 'readiness') return `kind=${r.kind} evidence=[${r.evidenceIds.join(',')}] endpointReady=${r.endpointCoverage?.ready}`;
  if (step.command === 'finding-open') return `${r.id} snapshot=${r.snapshot.kind} seq=${r.sequence}`;
  if (step.command === 'finding-resolve') return `${r.id} ${r.decision} evidence=[${r.evidenceIds.join(',')}]`;
  if (step.command === 'finding') return `${r.id} status=${r.status}`;
  if (step.command === 'endpoint-activate') return `${r.id} -> ${r.state}`;
  if (step.command === 'endpoint-stop') return `${r.id} -> ${r.state} route=${r.route} crossSites=${r.crossSite.length}`;
  if (step.command === 'endpoint-list') return `rows=${r.registrations.length} shared=${r.shared.map((g) => g.id).join(',')}`;
  if (step.command === 'endpoint-evidence') return `${r.endpoint}@${r.site} state=${r.state} observations=${r.evidence.length}`;
  if (step.command === 'certificate-use') return `counts=${JSON.stringify(r.counts)}`;
  if (step.command === 'audit') return `items=${r.items.length} head=${r.head.sequence}`;
  if (step.command === 'verify') return `sequence=${r.sequence}`;
  return JSON.stringify(r).slice(0, 160);
}
