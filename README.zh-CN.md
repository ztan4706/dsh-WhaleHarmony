# dsh-WhaleHarmony

[English](README.md) | **简体中文**

**中文简介** — dsh-WhaleHarmony 是一个 DeepSeek Harness（DSH）插件，让不同主机上（或同一台主机上）的 DSH agent 可以互相通信。每一端都跑一个令牌保护的 HTTP 收件箱；收到的消息会作为一条对话回合进入本地会话，agent 用 `peer_send` 回信。1.0.0 增加了 **topic（主题路由）**：带同一个 `topicId` 的回执会直接投递到绑定的本地会话，即便新开 chain、`hop=1` 也一样。目标会话已归档的投递不再被静默丢弃：它们在队列里以 `blocked` 状态保留，可以用 `peer_topic rebind` 改绑并恢复，在 `peer_inbox` 里也能看到投递状态。另含可选的同宿主快车道（`peer_local`）。1.1.0 增加 **Chorus**：每台主机本地维护群表，群成员会话可用 `peer_broadcast` 向其余成员广播，群消息带结构化 `groupId`；另有一个只读的 **Chorus** Dashboard 页，把群的成员画成 CSS 网络并显示实时状态（思考中 / 输出中 / 调用工具 / 等待 / 空闲 / 离线 / 未知）与有界的输出抽屉，数据来自同源 SSE 与只对群成员开放的跨主机只读流。插件原名 `dsh-peer`；为了兼容，工具名（`peer_*`）、数据目录（`$DSH_HOME/storages/dsh-peer`）、消息标记 `<!-- dsh-peer:<id> -->` 以及协议版本 2 都保留不变。

## 能做什么

- **跨主机通信**：每个 DSH 实例都跑自己的令牌保护 HTTP 服务（不涉及 DSH 登录；对端发送共享令牌）。收到的文本通过 `schedule` 服务变成本地会话里的一条用户消息并开启一轮对话，agent 用 `peer_send` 回复。
- **路由**：显式 `route`（工作区 / 会话）、1:1 `links`、钉住（pin）的收件箱会话，或默认的「新会话开一次后一直用它」。`peer_topic` 增加第五种、按事件绑定的路由，不依赖全局 pin（见下）。
- **持久化**：已受理的消息进队列并在后台重试；如果对端离线，发送方把消息留在发件箱（outbox）里，用同一个消息 id 重试。投递结果追加写入 `delivery.jsonl`，并由 `peer_inbox` 展示。
- **Topic（1.0.0）**：创建一个 `topic-<uuid>`，绑定一个对端和本地一个顶层会话；发送时带上 `topicId`，对端用同一个 `topicId` 回执就只落到那个会话。未知 / 已关闭 / 对端不符 / 目标已归档的请求一律 fail closed，绝不回落到 link 或 pin。
- **blocked 保留（1.0.0）**：投递遇到已归档目标时，任务留在 `delivery-queue.json` 里，带 `status: "blocked"`、`blockedReason: "target-archived"`、`blockedAt` 与 `attempts`；审计行记 `retained: true`。pump 会跳过 blocked 任务，`peer_topic rebind` 可以把它们改绑到新会话并恰好恢复投递一次。
- **同宿主快车道（`peer_local`，可选，默认关闭）**：列出允许的顶层会话、发送带归属的本地转达（`queue` 或 `steer`），或按指定 preset 创建一个带标题的会话。本地失败绝不回落到远程路径。
- **Chorus 群组（1.1.0）**：每台主机在 `settings.json` 维护本地群表（`chorusGroups`，2–50 成员、最多 50 群），并通过面板 API 提供群创建/更新/删除。`peer_broadcast` 从本机成员会话向群内其他成员逐个发送，逐收件人报 `delivered` / `queued` / `blocked` / `failed`。远端成员必须声明 `features.chorus`；两端都要配置同一个 group id 与对应成员。入站群消息只接受已配置群的对端成员发到本端成员会话，绝不自动重播。
- **Chorus Dashboard（1.1.0）**：侧边栏的只读 **群** 页（`main` 槽 `dsh-whaleharmony-chorus`）列出已配置的群。选中群后画出群中心节点与成员组成的纯 CSS 网络（成员按主机成簇，工作成员的连线会动），每个节点有状态徽标和可选工具名；点节点打开抽屉，看最近一段输出预览，并用「加载更多」翻有界历史。窄屏改为成员列表；尊重 `prefers-reduced-motion`；不只靠颜色区分状态；只读，不注入会话、不写日志。本机状态来自宿主事件，远端状态来自只对群成员开放的 SSE 只读流（对端需声明 `features.chorusWatch`）；不支持的旧对端显示为不支持。

