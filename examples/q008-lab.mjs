// 合成材料工厂：q008 同一主机名两处接入点替换演练。
// 所有地址、域名、证书摘要、密钥均为本地合成；本模块不发起任何网络访问。
import { keyId, signer } from './lab.mjs';

export const Q_START = Date.parse('2026-12-03T07:00:00.000Z');
export const qAt = (offsetMinutes) => Q_START + offsetMinutes * 60_000;
export const qTime = (offsetMinutes) => new Date(qAt(offsetMinutes)).toISOString();

export const rootCurrent = keyId('q008-root-current');
export const rootLegacy = keyId('q008-root-legacy');
export const oldWestLeaf = keyId('q008-leaf-shared-old-west');
export const newWestLeaf = keyId('q008-leaf-west-new');
export const northSharedLeaf = keyId('q008-leaf-shared-old-north');
export const southOldLeaf = keyId('q008-leaf-south-old');

const standardWindow = {
  maxChain: 3,
  maxEvidenceMinutes: 180,
  maxClockUncertaintySeconds: 60,
  minimumRemainingMinutes: 15,
};

export function qPolicy(west, north, south) {
  return {
    id: 'q008-policy-20261203',
    effectiveAt: qTime(0),
    observers: [
      { id: 'desk-west', publicKey: west.encoded, sites: ['market-west'] },
      { id: 'desk-north', publicKey: north.encoded, sites: ['market-north'] },
      { id: 'desk-south', publicKey: south.encoded, sites: ['market-south'] },
    ],
    profiles: [
      {
        id: 'current',
        roots: [rootCurrent],
        versions: ['TLSv1.2', 'TLSv1.3'],
        signatures: ['ecdsa-sha256', 'rsa-sha256'],
        ciphers: ['aes-128-gcm', 'aes-256-gcm'],
        ...standardWindow,
      },
      {
        // 过去获准、北场站仍在使用的旧配置：旧根 + TLS1.2 + rsa-sha256。
        id: 'legacy-access',
        roots: [rootLegacy],
        versions: ['TLSv1.2'],
        signatures: ['rsa-sha256'],
        ciphers: ['aes-128-gcm'],
        ...standardWindow,
      },
    ],
    sites: [
      { id: 'market-west', services: [{ id: 'appointments', hostname: 'slots.west.example', profiles: ['current'] }] },
      { id: 'market-north', services: [{ id: 'appointments', hostname: 'slots.north.example', profiles: ['legacy-access'] }] },
      { id: 'market-south', services: [{ id: 'appointments', hostname: 'slots.south.example', profiles: ['current'] }] },
    ],
  };
}

export function endpointRegistrations() {
  return [
    {
      file: 'ep-shared-01@market-west.json',
      request: {
        id: 'ep-shared-01', operator: 'ops-west', site: 'market-west', service: 'appointments',
        hostname: 'slots.west.example', address: '203.0.113.10:8443',
        label: '西场站旧接入点：旧根配置的共享网关（与北场站同一接入点标识）',
        state: 'active', approved: false,
        basis: 'grandfathered:2026-01 旧核准（legacy-access 旧配置），西场站现行 current 组不再获准',
        profiles: ['current'],
      },
    },
    {
      file: 'ep-west-new@market-west.json',
      request: {
        id: 'ep-west-new', operator: 'ops-west', site: 'market-west', service: 'appointments',
        hostname: 'slots.west.example', address: '203.0.113.20:8443',
        label: '西场站新接入点：现行根与现代套件',
        state: 'planned', approved: true,
        basis: 'q008-rollout-approval-2026-12-03',
        profiles: ['current'],
      },
    },
    {
      file: 'ep-shared-01@market-north.json',
      request: {
        id: 'ep-shared-01', operator: 'ops-north', site: 'market-north', service: 'appointments',
        hostname: 'slots.north.example', address: '203.0.113.10:8443',
        label: '北场站仍在送流的同一共享接入点（本站 legacy-access 组仍获准）',
        state: 'active', approved: true,
        basis: 'north-legacy-approval-2026-11',
        profiles: ['legacy-access'],
      },
    },
    {
      file: 'ep-south-old@market-south.json',
      request: {
        id: 'ep-south-old', operator: 'ops-south', site: 'market-south', service: 'appointments',
        hostname: 'slots.south.example', address: '203.0.113.31:8443',
        label: '南场站既有接入点',
        state: 'active', approved: true, basis: 'south-approval-2026-10',
        profiles: ['current'],
      },
    },
    {
      file: 'ep-south-new@market-south.json',
      request: {
        id: 'ep-south-new', operator: 'ops-south', site: 'market-south', service: 'appointments',
        hostname: 'slots.south.example', address: '203.0.113.32:8443',
        label: '南场站新接入点（已登记并进入分派，尚未取得握手观察）',
        state: 'active', approved: true, basis: 'south-approval-2026-12',
        profiles: ['current'],
      },
    },
  ];
}

