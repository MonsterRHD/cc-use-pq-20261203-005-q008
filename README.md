# 便民终端 TLS 证书使用窗口核验

流动便民服务点的终端可能使用不同的受信根，且长时间停机后时钟有偏差。该工具根据已登记采集方签署的终端记录，判断其看到的服务证书链在什么时间能作为可用证据。输出可供排定换证维护窗口、查找涉及某个证书的终端组、跟进不兼容及复查当时证据。

工具只消费本地 JSON。它不探测网络、不连接 TLS 服务，也不解析真实证书。来件的 pathVerified 表示受信采集方曾核验所声明的证书路径；本工具验证采集签名，再按终端政策核对链条关系、服务名称、信任锚、TLS 版本、加密套件、证书用途及允许算法。示例使用合成摘要、自生成的短期采集签名密钥和 .example 域名。SQLite 库与 CLI 依托本机账户和文件权限。请求中的操作员标识由调用方提供。

## 运行

使用 Node.js 22.23.4 和内置 SQLite。无需第三方应用包。执行 `node --disable-warning=ExperimentalWarning bin/trust.mjs --help` 查看入口。选项 `--db` 在命令前指定本地数据库，每次请求从标准输入读一个 UTF-8 JSON 对象，结果在标准输出，失败时错误码与消息在标准错误。常规办理使用系统时间，`--at` 可为同一组离线材料提供受控核验时间。所有对外时间为带毫秒的 UTC。读请求可带 `reference` 和 `knownAt` 检查有效时刻与来件入账的区别，默认只使用参考时刻已经入账的信息。

可运行 `npm test`、`npm run build` 和 `npm run acceptance`。最后一个命令用示例材料实际办理初始登记、两组终端核验、合法换证、证书临界状态、跨站隔离和审计重放。`npm run rollout` 运行 q008 接入点替换演练，在 `materials/q008/` 下生成合成路由分派说明、签署握手观察、逐点覆盖结果与中文报告（数据库只写该目录下的本地 SQLite）。

## 关键输入

- `initialize` 接收 `id`、`effectiveAt`、`observers`、`profiles` 和 `sites`。采集方登记 `id`、SPKI DER 的无填充 Base64URL 公钥 `publicKey` 和管辖 `sites`。每站值为 `id` 和 `services`，服务含 `id`、实际 TLS `hostname` 和适用终端组 `profiles`。终端组以 `id`、`roots`、`versions`、`signatures`、`ciphers`、`maxChain`、`maxEvidenceMinutes`、`maxClockUncertaintySeconds`、`minimumRemainingMinutes` 定义当前信任和提前维护要求。
- `ingest` 接收 `body` 与 `signature`。签名使用 Ed25519 与 `messageFor` 的固定消息格式。来件 body 含 `id`、`observer`、由 `site/service/profile` 构成的 `scope`、`capturedAt`、`sni`、`clock` 和 `reply`。时钟偏移为 `offsetLowSeconds` 与 `offsetHighSeconds`，误差上界随 `driftPpm` 增长。超时 reply 只声明 `kind=timeout`。完整握手声明 `kind=handshake`、`tlsVersion`、`cipher`、`anchor`、`pathVerified` 和从叶证书开始的 `chain`，列表省略根。每个证书摘要含 `id`、`issuer`、`notBefore`、`notAfter`、`signature`、`usage` 和名称数组 `names`。摘要使用小写 64 位十六进制。
- `readiness` 接受 `scope`。完全在证书有效期内并且仍有充足时间时显示 safe，接近维护期限时显示 maintenance_due。如果时钟范围跨过证书边界，显示 clock_uncertain。超时、明确不合规、观测过期、同刻冲突和从未有证据各有独立结果。可用窗口右端不含边界，证据有自己的有效期，即使证书尚未过期也要补采。
- `fleet` 可按站点、服务、终端组筛选并给出最近的安全使用期限。`certificate-use` 接受 `certificate` 摘要和相同筛选，区分现行依据包含该证书、曾在当前来件看到但不合规、另有安全路径，以及当前未确认。`timeline` 接受 `scope`、`start`、`end`，显示当时已知来件所能给出的状态区间，最长十四天。