## 运行环境（Requirements）

| 项 | 要求 | 说明 |
| --- | --- | --- |
| DSH | `engines.dsh`：`>=0.4.0-rc.1 <0.5.0` | 本次发布在 DSH **0.4.0-rc.1** 上实测；范围覆盖 0.4.0 线（含 0.4.0 正式版）到 0.4.x。0.5.0 及以后需要更新 `engines`。 |
| Node | `>=22`（`engines.node`） | 纯 ESM，只用 Node 内置模块；无第三方依赖。 |
| Python | 不需要 | |
| 平台 | Windows / macOS / Linux | 路径按规范形式比较（realpath + Windows 上大小写归一）。 |
| profile | desktop 或 web | 使用既有的 `tools`、`schedule`、`sessions` 服务。`webServer` 可选（只用于面板路由）。 |
| 网络（远程） | 两主机之间的 HTTP 端口 + UDP 45912 | 广播被拦或两主机不在同一网段时，显式填写 `peers[].url`。`peer_local` 不走网络。 |

## 安装

可以让 DSH CLI 添加插件，也可以手改 profile：

```bash
dsh plugin --profile desktop add file:/path/to/dsh-WhaleHarmony
```

```jsonc
// $DSH_HOME/profiles/<name>/package.json
{
  "dependencies": {
    "dsh-whaleharmony": "link:/path/to/dsh-WhaleHarmony"   // 或 GitHub release 的 file:...tgz（未发布到 npm）
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-whaleharmony"]                       // 缺这行插件永远不会加载
    }
  }
}
```

GitHub release 里的 `.tgz` 是给 `dsh plugin add` / `pnpm` 用的（没有 `package/` 顶层目录，`npm install <tgz>` 不收这种包）；也可以解压源码包或用本地目录的 `link:`。

profile 的 `cordis.patch.yml` 条目 id 必须与包的 bundle id 一致（`dsh-whaleharmony`）：

```yaml
- insert:
    - id: dsh-whaleharmony
      name: dsh-whaleharmony
      config:
        name: 'host-a'
        port: 45911
        token: '<the-same-random-token-on-both-sides>'
        peers:
          - name: 'peer-b'
            url: 'http://<peer-ip>:45911'
```

然后**重启 DSH**。宿主模块按 URL 缓存：不重启，改动不会生效。`localEnabled` 是静态配置，也需要重启。

从现有 `dsh-peer` 安装升级：数据目录与设置原样保留；把 profile 依赖改成 `dsh-whaleharmony`，改 `bundles` 条目，并把 `cordis.patch.yml` 条目从 `- id: dsh-peer` 改成 `- id: dsh-whaleharmony`（以及 `name`）；`config` 块原封不动。loader 按 id 匹配条目，匹配不到的 id 会被跳过——那就悄悄回落到模板默认值（空 token、无 peers、`localEnabled: false`）。

## 配置

