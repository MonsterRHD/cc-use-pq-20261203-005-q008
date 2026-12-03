# q008 接入点替换演练结果（合成本地材料）

- 任务：pq-20261203-005-q008
- 合成基准时间：2026-12-03T07:00:00.000Z（Node `--at` 受控核验时间）
- 材料目录：`materials/q008/inputs/`（策略、5 份接入点登记、4 份路由分派说明、4 份签署握手观察）
- 本地数据库：`materials/q008/state/q008.sqlite`（仅本地合成写入，可 `node bin/trust.mjs --db <库> audit` 复查）
- 审计重放事件数：18，`verify` 通过

## 查出的缺口

**场站 `market-south` 暂缺接入点 `ep-south-new` 的握手证据**：路由 `q008-route-south-r1` 把终端组 `current` 分派到 `ep-south-old` 与 `ep-south-new`，前者有安全观察 `q008-south-old-hs`，后者已登记为 active/approved 但没有任何该点名下的握手观察；`endpoint-coverage` 给出 `kind=missing_evidence`、`missingEndpoints=[ep-south-new]`。

## 西场站割接结论

1. 同一主机名 `slots.west.example` 后有两个实际接入点：旧共享点 `ep-shared-01`（旧根 `root-legacy` + TLS1.2 + rsa-sha256，链本身合法且 pathVerified，但只符合过去获准的 `legacy-access` 配置；在 west 的 `current` 组下判定 `blocked: anchor_not_allowed`，且登记 `approved=false`）与新点 `ep-west-new`（现行根、TLS1.3，`safe`）。
2. m8 的原 `readiness`（按主机名+终端组）因最新一条观察来自新点而给出 `kind=safe`；同一响应附加的 `endpointCoverage.ready=false` 指出旧点仍在路由 r1 分派集合中且未获准、证据不合规——**同名新点的合规链不能替代旧点证据**。
3. 新点启用：m6 登记 `q008-west-new-hs`（归因 `endpoint=ep-west-new`），m7 `endpoint-activate` 校验该点名下存在现行可用证据后由 planned 转 active。
4. 旧点停止送流（可独立核验一）：m11 发布 `q008-route-west-r2` 将 `ep-shared-01` 从分派表移除；m12 `endpoint-stop` 在“路由仍分派则拒绝停用”的守卫下把 west 本场站登记置为 stopped；m13 `endpoint-coverage` 只覆盖 `ep-west-new` 且 `ready=true`，`endpoint-list` 显示 west 为 stopped。
5. 旧证书不再使用（可独立核验二）：m14 `certificate-use` 对旧叶证书 `e8b8714d9d05b75fb0c44310ecd41b3572079c3ec03721617f6e9a6a7ab93ed5` 在 west/current 返回 `other_path`（现行依据是新链，旧叶不在当前证据中）；`endpoint-evidence` 保留旧点观察 `q008-west-old-hs` 的 `blocked/anchor_not_allowed` 轨迹。两项分别来自路由/状态命令与证书用途/轨迹命令，互不替代。
6. 跨站隔离：同一接入点标识 `ep-shared-01` 在 `market-north` 的登记（主机名 `slots.north.example`、终端组 `legacy-access`、approved=true）全程保持 active，北站覆盖 `ready=true`、观察 `q008-north-shared-hs` 为 safe；west 的停用事件 `crossSite` 明确列出北站关联，未对其产生任何写入。
7. 异常闭环：`q008-finding-west-old` 由 owner `net-west` 在 m15 以 recovered 关闭，依据为割接后采集的新点安全证据 `q008-west-new-hs`。

## 办理步骤与关键响应