export function routeDocuments() {
  return [
    {
      file: 'q008-route-west-r1.json', callMinute: 2,
      request: {
        id: 'q008-route-west-r1', operator: 'dispatch-ops', effectiveAt: qTime(2),
        site: 'market-west', service: 'appointments',
        assignments: [{ profile: 'current', endpoints: ['ep-shared-01', 'ep-west-new'] }],
        note: '合成路由分派说明：同一主机名 slots.west.example 后两处可选接入点分流，终端可能被分到旧点或新点',
      },
    },
    {
      file: 'q008-route-north-r1.json', callMinute: 2,
      request: {
        id: 'q008-route-north-r1', operator: 'dispatch-ops', effectiveAt: qTime(2),
        site: 'market-north', service: 'appointments',
        assignments: [{ profile: 'legacy-access', endpoints: ['ep-shared-01'] }],
        note: '北场站分派仍指向共享接入点 ep-shared-01',
      },
    },
    {
      file: 'q008-route-south-r1.json', callMinute: 3,
      request: {
        id: 'q008-route-south-r1', operator: 'dispatch-ops', effectiveAt: qTime(3),
        site: 'market-south', service: 'appointments',
        assignments: [{ profile: 'current', endpoints: ['ep-south-old', 'ep-south-new'] }],
        note: '南场站分派包含新旧两点；新点证据暂缺',
      },
    },
    {
      file: 'q008-route-west-r2.json', callMinute: 11,
      request: {
        id: 'q008-route-west-r2', operator: 'dispatch-ops', effectiveAt: qTime(11),
        site: 'market-west', service: 'appointments',
        assignments: [{ profile: 'current', endpoints: ['ep-west-new'] }],
        note: '西场站割接分派：从分派表移除旧共享点 ep-shared-01，停止向其送流',
      },
    },
  ];
}

function syntheticReply({ tag, anchor, hostname, tlsVersion = 'TLSv1.3', cipher = 'aes-128-gcm',
  leafSignature = 'ecdsa-sha256', intermediateSignature = 'ecdsa-sha256',
  notBefore = qTime(-120), notAfter = qTime(300) }) {
  const intermediateId = keyId(`q008-intermediate-${tag}`);
  const leafId = keyId(`q008-leaf-${tag}`);
  return {
    kind: 'handshake',
    anchor,
    pathVerified: true,
    tlsVersion,
    cipher,
    chain: [
      { id: leafId, issuer: intermediateId, notBefore, notAfter, signature: leafSignature,
        usage: 'server', names: [hostname] },
      { id: intermediateId, issuer: anchor, notBefore, notAfter, signature: intermediateSignature,
        usage: 'ca', names: [] },
    ],
  };
}

function clock() {
  return { offsetLowSeconds: -2, offsetHighSeconds: 2, driftPpm: 0 };
}

export function observationBodies() {
  return [
    {
      file: 'q008-west-old-hs.envelope.json', signer: 'west', callMinute: 4,
      body: {
        id: 'q008-west-old-hs', observer: 'desk-west',
        scope: { site: 'market-west', service: 'appointments', profile: 'current' },
        capturedAt: qTime(4), sni: 'slots.west.example', endpoint: 'ep-shared-01',
        clock: clock(),
        reply: syntheticReply({
          tag: 'shared-old-west', anchor: rootLegacy, hostname: 'slots.west.example',
          tlsVersion: 'TLSv1.2', cipher: 'aes-128-gcm', leafSignature: 'rsa-sha256', intermediateSignature: 'rsa-sha256',
        }),
      },
    },
    {
      file: 'q008-west-new-hs.envelope.json', signer: 'west', callMinute: 6,
      body: {
        id: 'q008-west-new-hs', observer: 'desk-west',
        scope: { site: 'market-west', service: 'appointments', profile: 'current' },
        capturedAt: qTime(6), sni: 'slots.west.example', endpoint: 'ep-west-new',
        clock: clock(),
        reply: syntheticReply({ tag: 'west-new', anchor: rootCurrent, hostname: 'slots.west.example' }),
      },
    },
    {
      file: 'q008-north-shared-hs.envelope.json', signer: 'north', callMinute: 9,
      body: {
        id: 'q008-north-shared-hs', observer: 'desk-north',
        scope: { site: 'market-north', service: 'appointments', profile: 'legacy-access' },
        capturedAt: qTime(9), sni: 'slots.north.example', endpoint: 'ep-shared-01',
        clock: clock(),
        reply: syntheticReply({
          tag: 'shared-old-north', anchor: rootLegacy, hostname: 'slots.north.example',
          tlsVersion: 'TLSv1.2', cipher: 'aes-128-gcm', leafSignature: 'rsa-sha256', intermediateSignature: 'rsa-sha256',
        }),
      },
    },
    {
      file: 'q008-south-old-hs.envelope.json', signer: 'south', callMinute: 9,
      body: {
        id: 'q008-south-old-hs', observer: 'desk-south',
        scope: { site: 'market-south', service: 'appointments', profile: 'current' },
        capturedAt: qTime(9), sni: 'slots.south.example', endpoint: 'ep-south-old',
        clock: clock(),
        reply: syntheticReply({ tag: 'south-old', anchor: rootCurrent, hostname: 'slots.south.example' }),
      },
    },
  ];
}

export function createQ008Scenario() {
  const west = signer();
  const north = signer();
  const south = signer();
  const signers = { west, north, south };
  const observations = observationBodies().map((item) => ({
    ...item,
    envelope: signers[item.signer].envelope(item.body),
  }));
  return {
    qTime, qAt, Q_START,
    rootCurrent, rootLegacy, oldWestLeaf, newWestLeaf, northSharedLeaf, southOldLeaf,
    signers,
    policy: qPolicy(west, north, south),
    registrations: endpointRegistrations(),
    routes: routeDocuments(),
    observations,
  };
}