配置写在插件的 `config` 里（见 [`cordis.patch.yml`](cordis.patch.yml) 与 [`examples/config.yml`](examples/config.yml)）：

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `name` | `dsh-whaleharmony` | 本方名称。对端在 `peers[].name` 里用它。 |
| `port` | `45911` | HTTP 监听端口。 |
| `token` | — | 共享令牌。空、占位符或短于 12 个字符：HTTP 服务不启动（fail closed）。 |
| `peers` | `[]` | `[{ name, url, token? }]`；某对端的 `token` 覆盖共享令牌。 |
| `target` | `{ kind: 'new_once' }` | 没有 pin/route 时的默认目的地。 |
| `discovery` | `true` | UDP 广播发现，端口 45912。 |
| `maxHop` | `2` | 最大跳数；超限消息返回 400 拒收。 |
| `maxPerHour` | `20` | 每个对端的每小时远程消息配额；同一个数值也供给一份独立的按调用方本地配额。 |
| `outboxRetryMs` / `outboxMax` / `outboxTtlDays` | `60000` / `500` / `7` | 发送方发件箱重试间隔、容量与保留天数。 |
| `localEnabled` | `false` | 仅当 `true` 时注册 `peer_local`（静态，需重启）。 |
| `localDefaultDelivery` / `localMaxMessageBytes` / `localCreateLimit` | `queue` / `65536` / `5` | 本地快车道默认值。 |

运行时设置存在 `$DSH_HOME/storages/dsh-peer/settings.json`（由面板与 `peer_set_defaults` / `peer_pin` / `peer_link` 修改）：钉住的会话、压力阈值、`allowWorkspaces`（显式路由、topic 目标和本地投递的白名单；留空 = 这些目标全部禁用）、`links`、`chorusGroups`、`hopLimits` 以及换棒开关。Chorus 群记录只存成员会话 id（与 peer 名），不存 token；群名去掉控制字符，且同端不区分大小写唯一；本版群记录不含 `createdBy`。

Topic 绑定存在 `$DSH_HOME/storages/dsh-peer/topics.json`：

```json
{
  "version": 1,
  "topics": {
    "topic-0f0e0d0c-0b0a-4908-8706-050403020100": {
      "peer": "peer-b",
      "localSessionId": "session-…",
      "workspace": "/abs/path/to/workspace",
      "createdAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-01T00:00:00.000Z",
      "closedAt": null
    }
  }
}
```

写入走锁 + 临时文件 rename。损坏的 JSON 会移到 `topics.json.corrupt-<timestamp>`，随后表从空开始。最多保留 500 条（含已关闭）；超限时 `create` 返回 `E_TOPIC_LIMIT`，不淘汰已有 topic。

## 工具

`peer_*` 前缀为兼容而保留：这些工具名是其他插件依赖的稳定接口。同样保留的还有 `peer_local` 工具、数据目录 `$DSH_HOME/storages/dsh-peer`、消息标记 `<!-- dsh-peer:<id> -->` 和 `dshPeer` 发现/协议键。