## 办理与复查

- `policy-propose` 接受 `id`、`operator`、`expectedPolicy`、完整 `candidate`。影响预览将现有证据与候选约束对照，结果不赋予新政策使用资格。另一位操作员用 `policy-resolve` 提交 `id`、`operator`、`decision`、`reportDigest`。影响证据已发生改变须重新提案。批准时若生效会中断已预约窗口，需要调整排期。新版本生效后须用新版本下的观察获得现行依据。
- `maintenance-check` 与 `maintenance-book` 接受 `id`、`operator`、`start`、`end`，以及由 `scope` 和 `expectedLeaf` 组成的 `targets`。预约时每个终端组必须有覆盖窗口的依据，同一终端组不能重复占用。使用 `maintenance-close` 提交 `id`、`operator`、`decision`，窗口开始后每组独立取得可用的新证书观察才能确认 complete。cancel 只记录取消。
- `finding-open` 接受 `id`、`operator`、`scope`、`owner`。明确异常才可登记，同一核验范围只有一个未处置事项。经办人用 `finding-resolve` 提交 `id`、`operator`、`decision`、`reason`。recovered 需要登记以后采集的安全证据，closed 只记办结理由。
- `observation`、`proposal`、`maintenance`、`finding` 用 `id` 查办结状态和依据。`audit` 通过 `after` 与 `limit` 分页，并返回当前锚点。独立保存锚点后可以使用 `verify` 的 `anchor` 参数确认日志未被截断到该点以前。工具在内存重放历史业务操作，以检查有内容的记录和业务判断能否得到同一条日志。外部锚点及数据库文件的可信访问权限仍需由使用方管理。

## 接入点与路由分派（同一主机名后的多处接入点）

预约服务在同一主机名后逐步替换两处可选接入点时，终端可能被分派到旧点或新点；两点的证书链都可能合法，但只要其中一个仍基于过去才获准的配置，按主机名加终端组给出的单份结果就不能证明整个服务就绪。接入点把“证据来自哪一个实际接入点”变成一等事实：