| # | 时刻 | 命令 | 阶段 | 摘要 |
| --- | --- | --- | --- | --- |
| 1 | m0 | initialize | 初始化政策 | policy=q008-policy-20261203 seq=1 |
| 2 | m1 | endpoint-register | 登记接入点 ep-shared-01@market-west | ep-shared-01@market-west state=active |
| 3 | m1 | endpoint-register | 登记接入点 ep-west-new@market-west | ep-west-new@market-west state=planned |
| 4 | m1 | endpoint-register | 登记接入点 ep-shared-01@market-north | ep-shared-01@market-north state=active |
| 5 | m1 | endpoint-register | 登记接入点 ep-south-old@market-south | ep-south-old@market-south state=active |
| 6 | m1 | endpoint-register | 登记接入点 ep-south-new@market-south | ep-south-new@market-south state=active |
| 7 | m2 | routing-register | 路由分派 q008-route-west-r1 | q008-route-west-r1 endpoints=ep-shared-01+ep-west-new |
| 8 | m2 | routing-register | 路由分派 q008-route-north-r1 | q008-route-north-r1 endpoints=ep-shared-01 |
| 9 | m3 | routing-register | 路由分派 q008-route-south-r1 | q008-route-south-r1 endpoints=ep-south-old+ep-south-new |
| 10 | m4 | ingest | 登记旧点握手观察 | q008-west-old-hs verdict=blocked(anchor_not_allowed) |
| 11 | m5 | endpoint-coverage | 覆盖核对（启用前） | market-west/current ready=false kind=not_approved missing=[ep-shared-01,ep-west-new] |
| 12 | m5 | finding-open | 登记旧点处置事项 | q008-finding-west-old snapshot=blocked seq=11 |
| 13 | m6 | ingest | 登记新点握手观察 | q008-west-new-hs verdict=safe |
| 14 | m7 | endpoint-activate | 启用新接入点 | ep-west-new -> active |
| 15 | m7 | endpoint-activate | 重复启用被拒（负向） | 已拒绝 `invalid_endpoint_state`：只有计划（planned）状态的接入点可以启用 |
| 16 | m8 | endpoint-coverage | 割接前逐点覆盖核对 | market-west/current ready=false kind=not_approved missing=[ep-shared-01] |
| 17 | m8 | readiness | 原 readiness 单结果对照 | kind=safe evidence=[q008-west-new-hs] endpointReady=false |
| 18 | m9 | ingest | 登记北站共享点握手 | q008-north-shared-hs verdict=safe |
| 19 | m9 | ingest | 登记南站旧点握手 | q008-south-old-hs verdict=safe |
| 20 | m10 | endpoint-coverage | 查询南站证据缺口 | market-south/current ready=false kind=missing_evidence missing=[ep-south-new] |
| 21 | m10 | endpoint-coverage | 查询北站共享点覆盖 | market-north/legacy-access ready=true kind=ready missing=[] |
| 22 | m11 | routing-register | 发布 west 割接路由（旧点停止送流） | q008-route-west-r2 endpoints=ep-west-new |
| 23 | m12 | endpoint-stop | 停用西场站旧接入点 | ep-shared-01 -> stopped route=q008-route-west-r2 crossSites=1 |
| 24 | m12 | endpoint-stop | 重复停用被拒（负向） | 已拒绝 `invalid_endpoint_state`：只有正在送流（active）的接入点可以停用 |
| 25 | m13 | endpoint-list | 查询同一接入点的跨站登记 | rows=2 shared=ep-shared-01 |
| 26 | m13 | endpoint-coverage | 停用后 west 覆盖复查 | market-west/current ready=true kind=ready missing=[] |
| 27 | m14 | certificate-use | 核验旧证书用途（certificate-use） | counts={"in_use":0,"seen_without_clearance":0,"unresolved":0,"other_path":1} |
| 28 | m14 | endpoint-evidence | 核验旧接入点握手轨迹 | ep-shared-01@market-west state=stopped observations=1 |
| 29 | m14 | endpoint-evidence | 北站同接入点轨迹仍为安全 | ep-shared-01@market-north state=active observations=1 |
| 30 | m15 | finding-resolve | 关闭处置事项 | q008-finding-west-old recovered evidence=[q008-west-new-hs] |
| 31 | m15 | finding | 查询事项状态 | q008-finding-west-old status=recovered |
| 32 | m16 | audit | 审计分页 | items=18 head=18 |
| 33 | m16 | verify | 完整性校验与重放 | sequence=18 |

## 复跑

```bash
npm run rollout
# 或：node --disable-warning=ExperimentalWarning examples/endpoint-rollout.mjs
```

完整请求/响应见 `materials/q008/result/transcript.json`。