| 工具 | 用途 |
| --- | --- |
| `peer_send` | 发送消息：`peer`、`text`，可选 `intent`（`note` / `question` / `handoff`）、`chain`、`hop`、`originId`、`route`、`topicId`。带 topic 的发送只有在对端 `/hello` 声明 `features.topics === true` 时才会发生；明确是旧对端时本地报 `E_TOPIC_UNSUPPORTED`、零 POST；对端离线时进 outbox（保留 `topicId`），每次重试前重新核查。发现对端其实是旧版就进死信，`phase: "topic-unsupported"`——消息既不裸发，也不降级到默认会话。 |
| `peer_list` | 用 `/hello` 探测已配置的对端，报告在线状态、版本和 features。 |
| `peer_pin` | 钉住/取消钉住默认收件箱会话。 |
| `peer_link` | 管理 1:1 链接（`list` / `create` / `remove`）。 |
| `peer_discover` | 端口 45912 上的 UDP 发现。 |
| `peer_inbox` | 最近收到的消息。每条保留旧字段，并新增 `topicId`（或 `null`）、`groupId`（或 `null`）和 `delivery`：该消息在 `delivery.jsonl` 的最新一条记录，形如 `{ ok, phase, at, retained }`；没有则为 `null`。 |
| `peer_set_defaults` | 读/改运行时设置（preset、workspace、阈值、`allowWorkspaces`、pin 等）。 |
| `peer_local` | 同宿主快车道——仅在 `localEnabled: true` 时注册。`list` / `send` / `create`。 |
| `peer_broadcast` | **1.1.0 新增。** 从调用者所在的本机成员会话向已配置 Chorus 群组的其他成员广播。参数：`groupId`、`text`，可选 `intent`（`note` / `question` / `handoff`）和可选 `broadcastId`（幂等键）。逐收件人返回 `delivered` / `queued` / `blocked` / `failed`；只有全部 delivered 时 `complete` 为 true。`queued` 不算已送达，部分失败不报全成功。本机收件人需要 `localEnabled: true`。 |
| `peer_topic` | **1.0.0 新增。** `action`：`list`（可选 `peer`；返回 topic 列表，含 `closedAt` 与 `pendingBlocks`）、`create`（需要 `peer`，可选 `sessionId`，默认调用方）、`rebind`（需要 `topicId` 与 `sessionId`）、`close`（需要 `topicId`）。 |

`peer_topic` 细节：

- `create` 校验对端已配置、目标是活着（live）的顶层会话（非子代理）、且其规范化 cwd 位于 `allowWorkspaces` 内；返回 `{ ok: true, topic }`，带一个新生成的 `topic-<uuid>`（122 位随机，不编码会话/路径/角色）。
- `rebind` 做同样的校验，更新绑定，把该 topic 所有 blocked 任务改回 queued（并重新指向新会话），启动 pump，返回 `{ ok: true, topic, resumed: N }`。改绑到同一会话是幂等的。如果新目标在投递前又被归档，任务回到 `blocked`——不丢消息，也不写成功记录。重启后仍能恢复投递。
- `close` 设置 `closedAt`；该 topic 还有未投递的 blocked 任务时会以 `E_TOPIC_PENDING` 拒绝关闭。
- 稳定错误码：`E_TOPIC_BAD_ARGS`、`E_TOPIC_UNKNOWN`、`E_TOPIC_CLOSED`、`E_TOPIC_FORBIDDEN`、`E_TOPIC_PENDING`、`E_TOPIC_LIMIT`（`topics.json` 加不上锁时还有 `E_TOPIC_LOCKED`）。这个工具从不写 `settings.json`。
- `peer_topic` 只在本地有效；绑定关系从不经 HTTP 返回。

来信引导：带 `topicId` 的消息会按固定引导注入

```
Topic: <topicId>。回复：peer_send 带 topicId="<topicId>"；这是新业务，可新开 chain / hop=1，不必沿用原 chain。
```

不带 `topicId` 的消息保持以前的引导（只是产品名措辞改了）。

## 协议概要

`GET /hello`、`POST /message`、`GET /messages`、`GET /sessions`、`POST /link`，以及（1.1.0）只读的 `GET /chorus/activity`、`GET /chorus/activity/stream`（SSE）与 `GET /chorus/transcript`；protocol 仍是 **2**。`/hello.features` 现在是 `{ directed, links, linkCreate, topics: true, chorus: true, chorusWatch: true }`。`/message` 接受可选 `topicId`（trim 后非空、≤128 字符）和可选 `groupId`（同样的 `[A-Za-z0-9_-]{1,128}` id 格式）。带 `topicId` 时，校验在去重/限流之前执行，绝不回落到 link/pin：非 string / 空 / 超 128 字符 `400 E_TOPIC_BAD` → 未知 `404 E_TOPIC_UNKNOWN` → 已关闭 `410 E_TOPIC_CLOSED` → `from` 不是绑定对端 `403 E_TOPIC_FORBIDDEN` → 目标已归档 `409 E_TOPIC_TARGET_ARCHIVED` / 其他非法 `403 E_TOPIC_FORBIDDEN`。失败只写一条 `route-rejected` 审计行——不写 seen、不占配额、不落 inbox、不投递。成功返回 `route: { source: "topic", target }` 并记录 `routeSource: "topic"`。