- **接入点登记**（`endpoint-register`）按“场站/服务/接入点标识”登记可送达的实际点。请求含 `id`（接入点稳定标识）、`operator`、`site`、`service`、`state`、`approved`、`profiles`，以及可选 `hostname`（必须与政策中该服务的主机名一致）、`address`（仅合成描述，不发起连接）、`label`、`basis`（获准依据）。状态三选一：`planned`（计划）、`active`（当前被终端使用/可送达）、`stopped`（已停止送流）。同一个 `id` 可以在多个场站分别登记——它表示同一个接入点，状态与覆盖按场站登记独立计算。
- **路由分派说明**（`routing-register`，别名 `route-register`）登记合成/运维侧的分派版本：`id`、`operator`、`effectiveAt`、`site`、`service`、`assignments:[{profile, endpoints:[...]}]` 和可选 `note`。它声明在某生效时刻每个终端组可能被送往哪些接入点；读取按 `reference`/`knownAt` 选择已入账且已生效的最新版本，语义与政策版本一致。
- **观察归因**：`ingest` 的 body 可带可选 `endpoint`（接入点 `id`）；该字段参与 Ed25519 固定消息签名。带 `endpoint` 的来件在验签后还须满足该接入点已在同站同服务登记、且其 `profiles` 包含来件的 `scope.profile`，否则分别报 `unknown_endpoint`、`endpoint_scope_mismatch`。不带 `endpoint` 的旧来件行为不变，但它不能证明任何具体接入点。
- **逐点覆盖**（`endpoint-coverage`，别名 `endpoint-readiness`）接受 `{site}` 或 `{site,service}` 或完整 `scope`，支持 `reference`/`knownAt`。每个终端组以当前生效路由的 `endpoints` 为应覆盖集合（没有路由说明时回退为该组登记为 `active` 的点），逐点取该点名下、当前政策下、最新采集批次的观察并复用同一套链/时间判定。每行给出 `state`、`approved`、`covered`、`status`、`reasons` 与 `evidence`；组级 `ready` 仅当集合中**每一个**点都 `state=active`、`approved=true` 且证据 `safe`/`maintenance_due`。典型 `status`：`ready`、`missing_evidence`（已分派但该点无观察，输出 `missingEndpoints` 直接点名暂缺证据的点）、`not_approved`（没有当前获准且仍在分派集合中，必须按异常处置）、`evidence_blocked`（链或配置不符合现行政策，如旧根 `anchor_not_allowed`）、`conflict`、`unregistered`、`stopped_but_dispatched` 等。同名另一点的合规链只覆盖它自己那一行，不能替代缺失/不合规点。
- 当某 scope 已存在接入点或路由材料时，`readiness` 的原结果上会附加 `endpointCoverage`（同一逐点结论），旧的 `kind`/`evidenceIds` 语义保持不变；`finding-open` 仍按 scope 级明确异常登记，处置流程（`finding-resolve` 的 recovered 须有登记后采集的安全证据）不变，可用来闭环“未获准且不能排除终端被送往”的点。
- **启用新点**（`endpoint-activate`）只允许 `planned → active`，要求登记 `approved=true`，并且该点登记的每个终端组都已有该点名下当前可用（`safe`/`maintenance_due`）的握手证据；否则报 `endpoint_not_approved` 或 `endpoint_evidence_required`。
- **停用旧点**（`endpoint-stop`）只把**本场站**的登记 `active → stopped`。若当前生效路由仍把该点分派给其任一终端组，拒绝办理（`endpoint_still_dispatched`），要求先发布移除该点的路由说明——因此“停止送流”由路由新版本与停用事件共同核验。事件体携带 `crossSite`：同一 `id` 在其他场站的登记及其状态；本命令不写入那些登记，因此仍在另一站送流的同一接入点不会被本次变更一并关闭。
- **分别核验**：停止送流看 `routing-register` 新版本 + `endpoint-stop` 事件 + `endpoint-list`/`endpoint-coverage` 的状态与分派；旧证书不再使用看既有 `certificate-use`（旧叶/锚点在现行依据中的 `in_use`/`other_path` 等状态）与 `endpoint-evidence`（某接入点名下全部观察轨迹及当时判定）。两者是不同命令、不同证据，可独立复查。
- `endpoint-list`（别名 `endpoints`）按 `site`/`service`/`endpoint` 过滤登记投影，返回每点当前状态、当前路由与已分派终端组，以及 `shared` 跨站同 id 关联；`endpoint-evidence` 返回某接入点名下的观察序列。所有新事件类型（`endpoint`、`endpoint-state`、`route`）都进入哈希链、`audit` 摘要与 `verify` 内存重放。

`examples/endpoint-rollout.mjs`（`npm run rollout`）用 `examples/q008-lab.mjs` 的合成材料完整演练：三场站（`market-west` 同主机名旧共享点 `ep-shared-01` 与新点 `ep-west-new`、`market-north` 仍在用同一 `ep-shared-01`、`market-south` 的 `ep-south-old`/`ep-south-new`）、四份路由分派说明、四份签名握手；办理新点启用、旧点路由移除与本站停用、异常登记与 recovered 闭环，并查出 `market-south` 暂缺 `ep-south-new` 证据。产物在 `materials/q008/`：`inputs/` 为材料原件，`result/transcript.json` 为逐步请求响应，`result/REPORT.md` 为中文结论，`state/q008.sqlite` 为可继续用 CLI 复查的本地库。