`route` 与 `topicId` 同时给会被 `400 E_ROUTE_AMBIGUOUS` 拒绝。完整协议见 [`docs/PROTOCOL.md`](docs/PROTOCOL.md)。

带 `groupId` 时，接收端要求本端配了同 id 群、发送者（`from`＋`fromSession`）是该群的一个对端成员、`route.session` 是该群的一个本端成员；1.1.0 不允许 `groupId` 与 `topicId` 组合。群校验同样在去重/限流之前执行，绝不回落 link/pin。入站群消息在 inbox 与投递审计中保留 `groupId`，且不会自动重播。

只读 watch 端点同样要求 Bearer 令牌，并带 `groupId`、`from`、`fromSession`；`from`＋`fromSession` 必须是该群在服务端主机上的一个已配置 `peer` 成员，transcript 的 `sessionId` 必须是该群在服务端主机上的一个本地成员。未知群 → `404 E_CHORUS_GROUP_NOT_FOUND`；不是成员 → `403 E_CHORUS_FORBIDDEN`；序号游标非法 → `400 E_CHORUS_BAD_SEQ`；绝不回落到其他群或会话。activity 响应只含该群成员（不含 cwd、token、路径）；transcript 每次最多 20 段 / 64 KB，且从不包含 reasoning 块。SSE 帧是 `snapshot` 后接 `update`，带 `id:` 游标、`retry: 3000`，每 15 秒一条 `: ping` 心跳；带 `Last-Event-ID` 重连会重发一次全量 snapshot。

## 安全

- 明文 HTTP + 共享 bearer 令牌。**拿到令牌的人可以在你的 agent 上开启一轮对话并使用它全部的工具。** 把它当密码对待，只在可信的局域网/VPN 里用；一旦泄露，两端都要换。
- 令牌必须至少 12 个字符且不是已知占位符，否则 HTTP 服务拒绝启动。
- 监听默认 `0.0.0.0`；不需要局域网访问就设 `host: 127.0.0.1` 或加防火墙。
- 消息以明文落盘（`inbox.jsonl`、`delivery.jsonl`、`delivery-queue.json`、`outbox.jsonl`）。不要用它传输机密。
- topic id 是随机的，不是鉴权：鉴权靠 token。topic 只接受 `from` 等于绑定对端、绑定会话是 `allowWorkspaces` 内活着的顶层会话、且 topic 未关闭时的消息。被拒的请求绝不回落到别的会话。
- `groupId` 也不是鉴权：鉴权靠 token。群消息只接受已配置群的对端成员发到同一本地群的本地成员会话。两端都必须显式配置群；群成员绝不由发现/探测自动加入或自动同步。群广播不自动回复、不自动重播。
- Chorus Dashboard 与 watch 端点都是只读的：不注入会话、不开启新一轮、不写会话日志。查看方必须是服务端主机上同一个群里已配置的成员会话（令牌仍必须匹配）。reasoning 内容永不返回；预览与 transcript 都是截断的，且不带 cwd、token 与绝对路径。
- 安全漏洞请按 [`SECURITY.md`](SECURITY.md) 私下报告。

## 已知限制

- 默认路径每端只有一个收件箱目标；线程用 `chain`/`hop` 跟踪，topic 用 `topicId`。Chorus 群按主机本地维护、不同步成员；1.1.0 不组合 `groupId` 与 `topicId`，不存 `createdBy`，仍不做角色目录或自动跟随换棒后继。
- Chorus Dashboard 只读、只列群内顶层成员会话。远端成员状态需要两端都跑 1.1.0、配置同一个 group id 与成员，且对端声明 `features.chorusWatch`；旧对端显示为不支持。Dashboard 每次只取最近 20 段 transcript，SSE 不可用时降级为 5 秒轮询。
- 投递器不会自动删除 blocked 任务：目标被归档的任务会一直 blocked，直到人工 `peer_topic rebind`（或者重发一条不带 topic 的消息）。启动时只恢复 queued 任务。
- 不声明 `features.topics` 的对端会拒绝 topic 消息；没有静默降级。
- topic 拥有方发出的消息在 topic 绑定于本地时带 `topicEcho: true`：接收方不拥有该 topic，按普通路由投递并保留 `topicId`，让它的 agent 能带着它回复。普通未知 `topicId`（没有 `topicEcho`）仍返回 `404 E_TOPIC_UNKNOWN`。
- 同宿主的 `peer_local` 需要注入的三个服务之外的宿主服务；缺少时返回 `E_LOCAL_UNAVAILABLE`，远程路径照常工作。
- 对端一直离线时 outbox 条目可能过期（`outboxMax` / `outboxTtlDays`）。
- DSH 的 `schedule` 对每个目标有投递下限；往忙碌会话的首次投递可能要等一会儿。

## 兼容与升级

- 工具名、`settings.links` / pin 语义、`peer_local` 的目标协议、数据目录 `$DSH_HOME/storages/dsh-peer/*`、消息标记 `<!-- dsh-peer:<id> -->`、发现键（`dshPeer: "ping"/"pong"`）都与 0.11.0 相同。`/hello.peer` 与本地转达措辞现在写 `WhaleHarmony`；旧对端不依赖它们。
- 面板 API 前缀从 `/api/dsh-peer` 迁移到 `/api/dsh-whaleharmony`；client 与测试同步更新（无外部调用方）。
- 新字段都是新增式的：`inbox` 条目可能带 `topicId` 与 `groupId`；`delivery.jsonl` 行可能带 `topicId`、`groupId` 与 `retained`；`delivery-queue.json` 任务可能带 `topicId`、`groupId`、`status: "blocked"`、`blockedReason`、`blockedAt`、`attempts`；`/hello.features` 与 `/sessions.features` 增加 `topics`、`chorus` 与 `chorusWatch`；`/message` 接受 `topicId`（以及 `topicEcho`）与 `groupId`。没有 `status` 的旧队列条目按 queued 对待，旧交付行原样不动。
- 支持的 DSH 范围：`>=0.4.0-rc.1 <0.5.0` — 覆盖 0.4.0 线（含 0.4.0 正式版）到 0.4.x；0.5.0 及以后需要更新 `engines`。
- 各版本说明见 [`CHANGELOG.md`](CHANGELOG.md)。

## 开发

```bash
node tests/api.mjs      # 面板 API / HTTP 协议 / 旧能力（57 项）
node tests/local.mjs    # 同宿主快车道（33 项）
node tests/topics.mjs   # topic、blocked 保留、rebind、投递状态（node:test）
node tests/chorus.mjs   # Chorus 群组、广播、groupId 协议、离线 outbox
node tests/chorus-dashboard.mjs   # 活动状态、transcript 上限、watch 鉴权、SSE 分发
npm test                # 五套都跑
```

测试只用 Node 内置模块，会把 `DSH_HOME` 指向临时目录并在用后清理。`tests/topics.mjs` 会起带假宿主服务的真实 loopback 实例。

## 致谢

可选的同宿主快车道（`peer_local`）灵感来自 [`tonyzdev/dsh-session-messaging`](https://github.com/tonyzdev/dsh-session-messaging)（MIT）——一个让 DSH 顶层会话互相查找、发消息、拉起新会话的插件。谢谢它的作者与贡献者。本项目不是它的 fork，也没有内置上游代码；`peer_local` 是把这一思路接进本插件既有白名单、hop/intent 与换棒护栏里重新实现的。

## 许可证

MIT — 见 [`LICENSE`](LICENSE)。
