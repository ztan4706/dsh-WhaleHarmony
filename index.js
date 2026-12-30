// dsh-whaleharmony — real-time agent messaging between two DSH instances on the same LAN.
//
// 设计要点：
//   * 每台各自跑一个 HTTP 服务（自己的端口、自己的令牌），不蹭 DSH 的 web 路由，
//     所以不经过 DSH 的登录鉴权，对端拿令牌就能发。
//   * 收到消息后**不自己拼会话事件**，而是借 schedule 服务的"投递"语义：
//     编辑一个常驻任务的 prompt，再 run 一次 —— 这是官方唯一的"把一段话投进
//     某个会话并唤起一轮（没有会话就创建）"的公开途径。
//   * 对外只暴露三个 agent 工具：peer_send / peer_list / peer_inbox。
//
// 配置（cordis.patch.yml 的 config）：
//   name    本端名字，对端用它来找你
//   port    本端监听端口（默认 45911）
//   token   共享令牌，两端必须一致；为空则服务不启动
//   peers   对端列表 [{ name, url, token? }]，url 形如 http://192.168.1.10:45911
//   target  消息落到哪：{ kind: 'new_once', cwd? } 或 { kind: 'session', sessionId }
//   discovery 是否开 UDP 发现（默认 true，端口 45912）
import http from 'node:http'
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalTransport, normalizeLocalConfig, LOCAL_TOOL } from './local-transport.js'
import {
  createSpecForDirectory,
  createSpecForSession,
  isWorkspaceV3Registry,
  normalizeTargetForV3,
  workspaceDirectory,
  workspaceDirectoryById,
} from './workspace-compat.js'
import {
  TOPIC_ERRORS,
  TOPIC_ID_MAX,
  TOPIC_MAX,
  addTopic,
  closeTopic,
  countTopics,
  emptyTopicsDoc,
  getTopic,
  listTopicEntries,
  newTopicId,
  newTopicRecord,
  normalizeTopicsDoc,
} from './topics.js'
import {
  CHORUS_BROADCAST_ID_MAX,
  CHORUS_ERRORS,
  CHORUS_GROUP_MAX,
  CHORUS_MEMBERS_MAX,
  CHORUS_MEMBERS_MIN,
  chorusError,
  chorusMessage,
  cleanGroupName,
  deriveBroadcastMessageId,
  isValidGroupId,
  memberKey,
  sanitizeChorusGroups,
  validBroadcastId,
} from './chorus.js'
import { createChorusStateStore } from './chorus-state.js'
import {
  CHORUS_WATCH_ERRORS,
  CHORUS_SSE_HEARTBEAT_MS,
  CHORUS_SSE_RETRY_MS,
  CHORUS_SSE_MAX_DOWNSTREAM,
  CHORUS_SSE_MAX_UPSTREAM,
  authorizePeerWatch,
  parseSeqParam,
  buildTranscript,
  readSessionEvents,
  boundSseFrame,
  sseComment,
  sseRetry,
} from './chorus-watch.js'

export const name = 'dsh-whaleharmony'
// webServer 是设置面板那几条 /api/dsh-whaleharmony 路由的宿主（见文件末尾「面板 API」）。
// 2026-12-07：webServer 不再硬依赖——headless / CLI profile 也要能收发；
// 没有面板接口只丢设置页，不影响 /message 与工具。
export const inject = ['tools', 'schedule', 'sessions']

const MAX_BODY = 256 * 1024
const MAX_TEXT = 24 * 1024
const INBOX_MAX = 100
const DISCOVERY_PORT = 45912
const MAX_HOP = 2

// 收件箱落盘：$DSH_HOME/storages/dsh-peer/inbox.jsonl（重启后靠它接上）
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const STORE_DIR = path.join(DSH_HOME, 'storages', 'dsh-peer')
const STORE_FILE = path.join(STORE_DIR, 'inbox.jsonl')
const SETTINGS_FILE = path.join(STORE_DIR, 'settings.json')
// B 块（固定收件会话 + 阈值接力）写在这里；面板的「最近一次交接」读它最后一行。
const HANDOFFS_FILE = path.join(STORE_DIR, 'handoffs.jsonl')
// 每条 peer 消息的投递结果（2026-11-29 加的：inbox 有、会话没有、两端都不报错，就是缺这一行）
const DELIVERY_FILE = path.join(STORE_DIR, 'delivery.jsonl')
// 2026-12-07：待投递队列落盘。以前只放内存，进程重启后「已回 200 的消息」永远不投。
const QUEUE_FILE = path.join(STORE_DIR, 'delivery-queue.json')
// 0.4.21：发送端发件箱（对端离线/超时/5xx 也不丢话）、跨重启去重表、语义类失败的死信。
const OUTBOX_FILE = path.join(STORE_DIR, 'outbox.jsonl')
const SEEN_FILE = path.join(STORE_DIR, 'seen.json')
const DEAD_LETTER_FILE = path.join(STORE_DIR, 'dead-letter.jsonl')
// 1.0.0: topic bindings live next to the other plugin state (legacy data directory).
const TOPICS_FILE = path.join(STORE_DIR, 'topics.json')
const SEEN_MAX = 2000

// 本插件版本（面板显示、/hello 给对端看）。
// ESM 下 import.meta.url 指向本文件，readFileSync 认 URL 对象；读不到就当 0.0.0，
// 不让「版本号读不出来」把插件启动搞挂。
const PLUGIN_VERSION = (() => {
  try {
    const raw = fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')
    const v = JSON.parse(raw)?.version
    return typeof v === 'string' && v ? v : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

function iso() {
  return new Date().toISOString()
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''))
  const y = Buffer.from(String(b ?? ''))
  if (x.length !== y.length || x.length === 0) return false
  return crypto.timingSafeEqual(x, y)
}

// 0.4.21：跨进程安全的小文件工具。DSH 桌面/网页/headless 可能共用同一份 STORE_DIR，
// 新文件（outbox / seen / dead-letter）从第一天就走「锁 + temp + rename」，不等 0.4.22 的 ownerHost。
function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isFinite(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch {
    return false
  }
}

function sleepSync(ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    /* 毫秒级的小等待，只在锁竞争时用 */
  }
}

/** 抢 `<file>.lock`（wx 创建）；进程没了或超过 ttl 视为残留。返回 release，抢不到返回 null。 */
function acquireFileLock(file, ttlMs = 15_000) {
  const lock = `${file}.lock`
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.mkdirSync(STORE_DIR, { recursive: true })
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() }), {
        flag: 'wx',
        encoding: 'utf8',
        mode: 0o600,
      })
      return () => {
        try {
          fs.unlinkSync(lock)
        } catch {
          /* 已经没了就算了 */
        }
      }
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      let stale = false
      try {
        const cur = JSON.parse(fs.readFileSync(lock, 'utf8'))
        stale = !cur || Date.now() - Number(cur.at || 0) > ttlMs || !pidAlive(cur.pid)
      } catch {
        stale = true // 锁文件坏了：当残留处理
      }
      if (stale) {
        try {
          fs.unlinkSync(lock)
        } catch {
          /* ignore */
        }
        continue
      }
      sleepSync(30 + attempt * 40)
    }
  }
  return null
}

function atomicWriteText(file, text) {
  fs.mkdirSync(STORE_DIR, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, file)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text.trim()) return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch (err) {
        reject(new Error(`invalid JSON: ${err.message}`))
      }
    })
    req.on('error', reject)
  })
}

export function apply(ctx, config = {}) {
  const log = (...args) => {
    try {
      ;(ctx.logger?.info ?? console.log)(...args)
    } catch {
      /* 日志失败不影响主流程 */
    }
  }
  const warn = (...args) => {
    try {
      ;(ctx.logger?.warn ?? console.warn)(...args)
    } catch {
      /* ignore */
    }
  }

  const selfName = String(config.name || '').trim() || 'dsh-whaleharmony'
  // 0.4.22：本宿主的 host id。desktop / web 两个宿主共用一份 STORE_DIR 与 schedule.json 时，
  // 用它认领任务与队列条目：只改/只清自己建的，别人的留着。
  // The host id must stay stable across restarts: a per-process random id would never
  // match the recorded owner again and every restart would leave another placeholder
  // inbox task behind. It comes from state.json (falling back to the old taskOwner).
  let hostId = crypto.randomUUID()
  let hostShort = hostId.slice(0, 8)
  const port = Number(config.port) || 45911
  const host = String(config.host || '0.0.0.0')
  const token = String(config.token || '')
  const peers = Array.isArray(config.peers) ? config.peers : []
  const target = config.target && typeof config.target === 'object' ? config.target : { kind: 'new_once' }
  const discovery = config.discovery !== false
  // 防打乒乓：默认「不需要回复」，并且每个对端每小时最多投递这么多条。
  const maxPerHour = Number(config.maxPerHour) > 0 ? Number(config.maxPerHour) : 20
  const rate = new Map() // from -> 时间戳数组


  const maxHop = Number(config.maxHop) > 0 ? Math.floor(Number(config.maxHop)) : MAX_HOP

  // 收件箱：内存里留最近 INBOX_MAX 条，盘上是只追加的 jsonl。
  // 2026-11-27 压测发现的第一个设计问题——重启后 peer_inbox 清空；
  // 现在启动时把盘上的捞回来，id 也一起恢复（去重不因重启失效）。
  const inbox = []
  const seen = new Set()
  // 0.4.21：seen 落盘 LRU（跨重启有效）。seen 负责快查，seenIds/seenOrigins 负责顺序与落盘。
  const seenIds = []
  const seenOrigins = []

  function persist(item) {
    try {
      fs.mkdirSync(STORE_DIR, { recursive: true })
      fs.appendFileSync(STORE_FILE, JSON.stringify(item) + '\n', 'utf8')
    } catch (err) {
      warn(`[dsh-whaleharmony] 收件箱写盘失败：${err.message}`)
    }
  }

  function loadInbox() {
    let raw = ''
    try {
      raw = fs.readFileSync(STORE_FILE, 'utf8')
    } catch (err) {
      if (err.code !== 'ENOENT') warn(`[dsh-whaleharmony] 收件箱读盘失败：${err.message}`)
      return
    }
    const rows = []
    for (const line of raw.split('\n')) {
      const s = line.trim()
      if (!s) continue
      try {
        const m = JSON.parse(s)
        if (m && m.id && m.text) rows.push(m)
      } catch {
        /* 坏行跳过，不影响其他 */
      }
    }
    const tail = rows.slice(-INBOX_MAX)
    for (const m of tail) {
      inbox.push(m)
      seen.add(m.id)
    }
    // 文件长过两倍就压一次，免得一年后读几万行
    if (rows.length > INBOX_MAX * 2) {
      try {
        fs.writeFileSync(STORE_FILE, tail.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8')
      } catch (err) {
        warn(`[dsh-whaleharmony] 收件箱压缩失败：${err.message}`)
      }
    }
    if (tail.length) log(`[dsh-whaleharmony] 收件箱从盘上接上 ${tail.length} 条（${STORE_FILE}）`)
  }

  loadInbox()

  // 0.4.21：跨重启去重表。seen.json = { ids: [...], origins: [...] }，各自 LRU SEEN_MAX。
  // 0.4.9 之前只存在内存里：重启即丢，满 2000 条整个清空——和 PROTOCOL.md「相同 id 视为重复」
  // 的承诺对不上。这里一并修掉。
  function trimPush(list, value, max) {
    const i = list.indexOf(value)
    if (i >= 0) list.splice(i, 1)
    list.push(value)
    if (list.length > max) list.splice(0, list.length - max)
  }

  function loadSeen() {
    try {
      const obj = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'))
      for (const id of Array.isArray(obj?.ids) ? obj.ids : []) {
        if (typeof id !== 'string' || !id) continue
        seen.add(id)
        if (!seenIds.includes(id)) seenIds.push(id)
      }
      for (const o of Array.isArray(obj?.origins) ? obj.origins : []) {
        if (typeof o === 'string' && o) trimPush(seenOrigins, o, SEEN_MAX)
      }
    } catch (err) {
      if (err.code !== 'ENOENT') warn(`[dsh-whaleharmony] 去重表读不出来（按空的算）：${err.message}`)
    }
    // 收件箱里恢复出来的 id 也并进去重表（重启后不重复投）。
    for (const m of inbox) trimPush(seenIds, m.id, SEEN_MAX)
    if (seenIds.length > SEEN_MAX) seenIds.splice(0, seenIds.length - SEEN_MAX)
    if (seenIds.length || seenOrigins.length) {
      log(`[dsh-whaleharmony] 去重表接上 ${seenIds.length} 条 id / ${seenOrigins.length} 个 origin（${SEEN_FILE}）`)
    }
  }

  loadSeen()

  function persistSeen() {
    const release = acquireFileLock(SEEN_FILE)
    if (!release) {
      warn('[dsh-whaleharmony] 去重表被另一个进程锁着，这次没落盘（内存里已经去重）')
      return
    }
    try {
      atomicWriteText(SEEN_FILE, JSON.stringify({ ids: seenIds, origins: seenOrigins }) + '\n')
    } catch (err) {
      warn(`[dsh-whaleharmony] 去重表写盘失败：${err.message}`)
    } finally {
      release()
    }
  }

  function hasSeen(id) {
    return Boolean(id) && seen.has(id)
  }

  function addSeen(id) {
    if (!id || seen.has(id)) return false
    seen.add(id)
    trimPush(seenIds, id, SEEN_MAX)
    return true
  }

  function hasOrigin(origin) {
    return Boolean(origin) && seenOrigins.includes(origin)
  }

  function addOrigin(origin) {
    if (!origin || seenOrigins.includes(origin)) return false
    trimPush(seenOrigins, origin, SEEN_MAX)
    return true
  }

  // Settings (the panel and peer_set_defaults edit the same file)
  //   spawnPreset       拉起的会话用哪个 Agent 预设（空 = 跟当前会话）
  //   spawnReadBoot     拉起后先读 BOOT.md（默认 true；关掉就是纯 DSH 默认助手）
  //   defaultWorkspace  拉起的会话落在哪个工作区
  //   targetSessionId   B 块要钉住的收件会话（null = 还没钉）
  //   contextBudget     压力尺子的分母（默认 50 万，跟 上下文阈值.md 一致；不按物理窗口算）
  //   handoffWarn       动笔线百分比（默认 60）
  //   handoffHard       硬线百分比（默认 65：插件自己写交接、起接班、改钉）
  //   handoffDir        交接文件写到哪（空 = $DSH_HOME/storages/dsh-peer/handoffs）
  const settings = {
    spawnPreset: '',
    spawnReadBoot: true,
    defaultWorkspace: '',
    targetSessionId: null,
    contextBudget: 500_000,
    handoffWarn: 60,
    handoffHard: 65,
    handoffDir: '',
    deliveryRetryMs: 600_000,
    // peer 自己那套「到线改钉」的开关（2026-11-29 加）：
    //   'auto'（默认）：本机装了 dsh-handoff 就让位，没有才自己做
    //   'on'  ：不管有没有 dsh-handoff，都自己做
    //   'off' ：永不做（dsh-handoff 装进来时也会把这里改成 off）
    handoff: 'auto',
    // DSH schedule 对同一任务有 60 秒投递地板（dsh-schedule MIN_DELIVERY_INTERVAL_MS）；
    // 重试间隔不能比它短，否则每 5 秒一次只是在撞墙。测试里会调小。
    minRunIntervalMs: Number(config.minRunIntervalMs) >= 50 ? Number(config.minRunIntervalMs) : 60_000,
    // 按会话的回跳上限（2026-12-07 加）：{ [sessionId]: 整数 }。
    // 只对「钉住的收件会话」那一格生效——收到消息时按它的值算上限；没设过就回落到 config.maxHop。
    // Stored here rather than in config: tuned per session from the panel, not host config.
    hopLimits: {},
    // 0.5.0：1:1 链接表。一条链接＝一个对端 + 一个本地会话（+ 可选的对端会话提示）。
    // [{ id, peer, local, remoteHint?, ownerHost, createdAt }]
    links: [],
    // 1.1.0 Chorus：本机维护的群表。每台主机的 chorusGroups 独立，不自动同步。
    // [{ id, name, createdAt, updatedAt, members:[{kind:'local'|'peer', peer?, sessionId}] }]
    chorusGroups: [],
    // 0.5.0：定向投递的工作区白名单。空＝禁止任何定向（默认关闭）。
    allowWorkspaces: [],
  }

  /**
   * Read settings. `reason` only goes into the heal audit, to tell "startup read" from
   * "reload triggered by an external change". Three hard constraints:
   *   ① **stat 在读之前**——否则读的半途别人 rename 了新文件，会记上新 mtime 却拿着旧内容，之后再也不会重载；
   *   ② **失败也推进 marker**（只 warn 一次），不然坏文件会让热路径每条消息都重试＋刷日志；
   *   ③ **解析失败保留内存现值**，绝不把设置清成默认值。
   */
  function loadSettings(reason = 'startup') {
    const before = statMtime(SETTINGS_FILE)
    let raw = null
    try {
      raw = fs.readFileSync(SETTINGS_FILE, 'utf8')
    } catch (err) {
      lastSettingsMtime = before
      if (err.code !== 'ENOENT') warn(`[dsh-whaleharmony] settings.json 读不了（保留内存现值，不清空）：${err.message}`)
      return false
    }
    try {
      const obj = JSON.parse(raw)
      if (!obj || typeof obj !== 'object') throw new Error('顶层不是对象')
      Object.assign(settings, obj)
      budgetExplicit = Number(settings.contextBudget) > 0
      lastSettingsMtime = before
      healHandoffThresholds(reason)
      return true
    } catch (err) {
      lastSettingsMtime = before
      warn(`[dsh-whaleharmony] settings.json 解析失败（保留内存现值，不清空）：${err.message}`)
      return false
    }
  }

  /**
   * Hot-path reload. When another process (panel, another host) wrote settings.json,
   * 这里把改动吃进内存——mtime 没变就当没事，**不读盘**。
   */
  function maybeReloadSettings(reason = 'reload') {
    const now = statMtime(SETTINGS_FILE)
    if (now == null || now === lastSettingsMtime) return false
    return loadSettings(reason)
  }

  // Which denominator applies: distinguish an explicit contextBudget from the built-in default.
  // If the key is absent, use the session window; if present, use it and say so in the injected text.
  let budgetExplicit = false

  // Decimal formatting: a 1024 divisor would show a 500000 budget as "488k".
  function fmtK(n) {
    return n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n))
  }

  /** Return the denominator together with its basis so readers know which one applies. */
  function denominatorOf(p) {
    const explicit = Number(settings.contextBudget)
    if (budgetExplicit && Number.isFinite(explicit) && explicit > 0) {
      return { win: explicit, basis: `预算 ${fmtK(explicit)}` }
    }
    const w = Number(p?.windowTokens ?? p?.window ?? p?.contextWindow)
    if (Number.isFinite(w) && w > 0) return { win: w, basis: `窗口 ${fmtK(w)}` }
    return { win: 500_000, basis: `预算 ${fmtK(500_000)}` }
  }

  function appendAudit(rec) {
    try {
      fs.mkdirSync(STORE_DIR, { recursive: true })
      fs.appendFileSync(DELIVERY_FILE, `${JSON.stringify({ ts: new Date().toISOString(), ...rec })}\n`, 'utf8')
    } catch (err) {
      warn(`[dsh-whaleharmony] 审计记录写不进去：${err.message}`)
    }
  }

  /**
   * Thresholds > 100 are treated as an emergency lift: restore the 60/65 defaults and
   * leave an audit row. A lifted threshold is not a switch; leaving it in the config
   * would surprise the next reader, so the plugin heals itself.
   */
  function healHandoffThresholds(reason) {
    const warnV = Number(settings.handoffWarn)
    const hardV = Number(settings.handoffHard)
    const lifted = (Number.isFinite(warnV) && warnV > 100) || (Number.isFinite(hardV) && hardV > 100)
    if (!lifted) return false
    const from = { handoffWarn: settings.handoffWarn, handoffHard: settings.handoffHard }
    const to = { handoffWarn: 60, handoffHard: 65 }
    saveSettings(to)
    appendAudit({ type: 'settings-restore', reason, from, to })
    warn(`[dsh-whaleharmony] 交接阈值是 ${from.handoffWarn}/${from.handoffHard}（应急抬线值），已还原 60/65（${reason}）`)
    return true
  }

  let lastSettingsMtime = null
  function statMtime(file) {
    try {
      return fs.statSync(file).mtimeMs
    } catch {
      return null
    }
  }

  /**
   * 0.4.22：settings 写盘改成「锁 → 重读磁盘 → 应用 patch → temp+rename → 回填内存」。
   * patch 可以是对象，也可以是 (disk) => patch 函数（改嵌套字段用它，避免拿旧快照盖掉别人的改动）。
   * 锁拿不到就不写：宁可这次不生效，也不覆盖另一个宿主的设置。
   */
  function saveSettings(patchOrFn) {
    const release = acquireFileLock(SETTINGS_FILE)
    if (!release) {
      warn('[dsh-whaleharmony] settings.json 被另一个进程锁着，这次没写盘（不覆盖别人的设置）')
      return { ...settings }
    }
    try {
      const mtime = statMtime(SETTINGS_FILE)
      if (lastSettingsMtime != null && mtime != null && mtime !== lastSettingsMtime) {
        log('[dsh-whaleharmony] settings.json 被别的进程改过，按磁盘内容合并后再写')
      }
      let disk = {}
      try {
        const obj = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
        if (obj && typeof obj === 'object') disk = obj
      } catch (err) {
        if (err.code !== 'ENOENT') warn(`[dsh-whaleharmony] settings.json 读不出来，按空盘合并：${err.message}`)
      }
      const patch = typeof patchOrFn === 'function' ? patchOrFn({ ...disk }) : patchOrFn
      const next = { ...disk, ...patch }
      atomicWriteText(SETTINGS_FILE, JSON.stringify(next, null, 2) + '\n')
      lastSettingsMtime = statMtime(SETTINGS_FILE)
      Object.assign(settings, next)
    } catch (err) {
      warn(`[dsh-whaleharmony] 设置写盘失败：${err.message}`)
    } finally {
      release()
    }
    return { ...settings }
  }

  loadSettings()

  // ---------------------------------------------------------------- 1.0.0 topics
  // topics.json (in the legacy storages/dsh-peer directory) binds one peer to one local
  // top-level session. Writes take a file lock and land atomically (temp + rename).
  let topicsDoc = emptyTopicsDoc()

  function backupCorruptTopics() {
    const stamp = Date.now()
    const backup = `${TOPICS_FILE}.corrupt-${stamp}`
    try {
      fs.renameSync(TOPICS_FILE, backup)
    } catch (err) {
      try {
        fs.copyFileSync(TOPICS_FILE, backup)
        fs.unlinkSync(TOPICS_FILE)
      } catch {
        warn(`[dsh-whaleharmony] topics.json could not be backed up: ${err?.message ?? err}`)
      }
    }
    warn(`[dsh-whaleharmony] topics.json is corrupt; moved to ${backup} and continuing with an empty table`)
  }

  /** Read topics.json for a lookup. Corrupt content is backed up and treated as empty. */
  function readTopicsFile() {
    let raw = ''
    try {
      raw = fs.readFileSync(TOPICS_FILE, 'utf8')
    } catch (err) {
      if (err.code !== 'ENOENT') warn(`[dsh-whaleharmony] topics.json could not be read: ${err.message}`)
      return emptyTopicsDoc()
    }
    let parsed = null
    try {
      parsed = normalizeTopicsDoc(JSON.parse(raw))
    } catch {
      parsed = null
    }
    if (!parsed) {
      backupCorruptTopics()
      return emptyTopicsDoc()
    }
    return parsed
  }

  function loadTopics() {
    topicsDoc = readTopicsFile()
    const total = countTopics(topicsDoc)
    if (total) log(`[dsh-whaleharmony] loaded ${total} topic binding(s) from ${TOPICS_FILE}`)
  }

  loadTopics()

  /** Fresh view of the topic table (another host process may have written it). */
  function currentTopics() {
    try {
      const raw = fs.readFileSync(TOPICS_FILE, 'utf8')
      const parsed = normalizeTopicsDoc(JSON.parse(raw))
      if (parsed) {
        topicsDoc = parsed
        return parsed
      }
      backupCorruptTopics()
      topicsDoc = emptyTopicsDoc()
      return topicsDoc
    } catch (err) {
      if (err && err.code === 'ENOENT') return topicsDoc
      return topicsDoc
    }
  }

  function topicLockedError() {
    const err = new Error('E_TOPIC_LOCKED: topics.json is locked by another process')
    err.code = 'E_TOPIC_LOCKED'
    return err
  }

  /**
   * Read-modify-write topics.json under the file lock. The mutator receives the
   * on-disk document and returns { doc, value }; throwing aborts without writing.
   */
  function mutateTopics(mutator) {
    const release = acquireFileLock(TOPICS_FILE)
    if (!release) throw topicLockedError()
    try {
      let doc = topicsDoc
      let raw = null
      try {
        raw = fs.readFileSync(TOPICS_FILE, 'utf8')
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err
        raw = null
      }
      if (raw !== null) {
        let parsed = null
        try {
          parsed = normalizeTopicsDoc(JSON.parse(raw))
        } catch {
          parsed = null
        }
        if (parsed) {
          doc = parsed
        } else {
          backupCorruptTopics()
          doc = emptyTopicsDoc()
        }
      }
      const result = mutator(doc)
      if (result && result.doc) {
        atomicWriteText(TOPICS_FILE, JSON.stringify(result.doc, null, 2) + '\n')
        topicsDoc = result.doc
      }
      return result
    } finally {
      release()
    }
  }

  function topicError(code, message) {
    const err = new Error(`${code}: ${message}`)
    err.code = code
    return err
  }

  /** Count blocked delivery jobs that still belong to one topic. */
  function pendingBlocksFor(topicId) {
    let n = 0
    for (const job of queue) {
      if (job && job.topicId === topicId && job.status === 'blocked') n += 1
    }
    return n
  }

  function topicView(id, record) {
    return {
      id,
      peer: record.peer,
      localSessionId: record.localSessionId,
      workspace: record.workspace ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      closedAt: record.closedAt ?? null,
      pendingBlocks: pendingBlocksFor(id),
    }
  }

  /** Canonical existing directory: realpath + case-normalized key (Windows). */
  function canonicalDir(value) {
    const raw = typeof value === 'string' ? value.trim() : ''
    if (!raw || !path.isAbsolute(raw)) return null
    try {
      if (!fs.statSync(raw).isDirectory()) return null
      const canonical = fs.realpathSync(raw)
      return { path: canonical, key: normPath(canonical) }
    } catch {
      return null
    }
  }

  function topicInside(rootKey, targetKey) {
    if (!rootKey || !targetKey) return false
    if (rootKey === targetKey) return true
    if (rootKey === '/' || rootKey === '\\') return targetKey.startsWith(rootKey)
    return targetKey.startsWith(rootKey + path.sep)
  }

  function archivedIdsOf() {
    try {
      const registry = workspaceRegistryNow()
      if (!registry) return null
      const value = registry.archivedSessionIds
      const ids = typeof value === 'function' ? value.call(registry) : value
      return Array.isArray(ids) ? ids.map(String) : null
    } catch {
      return null
    }
  }

  function sessionIsArchived(sessionId, live) {
    if (live && (live.archived === true || live.status === 'archived' || live.header?.archived === true)) return true
    const ids = archivedIdsOf()
    return Boolean(ids && ids.includes(String(sessionId)))
  }

  function sessionIsSubagent(live) {
    const header = live && live.header && typeof live.header === 'object' ? live.header : live
    if (!header || typeof header !== 'object') return false
    return header.origin === 'subagent' || Number(header.delegationDepth ?? 0) > 0
  }

  function sessionCwdOf(live) {
    const header = live && live.header && typeof live.header === 'object' ? live.header : null
    const cwd = header?.cwd ?? live?.cwd ?? live?.workspace ?? null
    return typeof cwd === 'string' ? cwd : null
  }

  function allowedTopicRoots() {
    const allow = Array.isArray(settings.allowWorkspaces) ? settings.allowWorkspaces : []
    const roots = []
    for (const item of allow) {
      const dir = canonicalDir(String(item ?? ''))
      if (dir && !roots.some((r) => r.key === dir.key)) roots.push(dir)
    }
    return roots
  }

  /** Accept a full live session id, or a unique 8-char short code, as the target. */
  function resolveTopicSessionId(raw) {
    const want = String(raw ?? '').trim()
    if (!want) return ''
    const live = liveSessionList()
    if (live.some((s) => String(s.id) === want)) return want
    const hits = live.filter((s) => shortOf(s.id) === want)
    return hits.length === 1 ? String(hits[0].id) : want
  }

  /**
   * Validate a topic target: a live top-level (non-subagent) session whose canonical
   * cwd is inside settings.allowWorkspaces. Fails closed on anything else.
   */
  function inspectTopicTarget(sessionId) {
    const id = String(sessionId ?? '').trim()
    let live = null
    try {
      live = id ? ctx.sessions?.get?.(id) ?? null : null
    } catch {
      live = null
    }
    if (sessionIsArchived(id, live)) {
      return {
        ok: false,
        archived: true,
        code: 'E_TOPIC_TARGET_ARCHIVED',
        reason: 'Topic target session is archived',
      }
    }
    if (!live) {
      return { ok: false, archived: false, code: 'E_TOPIC_FORBIDDEN', reason: 'Topic target session is not active' }
    }
    if (sessionIsSubagent(live)) {
      return {
        ok: false,
        archived: false,
        code: 'E_TOPIC_FORBIDDEN',
        reason: 'Topic target session is not a top-level session',
      }
    }
    const dir = canonicalDir(sessionCwdOf(live))
    const roots = allowedTopicRoots()
    if (!dir || !roots.some((r) => topicInside(r.key, dir.key))) {
      return {
        ok: false,
        archived: false,
        code: 'E_TOPIC_FORBIDDEN',
        reason: 'Topic target session is outside allowWorkspaces',
      }
    }
    return { ok: true, archived: false, code: null, reason: null, sessionId: id, workspace: dir.path }
  }

  // ---------------------------------------------------------------- 0.5.0 链接表与定向路由
  const linkRows = () => (Array.isArray(settings.links) ? settings.links : [])
  const listLinks = () => linkRows().map((l) => ({ ...l }))

  /**
   * 收消息时按「来源对端 + 来源会话」找链接。
   * A misrouting fix: both sides may hold a full id or an 8-char short code. Comparing
   * them with `===` meant a full id never matched a short remoteHint, so every message
   * fell into `rows[0]`. Now both sides are compared as short codes; if nothing
   * matches, use the peer's default link (empty remoteHint), otherwise return null and
   * let the pin/default target decide. Never fall back to rows[0].
   */
  function findLink(fromPeer, fromSession) {
    const peer = String(fromPeer || '')
    const sess = shortOf(fromSession)
    const rows = linkRows().filter((l) => l && String(l.peer) === peer && l.local)
    if (!rows.length) return null
    if (sess) {
      const exact = rows.find((l) => shortOf(l.remoteHint) === sess)
      if (exact) return exact
    }
    return rows.find((l) => !shortOf(l.remoteHint)) || null
  }

  // ---------------------------------------------------------------- 0.6.0 跨端接链（面板「链接」页）
  // 一条链接 = 「本端某个会话」⇄「对端某个会话」。两端的 settings.links 各存自己那一半，
  // 靠 remoteHint（对端会话的 8 位短码）对齐。面板从一个入口发起，对端要么绑已有会话、要么现建一个。
  const PROJ_DIR = path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions')

  const shortOf = (id) => {
    const s = String(id || '')
    return (s.startsWith('session-') ? s.slice(8) : s).slice(0, 8)
  }

  /** GUI 里显示的标题 / 预设住在 projcache：<DSH_HOME>/storages/session_projcache/sessions/<id>.json */
  function projVal(sessionId, key) {
    if (!sessionId) return ''
    try {
      const obj = JSON.parse(fs.readFileSync(path.join(PROJ_DIR, `${sessionId}.json`), 'utf8'))
      const rows = (obj && obj.record && obj.record.rows) || (obj && obj.rows) || {}
      const cell = rows[key]
      return cell && typeof cell === 'object' ? String(cell.val || '').trim() : ''
    } catch {
      return ''
    }
  }

  const sessionTitleOf = (sessionId) => projVal(sessionId, 'title') || shortOf(sessionId)

  function liveSessionList() {
    try {
      return (ctx.sessions?.list?.() || []).map((s) => s)
    } catch (err) {
      warn(`[dsh-whaleharmony] 列不出本端会话：${err.message}`)
      return []
    }
  }

  /** 收到的是全 id 或 8 位短码，都认；只在活会话里找（归档的会话不能接链接）。 */
  function resolveLocalSession(want) {
    const s = String(want || '').trim()
    if (!s) return ''
    const rows = liveSessionList()
    const exact = rows.find((x) => String(x.id) === s)
    if (exact) return String(exact.id)
    const hit = rows.find((x) => shortOf(x.id) === s)
    return hit ? String(hit.id) : ''
  }

  /** 本端会话 + 它们已经挂在哪些链接上（面板左列用）。 */
  function localSessionRows() {
    const links = linkRows()
    return liveSessionList().map((s) => {
      const id = String(s.id)
      return {
        id,
        short: shortOf(id),
        title: sessionTitleOf(id),
        preset: projVal(id, 'agentPreset') || String(s.header?.agentPreset || ''),
        busy: agentStatus.get(id) === 'running',
        pinned: activeSessionId() === id,
        links: links
          .filter((l) => l && String(l.local) === id)
          .map((l) => ({ id: l.id, peer: l.peer, remoteHint: l.remoteHint || null, remoteLabel: l.remoteLabel || null })),
      }
    })
  }

  // ---------------------------------------------------------------- 1.1.0 Chorus groups
  function chorusGroups() {
    return sanitizeChorusGroups(settings.chorusGroups, CHORUS_GROUP_MAX)
  }

  // ---------------------------------------------------------------- 1.1.0 phase 2: read-only Chorus dashboard
  const chorusState = createChorusStateStore()
  const chorusPanelSubs = new Map() // groupId -> Set<sub> (browser SSE)
  const chorusPeerSubs = new Map() // groupId -> Set<sub> (cross-host SSE served to viewers)
  const chorusUpstreams = new Map() // `${groupId}|${peer}` -> watcher
  const chorusSupervisors = new Map() // groupId -> interval
  const chorusPushTimers = new Map() // groupId -> debounce timer
  let chorusDownstreamCount = 0
  let chorusPeerStreamCount = 0
  let chorusProbeCache = { at: 0, rows: null, inflight: null }

  function chorusMemberViewKey(m) {
    return m && m.kind === 'peer' ? `peer:${m.peer}:${m.sessionId}` : `local:${m?.sessionId}`
  }

  /** /hello probes shared for 5s with one in-flight request (phase 1 review P3-7). */
  async function probePeersCached(force = false) {
    const nowMs = Date.now()
    if (!force && chorusProbeCache.rows && nowMs - chorusProbeCache.at < 5000) return chorusProbeCache.rows
    if (chorusProbeCache.inflight) return chorusProbeCache.inflight
    const run = probePeers()
      .then((rows) => {
        chorusProbeCache = { at: Date.now(), rows, inflight: null }
        return rows
      })
      .catch((err) => {
        chorusProbeCache.inflight = null
        throw err
      })
    chorusProbeCache.inflight = run
    return run
  }

  async function chorusPreviewOf(sessionId) {
    try {
      const events = await readSessionEvents(ctx.get?.('sessionPersistence'), sessionId, 40)
      const { segments } = buildTranscript(events, { limit: 1 })
      const seg = segments[segments.length - 1]
      if (!seg) return null
      const clipped = seg.text.length > 240
      return {
        role: seg.role,
        text: clipped ? seg.text.slice(0, 240) : seg.text,
        truncated: clipped || Boolean(seg.truncated),
        at: seg.at ?? null,
      }
    } catch {
      return null
    }
  }

  async function chorusLocalMemberView(member) {
    const id = String(member.sessionId)
    let live = null
    try {
      live = ctx.sessions?.get?.(id) ?? null
    } catch {
      live = null
    }
    let view
    if (!live || sessionIsArchived(id, live)) {
      view = {
        presence: 'offline',
        state: 'offline',
        detail: { toolName: null, waitKind: null, since: null },
        asOf: iso(),
        seq: null,
        stale: true,
      }
    } else {
      const snap = chorusState.snapshot(id)
      view = {
        presence: 'online',
        state: snap.state,
        detail: snap.detail,
        asOf: snap.asOf,
        seq: snap.seq,
        stale: snap.stale,
      }
    }
    const preview = view.presence === 'online' ? await chorusPreviewOf(id) : null
    return {
      kind: 'local',
      peer: null,
      sessionId: id,
      short: shortOf(id),
      title: sessionTitleOf(id),
      host: selfName,
      ...view,
      preview,
    }
  }

  function chorusPeerMemberView(groupId, member, peerMeta) {
    const watcher = chorusUpstreams.get(`${groupId}|${member.peer}`)
    const found = watcher && watcher.meta.online ? watcher.members.get(member.sessionId) : null
    if (found) {
      return {
        kind: 'peer',
        peer: member.peer,
        sessionId: member.sessionId,
        short: found.short || shortOf(member.sessionId),
        title: found.title || shortOf(member.sessionId),
        host: member.peer,
        presence: found.presence || 'online',
        state: found.state || 'unknown',
        detail: found.detail && typeof found.detail === 'object'
          ? { toolName: found.detail.toolName ?? null, waitKind: found.detail.waitKind ?? null, since: found.detail.since ?? null }
          : { toolName: null, waitKind: null, since: null },
        asOf: found.asOf || iso(),
        seq: found.seq ?? null,
        stale: Boolean(found.stale),
        preview: found.preview ?? null,
      }
    }
    return {
      kind: 'peer',
      peer: member.peer,
      sessionId: member.sessionId,
      short: shortOf(member.sessionId),
      title: shortOf(member.sessionId),
      host: member.peer,
      presence: peerMeta ? (peerMeta.online === true ? 'online' : 'offline') : 'unknown',
      state: 'unknown',
      detail: { toolName: null, waitKind: null, since: null },
      asOf: iso(),
      seq: null,
      stale: true,
      preview: null,
    }
  }

  async function chorusPeersMeta(force = false) {
    let rows = []
    try {
      rows = await probePeersCached(force)
    } catch {
      rows = []
    }
    return rows.map((r) => ({
      name: r.name,
      online: r.online === true,
      chorusWatch: !!(r.online === true && r.remoteFeatures && r.remoteFeatures.chorusWatch === true),
      error: r.error || null,
    }))
  }

  async function chorusActivitySnapshot(groupId) {
    maybeReloadSettings('chorus-activity')
    const group = chorusGroups().find((g) => g.id === groupId)
    if (!group) return null
    const peersMeta = await chorusPeersMeta()
    const byName = new Map(peersMeta.map((p) => [p.name, p]))
    const members = []
    for (const m of group.members) {
      if (m.kind === 'local') members.push(await chorusLocalMemberView(m))
      else members.push(chorusPeerMemberView(groupId, m, byName.get(m.peer)))
    }
    return { ok: true, groupId, asOf: iso(), ttlMs: chorusState.ttlMs, members, peers: peersMeta }
  }

  function chorusSseHeaders(res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
  }

  function chorusAddSubscriber(map, groupId, req, res, kind) {
    const sub = {
      res,
      groupId,
      kind,
      state: null,
      lastExtra: null,
      id: 0,
      closed: false,
      heartbeat: null,
      cleanup: null,
    }
    if (kind === 'panel') chorusDownstreamCount += 1
    else chorusPeerStreamCount += 1
    sub.write = (text) => {
      if (sub.closed) return
      try {
        res.write(text)
      } catch {
        if (sub.cleanup) sub.cleanup()
      }
    }
    let set = map.get(groupId)
    if (!set) {
      set = new Set()
      map.set(groupId, set)
    }
    set.add(sub)
    sub.cleanup = () => {
      if (sub.closed) return
      sub.closed = true
      if (sub.heartbeat) {
        try {
          clearInterval(sub.heartbeat)
        } catch {
          /* ignore */
        }
      }
      const current = map.get(groupId)
      if (current) {
        current.delete(sub)
        if (!current.size) map.delete(groupId)
      }
      if (kind === 'panel') {
        chorusDownstreamCount = Math.max(0, chorusDownstreamCount - 1)
        if (!(chorusPanelSubs.get(groupId)?.size)) chorusStopGroup(groupId)
      } else {
        chorusPeerStreamCount = Math.max(0, chorusPeerStreamCount - 1)
      }
      try {
        res.end()
      } catch {
        /* ignore */
      }
    }
    sub.heartbeat = setInterval(() => sub.write(sseComment('ping')), CHORUS_SSE_HEARTBEAT_MS)
    sub.heartbeat.unref?.()
    req.on('close', () => {
      if (sub.cleanup) sub.cleanup()
    })
    res.on('close', () => {
      if (sub.cleanup) sub.cleanup()
    })
    return sub
  }

  function chorusPushToSubscriber(sub, members, extra) {
    if (sub.closed) return
    const asOf = iso()
    const extraChanged = extra ? JSON.stringify(extra) !== sub.lastExtra : false
    if (!sub.state) {
      sub.state = new Map()
      for (const m of members) sub.state.set(chorusMemberViewKey(m), JSON.stringify(m))
      if (extra) sub.lastExtra = JSON.stringify(extra)
      sub.id += 1
      sub.write(
        boundSseFrame(
          'snapshot',
          { ok: true, groupId: sub.groupId, asOf, ttlMs: chorusState.ttlMs, members, ...(extra || {}) },
          sub.id,
        ),
      )
      return
    }
    const changed = []
    const removed = []
    const seen = new Set()
    for (const m of members) {
      const key = chorusMemberViewKey(m)
      seen.add(key)
      const json = JSON.stringify(m)
      if (sub.state.get(key) !== json) {
        sub.state.set(key, json)
        changed.push(m)
      }
    }
    for (const key of [...sub.state.keys()]) {
      if (!seen.has(key)) {
        sub.state.delete(key)
        removed.push(key)
      }
    }
    if (!changed.length && !removed.length && !extraChanged) return
    if (extra) sub.lastExtra = JSON.stringify(extra)
    sub.id += 1
    sub.write(
      boundSseFrame(
        'update',
        { ok: true, groupId: sub.groupId, asOf, members: changed, removed, ...(extra || {}) },
        sub.id,
      ),
    )
  }

  async function chorusPushGroup(groupId) {
    const panel = chorusPanelSubs.get(groupId)
    const peer = chorusPeerSubs.get(groupId)
    if ((!panel || !panel.size) && (!peer || !peer.size)) return
    const group = chorusGroups().find((g) => g.id === groupId)
    if (!group) return
    if (panel && panel.size) {
      const snap = await chorusActivitySnapshot(groupId)
      if (snap) {
        for (const sub of [...panel]) chorusPushToSubscriber(sub, snap.members, { peers: snap.peers })
      }
    }
    if (peer && peer.size) {
      const local = []
      for (const m of group.members) if (m.kind === 'local') local.push(await chorusLocalMemberView(m))
      for (const sub of [...peer]) chorusPushToSubscriber(sub, local, null)
    }
  }

  function scheduleChorusPush(groupId) {
    if (!(chorusPanelSubs.get(groupId)?.size) && !(chorusPeerSubs.get(groupId)?.size)) return
    if (chorusPushTimers.has(groupId)) return
    const timer = setTimeout(() => {
      chorusPushTimers.delete(groupId)
      void chorusPushGroup(groupId)
    }, 250)
    timer.unref?.()
    chorusPushTimers.set(groupId, timer)
  }

  function onChorusLocalChange(sessionId) {
    const id = String(sessionId || '')
    if (!id) return
    for (const group of chorusGroups()) {
      if (group.members.some((m) => m.kind === 'local' && String(m.sessionId) === id)) scheduleChorusPush(group.id)
    }
  }

  function chorusMakeWatcher(groupId, peerName) {
    return {
      key: `${groupId}|${peerName}`,
      groupId,
      peerName,
      members: new Map(),
      meta: { online: false, chorusWatch: false, error: null },
      active: false,
      stopped: false,
      controller: null,
      retryMs: 1000,
      lastEventId: null,
    }
  }

  function chorusStopGroup(groupId) {
    const supervisor = chorusSupervisors.get(groupId)
    if (supervisor) {
      clearInterval(supervisor)
      chorusSupervisors.delete(groupId)
    }
    for (const [key, w] of [...chorusUpstreams]) {
      if (w.groupId !== groupId) continue
      w.stopped = true
      w.active = false
      try {
        w.controller?.abort()
      } catch {
        /* ignore */
      }
      chorusUpstreams.delete(key)
    }
  }

  function chorusEnsureSupervisor(groupId) {
    if (!chorusSupervisors.has(groupId)) {
      const timer = setInterval(() => void chorusSuperviseGroup(groupId), 5000)
      timer.unref?.()
      chorusSupervisors.set(groupId, timer)
    }
    void chorusSuperviseGroup(groupId)
  }

  async function chorusSuperviseGroup(groupId) {
    if (!(chorusPanelSubs.get(groupId)?.size)) return
    const group = chorusGroups().find((g) => g.id === groupId)
    if (!group) return
    let metaRows = []
    try {
      metaRows = await chorusPeersMeta(true)
    } catch {
      metaRows = []
    }
    const byName = new Map(metaRows.map((p) => [p.name, p]))
    const peerNames = new Set(group.members.filter((m) => m.kind === 'peer').map((m) => m.peer))
    let changed = false
    for (const peerName of peerNames) {
      const key = `${groupId}|${peerName}`
      let w = chorusUpstreams.get(key)
      if (!w) {
        w = chorusMakeWatcher(groupId, peerName)
        chorusUpstreams.set(key, w)
      }
      const meta = byName.get(peerName) || { name: peerName, online: false, chorusWatch: false, error: 'not configured' }
      if (!meta.online || !meta.chorusWatch) {
        const nextMeta = {
          online: meta.online === true,
          chorusWatch: meta.chorusWatch === true,
          error: meta.online ? 'unsupported' : (meta.error || 'offline'),
        }
        if (
          w.meta.online !== nextMeta.online ||
          w.meta.chorusWatch !== nextMeta.chorusWatch ||
          w.meta.error !== nextMeta.error
        ) {
          w.meta = nextMeta
          changed = true
        }
        continue
      }
      if (!w.meta.chorusWatch) {
        w.meta = { ...w.meta, chorusWatch: true }
        changed = true
      }
      if (!w.active) void chorusConnectUpstream(w)
    }
    if (changed) scheduleChorusPush(groupId)
  }

  function chorusParseSseBlock(block) {
    let event = 'message'
    let id = null
    const dataLines = []
    for (const raw of String(block).split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (!line || line.startsWith(':')) continue
      const i = line.indexOf(':')
      const field = i < 0 ? line : line.slice(0, i)
      const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '')
      if (field === 'event') event = value
      else if (field === 'data') dataLines.push(value)
      else if (field === 'id') id = value
    }
    if (!dataLines.length) return null
    try {
      return { event, id, data: JSON.parse(dataLines.join('\n')) }
    } catch {
      return null
    }
  }

  function chorusStorePeerMember(w, m) {
    if (!m || typeof m !== 'object') return
    const sid = String(m.sessionId || '')
    if (!sid) return
    w.members.set(sid, m)
  }

  function chorusHandleUpstreamBlock(w, block) {
    const parsed = chorusParseSseBlock(block)
    if (!parsed) return
    if (parsed.id != null) w.lastEventId = parsed.id
    const data = parsed.data
    if (!data || data.ok === false) return
    if (parsed.event === 'snapshot') {
      w.members.clear()
      for (const m of Array.isArray(data.members) ? data.members : []) chorusStorePeerMember(w, m)
    } else if (parsed.event === 'update') {
      for (const m of Array.isArray(data.members) ? data.members : []) chorusStorePeerMember(w, m)
      for (const key of Array.isArray(data.removed) ? data.removed : []) {
        const text = String(key)
        const sid = text.startsWith('local:') ? text.slice(6) : text
        w.members.delete(sid)
      }
    }
    scheduleChorusPush(w.groupId)
  }

  async function chorusReadSse(body, onBlock) {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        buffer = buffer.replace(/\r\n/g, '\n')
        let idx = buffer.indexOf('\n\n')
        while (idx >= 0) {
          const block = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          if (block.trim()) onBlock(block)
          idx = buffer.indexOf('\n\n')
        }
      }
    } finally {
      try {
        await reader.cancel()
      } catch {
        /* ignore */
      }
    }
  }

  async function chorusConnectUpstream(w) {
    if (w.active || w.stopped) return
    w.active = true
    void (async () => {
      while (!w.stopped) {
        try {
          const group = chorusGroups().find((g) => g.id === w.groupId)
          const local = group?.members.find((m) => m.kind === 'local')
          if (!group || !local) {
            w.meta = { ...w.meta, online: false, chorusWatch: true, error: 'not-a-member' }
            break
          }
          const p = peerConfigOf(w.peerName)
          const base = p ? peerUrl(p) : ''
          if (!p || !base) {
            w.meta = { ...w.meta, online: false, chorusWatch: true, error: 'unknown-peer' }
            break
          }
          const target = new URL(base + '/chorus/activity/stream')
          target.searchParams.set('groupId', w.groupId)
          target.searchParams.set('from', selfName)
          target.searchParams.set('fromSession', local.sessionId)
          const controller = new AbortController()
          w.controller = controller
          const headers = { authorization: `Bearer ${p.token || token}`, accept: 'text/event-stream' }
          if (w.lastEventId) headers['last-event-id'] = String(w.lastEventId)
          const res = await fetch(target, { headers, signal: controller.signal })
          if (!res.ok || !res.body) {
            const body = await res.json().catch(() => ({}))
            throw new Error(body?.code || body?.error || `HTTP ${res.status}`)
          }
          w.meta = { online: true, chorusWatch: true, error: null }
          w.retryMs = 1000
          scheduleChorusPush(w.groupId)
          await chorusReadSse(res.body, (block) => chorusHandleUpstreamBlock(w, block))
          if (w.stopped) break
          throw new Error('stream ended')
        } catch (err) {
          if (w.stopped) break
          w.meta = { ...w.meta, online: false, error: String(err?.message ?? err) }
          scheduleChorusPush(w.groupId)
          const wait = w.retryMs
          w.retryMs = Math.min(10000, Math.max(1000, w.retryMs * 2))
          await new Promise((resolve) => setTimeout(resolve, wait))
        }
      }
      w.active = false
      w.controller = null
    })()
  }

  function inspectChorusLocalMember(raw) {
    const id = resolveLocalSession(raw)
    if (!id) return { ok: false, reason: 'not a live local session' }
    const info = inspectTopicTarget(id)
    if (!info.ok) return { ok: false, reason: info.reason || 'not an eligible session' }
    return { ok: true, sessionId: id, workspace: info.workspace }
  }

  async function validateChorusMembers(rawMembers, existingGroup) {
    if (!Array.isArray(rawMembers)) {
      return { ok: false, status: 400, code: CHORUS_ERRORS.BAD_GROUP, message: 'members must be an array' }
    }
    if (rawMembers.length < CHORUS_MEMBERS_MIN || rawMembers.length > CHORUS_MEMBERS_MAX) {
      return {
        ok: false,
        status: 400,
        code: CHORUS_ERRORS.LIMIT,
        message: `a Chorus group needs ${CHORUS_MEMBERS_MIN}-${CHORUS_MEMBERS_MAX} members`,
      }
    }
    let peerRows = null
    const sessionCache = new Map()
    const members = []
    const seen = new Set()
    for (const raw of rawMembers) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !['local', 'peer'].includes(raw.kind)) {
        return { ok: false, status: 400, code: CHORUS_ERRORS.BAD_GROUP, message: 'each member must be a local or peer session' }
      }
      const sessionIdRaw = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
      if (!sessionIdRaw || sessionIdRaw.length > 256) {
        return { ok: false, status: 400, code: CHORUS_ERRORS.BAD_GROUP, message: 'member sessionId must be a non-empty string' }
      }
      let member = null
      if (raw.kind === 'local') {
        const info = inspectChorusLocalMember(sessionIdRaw)
        if (info.ok) {
          member = { kind: 'local', sessionId: info.sessionId }
        } else {
          const previous = (existingGroup?.members || []).find(
            (m) => m.kind === 'local' && (m.sessionId === sessionIdRaw || shortOf(m.sessionId) === sessionIdRaw),
          )
          if (previous) member = previous
        }
      } else {
        const peerName = typeof raw.peer === 'string' ? raw.peer.trim() : ''
        if (!peerName || peerName.length > 128) {
          return { ok: false, status: 400, code: CHORUS_ERRORS.BAD_GROUP, message: 'peer members need a peer name' }
        }
        const previous = (existingGroup?.members || []).find(
          (m) => m.kind === 'peer' && m.peer === peerName && m.sessionId === sessionIdRaw,
        )
        if (!peerRows) peerRows = await probePeers()
        const peer = peerRows.find((row) => row.name === peerName)
        const usable =
          peer?.online &&
          peer.remoteFeatures?.chorus === true &&
          peer.remoteFeatures?.directed === true
        if (usable) {
          let sessions = sessionCache.get(peerName)
          if (!sessions) {
            try {
              const response = await peerCall(peerName, '/sessions', {
                method: 'GET',
                headers: { accept: 'application/json' },
              })
              sessions = response.ok && Array.isArray(response.body.sessions) ? response.body.sessions : []
            } catch {
              sessions = []
            }
            sessionCache.set(peerName, sessions)
          }
          if (sessions.some((session) => String(session.id) === sessionIdRaw)) {
            member = { kind: 'peer', peer: peerName, sessionId: sessionIdRaw }
          }
        } else if (previous) {
          member = previous
        }
      }
      if (!member) {
        return {
          ok: false,
          status: 400,
          code: CHORUS_ERRORS.BAD_GROUP,
          message: `Session is not currently available for group membership: ${sessionIdRaw}`,
        }
      }
      const key = memberKey(member)
      if (seen.has(key)) {
        return { ok: false, status: 400, code: CHORUS_ERRORS.BAD_GROUP, message: 'Group members must be unique' }
      }
      seen.add(key)
      members.push(member)
    }
    return { ok: true, members }
  }

  const peerConfigOf = (name) => peers.find((p) => String(p?.name) === String(name)) || null

  /** 对同端发一个带令牌的请求；不看 HTTP 细节，调用方只看 ok / body。 */
  async function peerCall(peerName, pathname, init = {}) {
    const p = peerConfigOf(peerName)
    if (!p) throw new Error(`没有配置叫 "${peerName}" 的对端`)
    const url = peerUrl(p)
    if (!url) throw new Error(`对端 ${peerName} 没配 url`)
    let res = null
    try {
      res = await fetch(`${url}${pathname}`, {
        ...init,
        headers: { authorization: `Bearer ${p.token || token}`, ...(init.headers || {}) },
        signal: AbortSignal.timeout(15000),
      })
    } catch (err) {
      throw new Error(`连不上 ${peerName}：${err?.message ?? err}`)
    }
    const body = await res.json().catch(() => ({}))
    return { ok: res.ok && body && body.ok !== false, status: res.status, body }
  }

  /** 加一行链接；同 (peer, local, remoteHint) 已存在就是不重复写，返回那一行。 */
  function addLinkRow(row) {
    let picked = row
    saveSettings((disk) => {
      const rows = Array.isArray(disk.links) ? disk.links.filter(Boolean) : []
      const dup = rows.find(
        (l) =>
          String(l.peer) === String(row.peer) &&
          String(l.local) === String(row.local) &&
          String(l.remoteHint || '') === String(row.remoteHint || ''),
      )
      if (dup) {
        picked = dup
        return { links: rows }
      }
      return { links: [...rows, row] }
    })
    return picked
  }

  function removeLinkRow(id) {
    const want = String(id || '').trim()
    let removed = null
    saveSettings((disk) => {
      const rows = Array.isArray(disk.links) ? disk.links.filter(Boolean) : []
      removed = rows.find((l) => String(l.id) === want) || null
      return { links: rows.filter((l) => String(l.id) !== want) }
    })
    return removed
  }

  function workspaceRegistryNow() {
    try {
      return ctx.get?.('workspaceRegistry')
    } catch {
      return undefined
    }
  }

  function workspaceRecords(registry) {
    try {
      const rows = registry?.list?.()
      return Array.isArray(rows) ? rows : []
    } catch {
      return []
    }
  }

  /**
   * 把新建的会话挂进工作区 —— 侧边栏按工作区列会话，不挂进去就会「建了但看不见」。
   * 拿不到服务就跳过（不报错）：会话文件本身还在，只是要手动找。
   */
  async function assignToWorkspace(sessionId, cwd) {
    try {
      const reg = workspaceRegistryNow()
      const ctl = ctx.get?.('workspaceController')
      if (!reg || typeof reg.list !== 'function') return false
      const list = workspaceRecords(reg)
      if (!list.length) return false
      if (isWorkspaceV3Registry(reg)) {
        // v3: a freshly agents.create()'d session is not accounted yet. insertSessionBefore
        // only reorders accounted sessions, so attachSession is the correct first mount.
        const spec = createSpecForDirectory(reg, cwd, { allowAncestor: true })
        const ws = spec.workspaceId
          ? (typeof reg.get === 'function' ? reg.get(spec.workspaceId) : undefined)
            || list.find((row) => String(row?.id) === String(spec.workspaceId))
          : undefined
        if (!ws) {
          warn(`[dsh-whaleharmony] 新会话没能匹配到工作区：${cwd || '(empty)'}（不影响收消息）`)
          return false
        }
        if (Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) return true
        if (typeof ws.attachSession === 'function') {
          await ws.attachSession(sessionId)
          return Array.isArray(ws.sessionIds) ? ws.sessionIds.includes(sessionId) : true
        }
        return false
      }
      const norm = (p) =>
        String(p || '')
          .replace(/[\\/]+$/, '')
          .toLowerCase()
      const targetPath = norm(cwd)
      let ws = targetPath ? list.find((w) => norm(w.path) === targetPath) : null
      if (!ws && targetPath) {
        ws = list.find((w) => targetPath.startsWith(norm(w.path) + '/') || targetPath.startsWith(norm(w.path) + '\\'))
      }
      if (!ws) ws = list[0]
      if (ctl && typeof ctl.insertSessionBefore === 'function') {
        await ctl.insertSessionBefore({ workspaceId: ws.id, sessionId })
        return true
      }
      if (typeof ws.insertSession === 'function') {
        await ws.insertSession(sessionId)
        return true
      }
      return false
    } catch (err) {
      warn(`[dsh-whaleharmony] 新会话没能挂进工作区（不影响收消息）：${err.message}`)
      return false
    }
  }

  /**
   * 给「现建会话」找一个能跑的形状：cwd 与 preset 都不能空。
   * A linked session created without cwd/preset lands in an unusable `_no-cwd` store;
   * messages only pile up in the queue and `schedule.run` stays pending — creation
   * must carry both values.
   */
  async function defaultSessionShape() {
    // A host defaultDirectory of `/` (container root) creates a `--root--` session;
    // treat `/` and `\` as invalid and prefer the workspace path.
    const bad = (p) => !p || p === '/' || p === '\\'
    let cwd = String(settings.defaultWorkspace || target?.cwd || '').trim()
    let workspaceId = ''
    const registry = workspaceRegistryNow()
    if (isWorkspaceV3Registry(registry)) {
      const spec = createSpecForDirectory(registry, cwd, { allowAncestor: true, fallbackFirst: true })
      workspaceId = spec.workspaceId ? String(spec.workspaceId) : ''
      if (workspaceId) {
        const rows = workspaceRecords(registry)
        const workspace = (typeof registry.get === 'function' ? registry.get(workspaceId) : undefined)
          || rows.find((row) => String(row?.id) === workspaceId)
        cwd = workspaceDirectory(registry, workspace)
      } else {
        cwd = spec.cwd || ''
      }
    } else {
      if (bad(cwd)) {
        try {
          const first = registry?.list?.()?.[0]
          const firstDir = workspaceDirectory(registry, first)
          if (firstDir) cwd = String(firstDir).trim()
        } catch {
          /* ignore */
        }
      }
    }
    if (bad(cwd)) {
      try {
        cwd = String(ctx.get?.('workingDirectory')?.defaultDirectory || '').trim()
      } catch {
        /* 服务不在就算了 */
      }
    }
    if (bad(cwd)) cwd = ''
    let preset = String(settings.spawnPreset || '').trim()
    if (!preset) {
      try {
        const ap = ctx.get?.('agentPresets')
        const def = ap && typeof ap.resolve === 'function' ? await ap.resolve() : null
        if (def && def.id) preset = String(def.id).trim()
      } catch {
        /* ignore */
      }
    }
    return {
      cwd: cwd || undefined,
      preset: preset || undefined,
      ...(workspaceId ? { workspaceId } : {}),
    }
  }

  /**
   * 对端要「新建一个专用于这条链接的会话」时走这里。
   * 首选 agents.create：不投消息、不烧 token，建完就是空会话。
   * 老宿主拿不到这个工厂时退到 schedule 的 new_once（会在新会话里留一条接线说明，代价是一轮模型）。
   */
  async function createLinkedSession({ initiator, label, fromSession }) {
    const shape = await defaultSessionShape()
    const cwd = shape.cwd
    const preset = shape.preset
    const workspaceId = shape.workspaceId
    const agents = ctx.get?.('agents')
    if (agents && typeof agents.create === 'function') {
      const sid = `session-${crypto.randomUUID()}`
      try {
        const handle = await agents.create({ sessionId: sid, meta: { cwd, agentPreset: preset }, agentOptions: {} })
        await assignToWorkspace(sid, cwd)
        try {
          const st = ctx.get?.('sessionTitle')
          const live = (handle && handle.agent) || ctx.get?.('agents')?.get?.(sid)
          const title = `与${label || initiator}对接`
          if (st && typeof st.rename === 'function' && live) st.rename(live, title)
        } catch {
          /* 起名只是好看，失败了不影响链接 */
        }
        return sid
      } catch (err) {
        warn(`[dsh-whaleharmony] 直接新建会话失败，改用 schedule：${err.message}`)
      }
    }
    const sk = ctx.get?.('schedule')
    if (!sk || typeof sk.create !== 'function' || typeof sk.run !== 'function') return ''
    const want = {}
    if (workspaceId) want.workspaceId = workspaceId
    else if (cwd) want.cwd = cwd
    if (preset) want.agentPreset = preset
    const t = await sk.create({
      title: `dsh-whaleharmony 接线（${selfName} · ${shortOf(fromSession)}）`,
      prompt: `（dsh-whaleharmony 接线）这个会话专用于和「${label || initiator}」对接，对端会话 ${shortOf(fromSession)}。以后 peer 消息会落在这里。`,
      timing: { kind: 'at', at: '2200-01-01T00:00:00.000Z' },
      target: { kind: 'new_once', create: want },
    })
    const r = await sk.run({ id: t.id })
    const sid = r?.lastDelivery?.targetSessionId ? String(r.lastDelivery.targetSessionId) : ''
    try {
      await sk.edit({ id: t.id, action: 'delete' })
    } catch {
      /* 占位任务删不掉也只是列表里多一行 */
    }
    return sid
  }

  function realpathOrNull(p) {
    try {
      return fs.realpathSync(p)
    } catch {
      return null
    }
  }

  /** Windows 上路径比较大小写不敏感；两端都去掉尾部分隔符。 */
  function normPath(p) {
    const s = String(p || '').replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? s.toLowerCase() : s
  }

  /** Equal, or a prefix followed by a path separator (so /a/b never matches /a/bc). */
  function pathWithin(root, target) {
    const a = normPath(root)
    const b = normPath(target)
    if (!a || !b) return false
    if (a === b) return true
    return b.startsWith(a + path.sep)
  }

  function writableDir(p) {
    try {
      if (!fs.statSync(p).isDirectory()) return false
      fs.accessSync(p, fs.constants.W_OK)
      return true
    } catch {
      return false
    }
  }

  function routeError(status, code, message) {
    const err = new Error(message)
    err.status = status
    err.code = code
    return err
  }

  /** 定向目标的会话状态：live / cold / archived / missing。 */
  async function sessionState(sessionId) {
    const id = String(sessionId || '').trim()
    if (!id) return { state: 'missing' }
    try {
      const live = ctx.sessions?.get?.(id)
      if (live) {
        const archived = live.archived === true || live.status === 'archived'
        return { state: archived ? 'archived' : 'live' }
      }
    } catch {
      /* 当它不在 */
    }
    try {
      const persistence = ctx.get?.('sessionPersistence')
      if (persistence && typeof persistence.list === 'function') {
        const list = (await persistence.list()) || []
        const snap = list.find((s) => String(s?.header?.id ?? s?.id) === id)
        if (snap) {
          const archived = snap.archived === true || snap.header?.archived === true || snap.status === 'archived'
          return { state: archived ? 'archived' : 'cold' }
        }
      }
    } catch (err) {
      warn(`[dsh-whaleharmony] 查会话状态失败：${err.message}`)
    }
    return { state: 'missing' }
  }

  /**
   * 校验并解析 route → { source, workspace, session, target }。
   * 白名单空＝禁止定向；错误带 HTTP status + code，供 /message 原样回给对端。
   */
  async function directedCreateSpec(rawWorkspace) {
    try {
      return createSpecForDirectory(workspaceRegistryNow(), rawWorkspace, { requireRegistered: true })
    } catch (err) {
      if (err?.code === 'E_WORKSPACE_AMBIGUOUS' || err?.code === 'E_WORKSPACE_NOT_REGISTERED') {
        throw routeError(409, err.code, err.message)
      }
      throw err
    }
  }

  async function resolveRoute(route) {
    const out = { source: 'explicit', workspace: null, session: null, target: null }
    // 0.5.0 定稿：allowWorkspaces 空＝禁止任何显式定向投递。
    // 链接路由（link）不在此列——链接由本端自己配置，不是对端能发起的。
    const allow = (Array.isArray(settings.allowWorkspaces) ? settings.allowWorkspaces : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean)
    if (!allow.length) {
      throw routeError(403, 'E_DIRECTED_DISABLED', '本端未开启定向投递：allowWorkspaces 为空')
    }
    const sess = route.session === undefined || route.session === null ? '' : String(route.session).trim()
    if (route.workspace) {
      const raw = String(route.workspace).trim()
      const rp = realpathOrNull(raw)
      if (!rp) throw routeError(404, 'E_WORKSPACE_NOT_FOUND', `工作区不存在：${raw}`)
      if (!allow.some((root) => pathWithin(realpathOrNull(root) || root, rp))) {
        throw routeError(403, 'E_WORKSPACE_FORBIDDEN', `工作区不在 allowWorkspaces 白名单内：${rp}`)
      }
      if (!writableDir(rp)) throw routeError(403, 'E_WORKSPACE_READONLY', `工作区不可写：${rp}`)
      out.workspace = rp
    }
    if (sess === 'new') {
      if (!out.workspace) throw routeError(403, 'E_WORKSPACE_REQUIRED', 'session:"new" 必须同时给 route.workspace')
      out.session = 'new'
      out.target = { kind: 'new_once', create: await directedCreateSpec(out.workspace) }
      return out
    }
    if (sess) {
      const st = await sessionState(sess)
      if (st.state === 'missing') throw routeError(404, 'E_NO_SESSION', `会话不存在：${sess}`)
      if (st.state === 'archived') throw routeError(410, 'E_SESSION_ARCHIVED', `会话已归档：${sess}`)
      out.session = sess
      out.target = { kind: 'session', sessionId: sess }
      return out
    }
    if (out.workspace) {
      // 只给工作区＝在这个工作区新起一个会话
      out.session = 'new'
      out.target = { kind: 'new_once', create: await directedCreateSpec(out.workspace) }
      return out
    }
    throw routeError(400, 'E_ROUTE_EMPTY', 'route 既没有 workspace 也没有 session')
  }

  // 设置的读-改-写要排队：面板 POST 和 peer_set_defaults / peer_pin 一起打进来时，
  // 两个「先读整份再写回」会互相覆盖（11-28 实测：钉住的会话被一次并发的设置保存盖掉）。
  let settingsLock = Promise.resolve()
  async function withSettings(task) {
    const prev = settingsLock
    let release
    settingsLock = new Promise((done) => {
      release = done
    })
    await prev
    try {
      return await task()
    } finally {
      release()
    }
  }
  const discovered = new Map() // name -> { name, host, port, at }
  // 最近一次 /hello 拿到的对端信息（面板每 10 秒探一次）；交接记录里要写对端的 session。
  const peerInfo = new Map()
  // 0.4.15：P2P-Net 的两个「活数据」来源。
  //   agentStatus —— 哪些会话正在跑（agent/status 事件喂），用来画「思考中」的快闪。
  //   recentDeliveries —— 最近投出去的消息（对端 + 目标会话 + 成败），用来让光点沿组线跑一遍。
  const agentStatus = new Map()
  const recentDeliveries = []

  // 本端插件的启动时刻：面板里「发起时间」那一格用它（对端也是同一个字段，格式才统一）。
  const STARTED_AT = iso()

  // ---------------------------------------------------------------- 投递（B 块）
  // 0.4.0 起，消息优先投给「钉住的收件会话」（settings.targetSessionId），不再每次都 new_once。
  // 钉住之后 peer 的消息会落在正在干活的那个窗口；到阈值时插件自己写交接、起接班、改钉。
  // 任务 id 落盘（state.json），重启后复用同一个占位任务，不再每次都堆一个新的。
  const STATE_FILE = path.join(STORE_DIR, 'state.json')
  // 0.5.0：tasks 是「按目标一个常驻任务」的表：{ [key]: { taskId, target, owner } }。
  // 默认收件目标仍走 taskId/taskTarget（0.4.x 兼容），只有定向目标才进 tasks。
  const state = { hostId: null, taskId: null, taskTarget: null, taskOwner: null, tasks: {} }

  function loadState() {
    try {
      const obj = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
      if (obj && typeof obj === 'object') {
        if (typeof obj.taskId === 'string' && obj.taskId) state.taskId = obj.taskId
        if (obj.taskTarget && typeof obj.taskTarget === 'object') state.taskTarget = obj.taskTarget
        if (typeof obj.taskOwner === 'string' && obj.taskOwner) state.taskOwner = obj.taskOwner
        if (obj.tasks && typeof obj.tasks === 'object' && !Array.isArray(obj.tasks)) state.tasks = obj.tasks
        if (typeof obj.hostId === 'string' && obj.hostId) state.hostId = obj.hostId
      }
    } catch (err) {
      if (err.code !== 'ENOENT') warn(`[dsh-whaleharmony] 状态读不出来（按新装处理）：${err.message}`)
    }
  }

  function saveState(patch) {
    Object.assign(state, patch)
    // 0.4.22：state.json 也可能被两个宿主同写；锁 + temp + rename，抢不到就只留内存。
    const release = acquireFileLock(STATE_FILE)
    if (!release) {
      warn('[dsh-whaleharmony] state.json 被另一个进程锁着，这次没落盘（任务指针只在内存里更新）')
      return { ...state }
    }
    try {
      atomicWriteText(STATE_FILE, JSON.stringify(state, null, 2) + '\n')
    } catch (err) {
      warn(`[dsh-whaleharmony] 状态写盘失败：${err.message}`)
    } finally {
      release()
    }
    return { ...state }
  }

  loadState()

  // Pin the host id: prefer the persisted one; an older state without hostId reuses the
  // recorded taskOwner so the current inbox task stays ours; otherwise generate one.
  if (typeof state.hostId === 'string' && state.hostId) {
    hostId = state.hostId
  } else if (typeof state.taskOwner === 'string' && state.taskOwner) {
    hostId = state.taskOwner
  }
  hostShort = hostId.slice(0, 8)
  if (state.hostId !== hostId) {
    try {
      saveState({ hostId })
    } catch (err) {
      warn('[dsh-whaleharmony] hostId 落盘失败（下次重启会再生成一个）：' + err.message)
    }
  }

  const budgetOf = () => (Number(settings.contextBudget) > 0 ? Number(settings.contextBudget) : 500_000)
  const warnAt = () => (Number(settings.handoffWarn) > 0 ? Number(settings.handoffWarn) : 60)
  const hardAt = () => (Number(settings.handoffHard) > 0 ? Number(settings.handoffHard) : 65)
  // 投递重试窗口：目标会话忙的时候最多等这么久（默认 10 分钟），超了才记失败
  const deliveryRetryMs = () => (Number(settings.deliveryRetryMs) > 0 ? Number(settings.deliveryRetryMs) : 10 * 60 * 1000)
  const minRunIntervalMs = () =>
    Number(settings.minRunIntervalMs) >= 50 ? Number(settings.minRunIntervalMs) : 60_000
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

  // ---------------------------------------------------------------- 与 dsh-handoff 的耦合
  // 两套东西都做「到线换棒 + 改钉」，同时开会各起一个接班（2026-11-29 复盘里有三种撞法）。
  // 约定：**有 dsh-handoff 就以它为准**。它注册 `handoff_status` 工具，用它当「在不在」的探针，
  // 不用猜插件包名（插件可以改挂载名，工具名是契约）。
  function handoffPluginPresent() {
    try {
      return Boolean(ctx.tools?.get?.('handoff_status'))
    } catch {
      return false
    }
  }

  /** 本端要不要自己接力。返回 {enabled, why, mode}，面板与 /hello 都看这个。 */
  function peerHandoffMode() {
    const mode = String(settings.handoff || 'auto').trim().toLowerCase() || 'auto'
    if (mode === 'off') return { enabled: false, mode, why: 'settings.handoff = off（显式关掉）' }
    if (mode === 'on') return { enabled: true, mode, why: 'settings.handoff = on（显式打开）' }
    if (handoffPluginPresent()) {
      return { enabled: false, mode: 'auto', why: '本机有 dsh-handoff（handoff_status 工具在），让给它' }
    }
    return { enabled: true, mode: 'auto', why: '本机没有 dsh-handoff，peer 自己接力' }
  }

  let v3StateMigrationDone = false

  /** One-time conversion of persisted cwd targets and task keys to the v3 workspaceId form. */
  function ensureV3StateMigrated() {
    if (v3StateMigrationDone) return
    const registry = workspaceRegistryNow()
    if (!isWorkspaceV3Registry(registry)) return
    v3StateMigrationDone = true
    try {
      const patch = {}
      if (state.taskTarget) {
        const next = normalizeTargetForV3(registry, state.taskTarget)
        if (!sameTarget(state.taskTarget, next)) patch.taskTarget = next
      }
      let changed = false
      const nextTasks = {}
      for (const [key, row] of Object.entries(state.tasks || {})) {
        if (!row || typeof row !== 'object' || !row.target) {
          nextTasks[key] = row
          continue
        }
        let target = row.target
        try {
          target = normalizeTargetForV3(registry, row.target)
        } catch (err) {
          warn(`[dsh-whaleharmony] 旧任务目标无法唯一迁移，保留原键 ${key}：${err.message}`)
          nextTasks[key] = row
          continue
        }
        const nextKey = targetKey(target)
        if (nextKey !== key) changed = true
        if (!nextTasks[nextKey] || nextKey === key) nextTasks[nextKey] = { ...row, target }
      }
      if (changed) patch.tasks = nextTasks
      if (Object.keys(patch).length) {
        saveState(patch)
        log(`[dsh-whaleharmony] 旧任务目标已迁移到 workspaceId：${Object.keys(patch).join(', ')}`)
      }
    } catch (err) {
      warn(`[dsh-whaleharmony] 旧任务目标迁移失败（保留原值）：${err.message}`)
    }
  }

  /** 想投到哪：钉了会话就投会话，没钉才照 config 的 target 走。 */
  function desiredTarget() {
    const pinned = settings.targetSessionId == null ? '' : String(settings.targetSessionId).trim()
    if (pinned) return { kind: 'session', sessionId: pinned }
    if (target.kind === 'session' && target.sessionId) return { kind: 'session', sessionId: String(target.sessionId) }
    ensureV3StateMigrated()
    const create = {}
    const cwd = String(settings.defaultWorkspace || target.cwd || '').trim()
    const preset = String(settings.spawnPreset || '').trim()
    const spec = createSpecForDirectory(workspaceRegistryNow(), cwd, {
      allowAncestor: true,
      fallbackFirst: !cwd,
    })
    if (spec.workspaceId) create.workspaceId = String(spec.workspaceId)
    else if (spec.cwd) create.cwd = String(spec.cwd)
    if (preset) create.agentPreset = preset
    return { kind: 'new_once', create }
  }

  function sameTarget(a, b) {
    if (!a || !b || a.kind !== b.kind) return false
    if (a.kind === 'session') return String(a.sessionId) === String(b.sessionId)
    return JSON.stringify(a.create || {}) === JSON.stringify(b.create || {})
  }

  // ---------------------------------------------------------------- 会话级回跳上限（0.4.11）
  // 「回跳」= 一条消息在 peer 里被回了几跳。全局默认是 config.maxHop，
  // 但每个会话可以单独钉一个更严（或更松）的上限，在 P2P-Net 页面里改。
  /** 某个会话自己的上限；没设过、设坏了、不是正整数 → null（回落全局）。 */
  function sessionHopLimit(sessionId) {
    const id = sessionId == null ? '' : String(sessionId).trim()
    if (!id) return null
    const map = settings.hopLimits && typeof settings.hopLimits === 'object' ? settings.hopLimits : {}
    const n = Number(map[id])
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null
  }

  /** 收消息时用哪个上限：会话级优先，否则全局。 */
  const maxHopForSession = (sessionId) => sessionHopLimit(sessionId) ?? maxHop

  /** 「正在生效」的那一格：钉住的会话 id，没钉就是 null。 */
  function activeSessionId() {
    const want = desiredTarget()
    return want && want.kind === 'session' && want.sessionId ? String(want.sessionId) : null
  }

  // ---------------------------------------------------------------- 会话流水（0.4.19）
  // P2P-Net 右栏要显示「完整对话」：用户的话、我的回答、**我的思考（reasoning）**、以及我调了哪个工具。
  // 只读会话日志（sessionPersistence 的 read 句柄），不抢写权。
  function textOfMessage(content) {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
  }

  /** 把一条消息拆成若干段：文字、思考、工具调用各成一条，顺序保持原样。 */
  function segmentsOfMessage(content) {
    if (typeof content === 'string') return content.trim() ? [{ role: 'assistant', text: content }] : []
    if (!Array.isArray(content)) return []
    const out = []
    for (const b of content) {
      if (!b || !b.type) continue
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        out.push({ role: 'assistant', text: b.text })
      } else if (b.type === 'reasoning' && typeof b.text === 'string' && b.text.trim()) {
        out.push({ role: 'reasoning', text: b.text })
      } else if (b.type === 'tool-call') {
        out.push({ role: 'tool', text: String(b.name || 'tool'), args: String(b.arguments || '').slice(0, 160) })
      }
    }
    return out
  }

  async function readTranscript(sessionId, limit) {
    const svc = ctx.get?.('sessionPersistence')
    if (!svc || typeof svc.open !== 'function' || !sessionId) return []
    const take = Math.min(Math.max(Number(limit) || 12, 1), 40)
    let handle = null
    try {
      const snap = typeof svc.stat === 'function' ? await svc.stat(sessionId) : null
      const total = Number(snap?.eventCount) || 0
      handle = await svc.open(sessionId, 'read')
      const from = total > 0 ? Math.max(0, total - 600) : 0
      const res = await handle.read(from, total > 0 ? total - from : undefined)
      const out = []
      for (const ev of res?.events || []) {
        if (!ev || !ev.type) continue
        if (ev.type === 'user/message') {
          // Real user/message data is the UserMessage itself (content directly on data).
          const text = textOfMessage(ev.data?.message?.content ?? ev.data?.content).trim()
          if (text) out.push({ role: 'user', at: ev.time, text })
        } else if (ev.type === 'assistant/message') {
          for (const seg of segmentsOfMessage(ev.data?.message?.content)) out.push({ ...seg, at: ev.time })
        }
      }
      return out.slice(-take)
    } catch (err) {
      warn(`[dsh-whaleharmony] 读会话流水失败（${sessionId}）：${err.message}`)
      return []
    } finally {
      try {
        if (handle && typeof handle.close === 'function') await handle.close()
      } catch {
        /* ignore */
      }
    }
  }

  async function ensureTask(forceNew = false) {
    // 0.4.22：只复用「自己建的」任务。别人的任务留在定时列表里不动——两个宿主不会互删/互改。
    if (!forceNew && state.taskId && (!state.taskOwner || state.taskOwner === hostId)) return state.taskId
    const want = desiredTarget()
    let t
    try {
      t = await ctx.schedule.create({
        title: `dsh-whaleharmony 收件箱（${selfName}@${hostShort}）`,
        prompt: '（dsh-whaleharmony 占位，实际消息由插件写入）',
        // 一个永远不会自己触发的定时任务：只借它的"投递"能力。
        timing: { kind: 'at', at: '2200-01-01T00:00:00.000Z' },
        target: want,
      })
    } catch (err) {
      // The host create throws when the pinned session is archived. Catch it here:
      // clear the pin and rethrow with a stable code so attemptDelivery records a
      // failed (retained) delivery instead of crashing the host with a rejection.
      const message = String(err?.message ?? err)
      const archived = /is archived/i.test(message)
      if (archived) {
        saveSettings({ targetSessionId: null })
        warn(`[dsh-whaleharmony] 钉住的会话已被归档，已自动解钉：${want.sessionId ?? '(未知)'}`)
      }
      const wrapped = new Error(message)
      wrapped.code = archived ? 'peer_target_archived' : 'peer_create_failed'
      throw wrapped
    }
    saveState({ taskId: t.id, taskTarget: want, taskOwner: hostId })
    log(`[dsh-whaleharmony] 已建立收件箱任务 ${t.id} → ${JSON.stringify(want)}`)
    return t.id
  }

  /** 定向目标的键：会话＝s:<id>，新会话＝n:id:<workspaceId> 或旧形状 n:<cwd>。 */
  function targetKey(want) {
    if (!want) return 'default'
    if (want.kind === 'session') return 's:' + String(want.sessionId)
    if (want.create?.workspaceId) return 'n:id:' + String(want.create.workspaceId)
    return 'n:' + String(want.create?.cwd || '')
  }

  /** 某个目标对应的常驻任务；默认目标仍用老的单任务。 */
  async function ensureTaskFor(want) {
    if (want) want = normalizeTargetForV3(workspaceRegistryNow(), want)
    if (!want || sameTarget(want, desiredTarget())) return ensureTask()
    const key = targetKey(want)
    const tasks = state.tasks && typeof state.tasks === 'object' ? state.tasks : {}
    const cur = tasks[key]
    if (cur && cur.taskId && (!cur.owner || cur.owner === hostId)) return cur.taskId
    let t
    try {
      t = await ctx.schedule.create({
        title: `dsh-whaleharmony 收件箱（${selfName}@${hostShort} · ${key}）`,
        prompt: '（dsh-whaleharmony 占位，实际消息由插件写入）',
        timing: { kind: 'at', at: '2200-01-01T00:00:00.000Z' },
        target: want,
      })
    } catch (err) {
      const message = String(err?.message ?? err)
      const archived = /is archived/i.test(message)
      const wrapped = new Error(message)
      wrapped.code = archived ? 'peer_target_archived' : 'peer_create_failed'
      throw wrapped
    }
    saveState({ tasks: { ...tasks, [key]: { taskId: t.id, target: want, owner: hostId } } })
    log(`[dsh-whaleharmony] 已建立定向任务 ${t.id} → ${JSON.stringify(want)}`)
    return t.id
  }

  // 投递队列：不再「run 返回 pending 就丢」。
  // Accepted messages are queued and retried in the background (backoff, bounded by
  // deliveryRetryMs, default 10 minutes); every outcome is written to delivery.jsonl so
  // peer_inbox can show whether (and how) a message was delivered.
  const queue = []
  let pumping = false
  // 同一个收件会话的换棒互斥：两条消息同时到硬线时，后来的只等前一个结果。
  const handoffLocks = new Map()
  async function withHandoffLock(key, fn) {
    const k = String(key || 'default')
    const prev = handoffLocks.get(k)
    if (prev) return prev
    const running = (async () => fn())()
    handoffLocks.set(k, running)
    try {
      return await running
    } finally {
      handoffLocks.delete(k)
    }
  }

  // 2026-12-07：队列落盘。消息一旦回 200 就必须投出去，进程重启不能把它吞掉。
  function saveQueue() {
    // 0.4.22：队列文件也可能被两个宿主同写；锁 + temp + rename，抢不到就不动盘。
    const release = acquireFileLock(QUEUE_FILE)
    if (!release) {
      warn('[dsh-whaleharmony] 待投队列被另一个进程锁着，这次没落盘')
      return
    }
    try {
      atomicWriteText(QUEUE_FILE, JSON.stringify(queue, null, 2) + '\n')
    } catch (err) {
      warn(`[dsh-whaleharmony] 投递队列写盘失败：${err.message}`)
    } finally {
      release()
    }
  }

  function loadQueue() {
    try {
      const items = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'))
      if (!Array.isArray(items)) return
      for (const job of items) {
        if (job && typeof job.text === 'string' && job.id) {
          const entry = {
            text: job.text,
            id: String(job.id),
            from: job.from,
            // 0.5.0：定向投递的落点在收下时就定好了，重启后按原目标继续投。
            target: job.target && typeof job.target === 'object' ? job.target : null,
            routeSource: job.routeSource || null,
            fromSession: job.fromSession || null,
            workspace: job.workspace || null,
            degraded: job.degraded === true,
            // 0.4.22：记下是谁排的；投递仍由主动进程负责（它才有端口）。
            ownerHost: typeof job.ownerHost === 'string' ? job.ownerHost : null,
          }
          if (typeof job.topicId === 'string' && job.topicId) entry.topicId = job.topicId
          if (typeof job.groupId === 'string' && job.groupId) entry.groupId = job.groupId
          // Legacy entries have no status: they are queued. Only "blocked" is ever
          // written explicitly; blocked jobs are loaded but never retried on startup.
          if (job.status === 'blocked') {
            entry.status = 'blocked'
            if (typeof job.blockedReason === 'string' && job.blockedReason) entry.blockedReason = job.blockedReason
            if (typeof job.blockedAt === 'string' && job.blockedAt) entry.blockedAt = job.blockedAt
          }
          if (Number.isFinite(Number(job.attempts)) && Number(job.attempts) > 0) entry.attempts = Math.floor(Number(job.attempts))
          queue.push(entry)
        }
      }
      if (queue.length) log(`[dsh-whaleharmony] restored ${queue.length} delivery job(s) (queued or blocked)`)
    } catch {
      /* 没有队列文件 / 坏了：从空开始 */
    }
  }

  // 2026-12-07：以前按 prompt 文本查重，同一句话发两次会被当成「已经投过」直接丢掉。
  // 现在每条消息带一个不可见标记，history 只认这个标记。
  function jobMarker(id) {
    return `<!-- dsh-peer:${id} -->`
  }

  async function deliveredAlready(job) {
    const marker = jobMarker(job.id)
    ensureV3StateMigrated()
    const want = job.target
      ? normalizeTargetForV3(workspaceRegistryNow(), job.target)
      : desiredTarget()
    try {
      const page = await ctx.schedule.history({ id: await ensureTaskFor(want), limit: 20 })
      const records = page?.records || []
      return records.some((r) => r && typeof r.prompt === 'string' && r.prompt.includes(marker))
    } catch {
      return false
    }
  }

  function recordDelivery(id, ok, extra = {}) {
    try {
      fs.mkdirSync(STORE_DIR, { recursive: true })
      fs.appendFileSync(
        DELIVERY_FILE,
        JSON.stringify({ at: iso(), id, ok, ...extra }) + '\n',
        'utf8',
      )
    } catch (err) {
      warn(`[dsh-whaleharmony] 投递记录写不进去：${err.message}`)
    }
  }

  async function attemptDelivery(job) {
    // 0.4.21：passive 进程不投、也不记假失败——job 留在队列里给主动进程/下次启动。
    if (passive) return 'queued'
    const started = Date.now()
    let ok = false
    try {
      ok = await deliverOnce(job, started)
    } catch (err) {
      // Any delivery-path error only means "this job was not delivered"; it must
      // never escape pump and take the host down.
      const message = String(err?.message ?? err)
      const archived = err?.code === 'peer_target_archived' || /is archived/i.test(message)
      const phase = archived ? 'target-archived' : 'exception'
      warn(`[dsh-whaleharmony] delivery failed (${phase}): ${message}`)
      if (archived) {
        // Stale link/task cleanup is kept, but an accepted job is never dropped and
        // its topic is never deleted: it stays in the queue as an explicit block.
        if (job.target?.kind === 'session') {
          const sid = String(job.target.sessionId)
          saveSettings((disk) => ({
            links: (Array.isArray(disk.links) ? disk.links : []).filter((l) => String(l.local) !== sid),
          }))
          const tasks = { ...(state.tasks || {}) }
          delete tasks['s:' + sid]
          saveState({ tasks })
        }
        job.status = 'blocked'
        job.blockedReason = 'target-archived'
        job.blockedAt = iso()
        job.attempts = Number(job.attempts || 0) + 1
        recordDelivery(job.id, false, {
          phase: 'target-archived',
          error: message,
          waitedMs: Date.now() - started,
          retained: true,
          ...(job.topicId ? { topicId: job.topicId } : {}),
          ...(job.groupId ? { groupId: job.groupId } : {}),
        })
        noteDelivery(job, false, started)
        return 'blocked'
      }
      recordDelivery(job.id, false, {
        phase,
        error: message,
        waitedMs: Date.now() - started,
        ...(job.topicId ? { topicId: job.topicId } : {}),
        ...(job.groupId ? { groupId: job.groupId } : {}),
      })
      ok = false
    }
    noteDelivery(job, ok, started)
    return 'done'
  }

  /** 给 P2P-Net 的光点留一条痕迹：谁发的、投到哪一格、成没成。只留最近 30 条。 */
  function noteDelivery(job, ok, started) {
    try {
      const want = job.target || desiredTarget()
      recentDeliveries.push({
        at: iso(),
        peer: String(job?.from || 'peer'),
        session: want && want.sessionId ? String(want.sessionId) : null,
        ok: !!ok,
        ms: Math.max(0, Date.now() - started),
      })
      if (recentDeliveries.length > 30) recentDeliveries.splice(0, recentDeliveries.length - 30)
    } catch (err) {
      warn(`[dsh-whaleharmony] 投递痕迹记不下：${err.message}`)
    }
  }

  /** 0.5.0：投递审计字段（delivery.jsonl 每行都带）。 */
  function deliveryAudit(job, want, resolvedSession) {
    return {
      routeSource: job.routeSource || (job.target ? 'explicit' : 'default'),
      fromSession: job.fromSession || null,
      resolvedSession:
        resolvedSession || (want && want.kind === 'session' && want.sessionId ? String(want.sessionId) : null),
      workspace:
        job.workspace || (
          want && want.kind === 'new_once'
            ? (want.create?.workspaceId
                ? workspaceDirectoryById(workspaceRegistryNow(), want.create.workspaceId) || String(want.create.workspaceId)
                : (want.create?.cwd ? String(want.create.cwd) : null))
            : null
        ),
      degraded: job.degraded === true,
      ...(job.topicId ? { topicId: job.topicId } : {}),
      ...(job.groupId ? { groupId: job.groupId } : {}),
    }
  }

  async function deliverOnce(job, started) {
    const deadline = started + deliveryRetryMs()
    const routed = Boolean(job.target)
    ensureV3StateMigrated()
    const registry = workspaceRegistryNow()
    const beforeGate = routed ? normalizeTargetForV3(registry, job.target) : desiredTarget()
    // 投递前才做压力闸（以前在 HTTP handler 里 await，发送方会超时重发）。
    // 同一个目标的换棒要互斥：两条消息同时到硬线，不能各起一个接班。
    const gate = await withHandoffLock(beforeGate.sessionId || 'new_once', () => pressureGate(job.from))
    // 闸门里可能刚换过棒：target 要重新算，不能沿用换棒前的那个。
    // 定向投递（job.target）不受换棒影响：explicit 优先于 link/default。
    const want = routed ? normalizeTargetForV3(registry, job.target) : desiredTarget()
    const key = routed ? targetKey(want) : null
    let id = await ensureTaskFor(want)
    const fullText = job.text + (gate || '')
    // 只有 target 真的变了才写：DSH 每次 new_once 都会生成新预留 id，
    // 以前每投一条就新建一个会话。
    const patch = { prompt: fullText }
    const currentTarget = routed
      ? (state.tasks && state.tasks[key] ? state.tasks[key].target : null)
      : state.taskTarget
    if (!currentTarget || !sameTarget(currentTarget, want)) patch.target = want
    try {
      await ctx.schedule.edit({ id, action: 'update', patch })
    } catch (err) {
      warn(`[dsh-whaleharmony] 更新收件箱任务失败，重建：${err.message}`)
      if (routed) {
        const tasks = { ...(state.tasks || {}) }
        delete tasks[key]
        saveState({ tasks })
      } else {
        saveState({ taskId: null, taskTarget: null })
      }
      id = await ensureTaskFor(want)
      try {
        await ctx.schedule.edit({ id, action: 'update', patch })
      } catch (err2) {
        warn(`[dsh-whaleharmony] 重建后仍然编辑不了：${err2.message}`)
        recordDelivery(job.id, false, {
          phase: 'edit',
          error: String(err2.message),
          waitedMs: 0,
          ...deliveryAudit(job, want, null),
        })
        return false
      }
    }
    if (!routed) saveState({ taskTarget: want })

    while (Date.now() < deadline) {
      let r = null
      try {
        r = await ctx.schedule.run({ id })
      } catch (err) {
        warn(`[dsh-whaleharmony] run 抛错：${err.message}`)
      }
      // 任务被另一个宿主删了/换了：重建再投
      if (r && r.code === 'schedule_not_found') {
        warn('[dsh-whaleharmony] 收件箱任务不在了，重建后重投')
        if (routed) {
          const tasks = { ...(state.tasks || {}) }
          delete tasks[key]
          saveState({ tasks })
        } else {
          saveState({ taskId: null, taskTarget: null })
        }
        id = await ensureTaskFor(want)
        try {
          await ctx.schedule.edit({ id, action: 'update', patch })
        } catch (err) {
          recordDelivery(job.id, false, { phase: 'rebuild', error: String(err.message), ...deliveryAudit(job, want, null) })
          return false
        }
        continue
      }
      if (r && r.code === 'schedule_execution_pending') {
        if (await deliveredAlready(job)) {
          recordDelivery(job.id, true, { waitedMs: Date.now() - started, via: 'history', ...deliveryAudit(job, want, null) })
          return true
        }
        await sleep(minRunIntervalMs())
        continue
      }
      // 真正投出去的判据：返回里有 lastDelivery，且目标就是我们要的那个会话
      const delivered = r && r.lastDelivery && r.lastDelivery.messageId
      const targetOk =
        !want.sessionId || !r?.lastDelivery?.targetSessionId || String(r.lastDelivery.targetSessionId) === String(want.sessionId)
      if (!delivered) {
        recordDelivery(job.id, false, {
          phase: 'no-delivery',
          result: r && (r.code || r.id || 'unknown'),
          ...(job.topicId ? { topicId: job.topicId } : {}),
          ...(job.groupId ? { groupId: job.groupId } : {}),
        })
        return false
      }
      if (!targetOk) {
        recordDelivery(job.id, false, {
          phase: 'wrong-target',
          got: r.lastDelivery.targetSessionId,
          want: want.sessionId,
          ...deliveryAudit(job, want, null),
        })
        return false
      }
      // new_once 第一次投出去之后，落点会话就固定下来（DETAIL 里写的语义）。
      // 定向（route）的 new 不写全局钉住：那会改掉这台机器的默认收件人。
      if (!routed && !settings.targetSessionId && want.kind === 'new_once' && r.lastDelivery.targetSessionId) {
        saveSettings({ targetSessionId: String(r.lastDelivery.targetSessionId) })
      }
      recordDelivery(job.id, true, {
        waitedMs: Date.now() - started,
        ...deliveryAudit(job, want, r.lastDelivery.targetSessionId ? String(r.lastDelivery.targetSessionId) : null),
      })
      return true
    }
    warn('[dsh-whaleharmony] 投递重试超时：消息还在 inbox，没进会话')
    recordDelivery(job.id, false, {
      phase: 'retry-timeout',
      waitedMs: Date.now() - started,
      ...(job.topicId ? { topicId: job.topicId } : {}),
      ...(job.groupId ? { groupId: job.groupId } : {}),
    })
    return false
  }

  async function pump() {
    if (pumping) return
    // 没抢到端口的进程不投递；队列留在盘上，等真正持端口的那个进程/下次启动再投。
    if (passive) return
    pumping = true
    try {
      for (;;) {
        // Pick the first job that is not blocked. Blocked jobs stay in the queue (and
        // remain visible) but never wedge the jobs behind them.
        const index = queue.findIndex((j) => j && j.status !== 'blocked')
        if (index < 0) break
        const job = queue[index]
        let outcome = 'done'
        try {
          outcome = await attemptDelivery(job)
        } catch (err) {
          // 队列泵不能被单条消息弄死：记一笔，继续下一条。
          warn(`[dsh-whaleharmony] 投递队列出异常，跳过这条：${err.message}`)
          recordDelivery(job.id, false, {
            phase: 'pump-exception',
            error: String(err.message),
            ...(job.groupId ? { groupId: job.groupId } : {}),
          })
          outcome = 'done'
        }
        if (outcome === 'blocked') {
          // Keep the job in place; saveQueue persists its blocked fields.
          saveQueue()
          continue
        }
        if (outcome === 'queued') {
          // A passive process leaves the job on disk for the active one.
          saveQueue()
          break
        }
        const at = queue.indexOf(job)
        if (at >= 0) queue.splice(at, 1)
        saveQueue()
      }
    } finally {
      pumping = false
    }
  }

  /** 收下就排队，后台去投；HTTP 不再因为「目标正忙」而拖住发送方。 */
  function enqueueDelivery(text, id, from = null, target = null, audit = {}) {
    const job = {
      text,
      id,
      from,
      ownerHost: hostId,
      target: target && typeof target === 'object' ? target : null,
      routeSource: audit.routeSource || null,
      fromSession: audit.fromSession || null,
      workspace: audit.workspace || null,
      degraded: audit.degraded === true,
    }
    if (audit.topicId) job.topicId = String(audit.topicId)
    if (audit.groupId) job.groupId = String(audit.groupId)
    queue.push(job)
    saveQueue()
    void pump()
    return { queued: true, queueDepth: queue.length }
  }

  // ---------------------------------------------------------------- 发送端发件箱（0.4.21）
  // 对端离线/超时/5xx 时消息不丢：落 outbox.jsonl，探活恢复后按原 id 重投；
  // 语义类 4xx（令牌错、超跳）重试也不会好，进死信等人看。id 在首发时冻结，重投永远同一个。
  const outbox = []
  const outboxMax = () => (Number(config.outboxMax) > 0 ? Math.floor(Number(config.outboxMax)) : 500)
  const outboxTtlMs = () =>
    Number(config.outboxTtlDays) > 0 ? Number(config.outboxTtlDays) * 24 * 3600_000 : 7 * 24 * 3600_000
  const outboxRetryMs = () => (Number(config.outboxRetryMs) >= 1000 ? Number(config.outboxRetryMs) : 60_000)

  function loadOutbox() {
    let raw = ''
    try {
      raw = fs.readFileSync(OUTBOX_FILE, 'utf8')
    } catch {
      return
    }
    for (const line of raw.split('\n')) {
      const s = line.trim()
      if (!s) continue
      try {
        const e = JSON.parse(s)
        if (e && typeof e.text === 'string' && e.id && e.to) outbox.push(e)
      } catch {
        /* 坏行跳过 */
      }
    }
    if (outbox.length) log(`[dsh-whaleharmony] 发件箱接上 ${outbox.length} 条待重投（${OUTBOX_FILE}）`)
  }

  function saveOutbox() {
    const release = acquireFileLock(OUTBOX_FILE)
    if (!release) {
      warn('[dsh-whaleharmony] 发件箱被另一个进程锁着，这次没落盘')
      return
    }
    try {
      const text = outbox.length ? outbox.map((e) => JSON.stringify(e)).join('\n') + '\n' : ''
      atomicWriteText(OUTBOX_FILE, text)
    } catch (err) {
      warn(`[dsh-whaleharmony] 发件箱写盘失败：${err.message}`)
    } finally {
      release()
    }
  }

  function trimOutbox() {
    const max = outboxMax()
    const cutoff = Date.now() - outboxTtlMs()
    while (outbox.length > max) {
      const dropped = outbox.shift()
      // 0.4.22：丢最旧是「不丢话」的例外，必须留下看得到的痕迹。
      warn(`[dsh-whaleharmony] 发件箱超过 ${max} 条，丢掉最旧的 ${dropped?.id}（${dropped?.to}）`)
    }
    while (outbox.length && Date.parse(outbox[0].at) < cutoff) {
      const dropped = outbox.shift()
      warn(`[dsh-whaleharmony] 发件箱条目超过保留期，丢掉 ${dropped?.id}（${dropped?.to}）`)
    }
  }

  function enqueueOutbox(entry) {
    outbox.push(entry)
    trimOutbox()
    saveOutbox()
    return { ...entry }
  }

  function recordDeadLetter(entry, error) {
    const release = acquireFileLock(DEAD_LETTER_FILE)
    try {
      fs.mkdirSync(STORE_DIR, { recursive: true })
      fs.appendFileSync(
        DEAD_LETTER_FILE,
        JSON.stringify({ at: iso(), ...entry, error: String(error ?? '') }) + '\n',
        'utf8',
      )
    } catch (err) {
      warn(`[dsh-whaleharmony] 死信写盘失败：${err.message}`)
    } finally {
      release?.()
    }
  }

  /** 只负责搬一条：返回 {ok} / {retry} / {dead}。不碰 outbox，调用方决定。 */
  async function postMessageToPeer(peerName, msg) {
    const p = peers.find((x) => x.name === peerName)
    if (!p) return { ok: false, retry: false, error: `没有配置叫 "${peerName}" 的对端` }
    const url = peerUrl(p)
    if (!url) return { ok: false, retry: false, error: `对端 ${peerName} 没配 url` }
    let res
    try {
      res = await fetch(`${url}/message`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${p.token || token}`,
        },
        body: JSON.stringify({
          from: selfName,
          text: msg.text,
          intent: msg.intent || 'note',
          id: msg.id,
          chain: msg.chain,
          hop: msg.hop,
          ...(msg.originId ? { originId: msg.originId } : {}),
          ...(msg.fromSession ? { fromSession: msg.fromSession } : {}),
          ...(msg.route ? { route: msg.route } : {}),
          ...(msg.topicId ? { topicId: msg.topicId } : {}),
          ...(msg.topicEcho === true ? { topicEcho: true } : {}),
          ...(msg.groupId ? { groupId: msg.groupId } : {}),
        }),
        signal: AbortSignal.timeout(15000),
      })
    } catch (err) {
      // 连接拒绝 / DNS / 超时：对端现在不收，落发件箱等它回来。
      return { ok: false, retry: true, error: String(err?.message ?? err) }
    }
    const body = await res.json().catch(() => ({}))
    if (res.status >= 500 || res.status === 429) {
      return {
        ok: false,
        retry: true,
        error: `HTTP ${res.status} ${body.error ?? ''}`.trim(),
        status: res.status,
        code: typeof body.code === 'string' ? body.code : null,
      }
    }
    if (!body.ok) {
      return {
        ok: false,
        retry: false,
        error: `HTTP ${res.status} ${body.error ?? ''}`.trim(),
        status: res.status,
        code: typeof body.code === 'string' ? body.code : null,
      }
    }
    return { ok: true, body }
  }

  let outboxFlushing = false
  /** 按顺序重投；onlyPeers 给了（Set / 数组）就只重投这些对端（peer_list 探活成功后调）。 */
  async function flushOutbox(onlyPeers = null) {
    if (passive || outboxFlushing || !outbox.length) return
    outboxFlushing = true
    const allow = onlyPeers ? new Set(onlyPeers) : null
    const failStreak = new Map()
    let processed = 0
    let dirty = false
    try {
      for (let i = 0; i < outbox.length; ) {
        const entry = outbox[i]
        if (allow && !allow.has(entry.to)) {
          i += 1
          continue
        }
        // 0.4.22：同一对端连续 3 次失败就放弃本轮剩余条目，下轮再来（丢包型慢对端不拖死一轮）。
        if ((failStreak.get(entry.to) || 0) >= 3) {
          i += 1
          continue
        }
        // 1.1.0 Chorus: group messages are only sent to peers that still advertise
        // chorus+directed. Unknown keeps waiting; an old peer gets a dead letter.
        if (entry.groupId) {
          const cap = await probeChorusCapability(entry.to)
          if (cap.state === 'unsupported') {
            recordDeadLetter({ ...entry, phase: 'chorus-unsupported' }, `Peer ${entry.to} does not support Chorus`)
            outbox.splice(i, 1)
            dirty = true
            processed += 1
            if (processed % 20 === 0) {
              saveOutbox()
              dirty = false
            }
            continue
          }
          if (cap.state === 'unknown') {
            entry.attempts = Number(entry.attempts || 0) + 1
            entry.lastError = cap.error || 'capability unknown'
            entry.lastAttemptAt = iso()
            failStreak.set(entry.to, (failStreak.get(entry.to) || 0) + 1)
            i += 1
            dirty = true
            processed += 1
            if (processed % 20 === 0) {
              saveOutbox()
              dirty = false
            }
            continue
          }
        }
        // 1.0.0: re-check topic capability before every retry. A peer that turns out to
        // be old gets a dead letter (phase "topic-unsupported"); it is never sent bare
        // and never downgraded to a default session.
        if (entry.topicId) {
          const cap = await probeTopicsCapability(entry.to)
          if (cap.state === 'unsupported') {
            recordDeadLetter({ ...entry, phase: 'topic-unsupported' }, `Peer ${entry.to} does not support topics`)
            outbox.splice(i, 1)
            dirty = true
            processed += 1
            if (processed % 20 === 0) {
              saveOutbox()
              dirty = false
            }
            continue
          }
          if (cap.state === 'unknown') {
            entry.attempts = Number(entry.attempts || 0) + 1
            entry.lastError = cap.error || 'capability unknown'
            entry.lastAttemptAt = iso()
            failStreak.set(entry.to, (failStreak.get(entry.to) || 0) + 1)
            i += 1
            dirty = true
            processed += 1
            if (processed % 20 === 0) {
              saveOutbox()
              dirty = false
            }
            continue
          }
        }
        const r = await postMessageToPeer(entry.to, entry)
        if (r.ok) {
          outbox.splice(i, 1)
          failStreak.delete(entry.to)
        } else if (r.retry) {
          entry.attempts = Number(entry.attempts || 0) + 1
          entry.lastError = r.error
          entry.lastAttemptAt = iso()
          failStreak.set(entry.to, (failStreak.get(entry.to) || 0) + 1)
          i += 1
        } else {
          recordDeadLetter(entry, r.error)
          outbox.splice(i, 1)
        }
        dirty = true
        processed += 1
        // 0.4.22：不每条都整份重写；每 20 条落一次，轮末再补一次。
        if (processed % 20 === 0) {
          saveOutbox()
          dirty = false
        }
      }
    } finally {
      if (dirty) saveOutbox()
      outboxFlushing = false
    }
  }

  /** 这个会话还认不认得出来：活的直接有；冷的看投影缓存那份清单。 */
  async function sessionKnown(sessionId) {
    if (!sessionId) return false
    try {
      if (ctx.sessions?.get?.(sessionId)) return true
    } catch {
      /* 忽略：当它不在 */
    }
    try {
      const persistence = ctx.get?.('sessionPersistence')
      if (persistence && typeof persistence.list === 'function') {
        const list = (await persistence.list()) || []
        return list.some((s) => String(s?.header?.id) === String(sessionId))
      }
    } catch (err) {
      warn(`[dsh-whaleharmony] 查会话在不在失败：${err.message}`)
    }
    // 查不出来就别乱判死，当作还在
    return true
  }

  function appendHandoff(row) {
    try {
      fs.mkdirSync(STORE_DIR, { recursive: true })
      fs.appendFileSync(HANDOFFS_FILE, JSON.stringify(row) + '\n', 'utf8')
    } catch (err) {
      warn(`[dsh-whaleharmony] 交接记录写不进去：${err.message}`)
    }
  }

  /**
   * 接班：写一份接力交接 → 按 A 设置起新会话 → 把 targetSessionId 改到新会话。
   * 只从「钉住的会话过阈值 / 钉住的会话不在了」这两条路进来。
   */
  async function startSuccessor(reason, pressure, peer = null) {
    const fromId = settings.targetSessionId == null ? null : String(settings.targetSessionId)
    const peerRow = peer ? peerInfo.get(String(peer)) : null
    const peerSession = peerRow?.pinned ?? null
    const pct = percentOf(pressure)
    const at = iso()
    const cwd = String(settings.defaultWorkspace || target.cwd || '').trim()
    const preset = String(settings.spawnPreset || '').trim()
    const dir = String(settings.handoffDir || '').trim() || path.join(STORE_DIR, 'handoffs')
    const stamp = at.replace(/[:.]/g, '-')
    const file = path.join(dir, `交接-${stamp}.md`)

    const lines = [
      '# 接力交接（dsh-whaleharmony 自动写）',
      '',
      `- 时间：${at}`,
      `- 原因：${reason}`,
      `- 旧会话：${fromId ?? '(没有钉住的会话)'}`,
      `- 上下文：${pressure ? `${pressure.pressureTokens} / ${budgetOf()} = ${pct}%` : '读不到'}`,
      '',
      '## 这一段在干什么',
      '',
      '> 插件只记了「为什么换棒」，事情本身在 `STATE.md` / 交接文档里。接班的第一件事：',
      '> 读 `BOOT.md`，照 §0 判断冷醒还是续醒，再看 `STATE.md` 顶上那段。',
      '',
      '## 还没做的',
      '',
      '- （占位：插件不替你总结。真交接以 `STATE.md` 和项目交接文档为准。）',
      '',
    ]

    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(file, lines.join('\n'), 'utf8')
    } catch (err) {
      warn(`[dsh-whaleharmony] 交接文件写不出来：${err.message}`)
    }

    let create
    try {
      create = createSpecForSession(workspaceRegistryNow(), fromId, cwd, {
        allowAncestor: true,
        fallbackFirst: !cwd,
      })
    } catch (err) {
      warn(`[dsh-whaleharmony] 起接班前无法确定工作区：${err.message}`)
      return null
    }
    if (preset) create.agentPreset = preset
    const boot = settings.spawnReadBoot
      ? '先读 `BOOT.md`，照 §0 判断冷醒还是续醒，再动手。\n\n'
      : ''
    const prompt =
      `${boot}【dsh-whaleharmony 接力】上一个收件会话到线了（${reason}）。\n\n` +
      `接力交接：${file}\n\n` +
      `旧会话：${fromId ?? '(无)'}\n` +
      `上下文：${pressure ? `${pressure.pressureTokens} / ${budgetOf()} = ${pct}%` : '读不到'}\n\n` +
      '后面的 peer 消息会投到这个会话。先把手里这一段收尾、把 `STATE.md` 顶上那段改成现在的状态。'

    let toId = null
    try {
      const before = new Set((ctx.sessions?.list?.() || []).map((s) => String(s.id)))
      const task = await ctx.schedule.create({
        title: `dsh-whaleharmony 接班（${selfName}）`,
        prompt,
        timing: { kind: 'at', at: '2200-01-01T00:00:00.000Z' },
        target: { kind: 'new_once', create },
      })
      let runResult = null
      for (let i = 0; i < 40; i += 1) {
        const r = await ctx.schedule.run({ id: task.id })
        runResult = r
        if (r && r.code === 'schedule_execution_pending') {
          await sleep(500)
          continue
        }
        break
      }
      // 2026-12-07：create 时 DSH 已经预留了 target.sessionId，直接用它，别再猜差集。
      const fromRun = String(runResult?.target?.sessionId || '')
      if (/^session-/.test(fromRun)) toId = fromRun
      // 新会话 id 从「跑完之后多出来的那个」里拿：不依赖 schedule.run 的返回形状。
      for (let i = 0; i < 40 && !toId; i += 1) {
        const fresh = (ctx.sessions?.list?.() || []).filter(
          (s) => !before.has(String(s.id)) && String(s.id) !== fromId,
        )
        if (fresh.length) toId = String(fresh[fresh.length - 1].id)
        else await sleep(250)
      }
      // 临时任务用完就删，别在定时列表里堆
      try {
        await ctx.schedule.edit({ id: task.id, action: 'delete' })
      } catch {
        /* 删不掉也不算失败：它到 2200 年才会响 */
      }
    } catch (err) {
      warn(`[dsh-whaleharmony] 起接班会话失败：${err.message}`)
    }

    const row = { at, fromSession: fromId, toSession: toId, pressure: pct, why: reason, file, peer, peerSession }
    if (toId) {
      saveSettings({ targetSessionId: toId })
      appendHandoff(row)
      log(`[dsh-whaleharmony] 已换棒：${fromId} → ${toId}（${reason}）`)
      return toId
    }
    appendHandoff({ ...row, why: `${reason}（新会话 id 没抓到，钉住的没改）` })
    warn('[dsh-whaleharmony] 起接班失败或没抓到新会话 id：不改钉，留记录')
    return null
  }

  /**
   * 投递前的闸门：钉住的会话还在不在、压力到哪了。
   * 返回要接在消息尾巴上的提醒（没有就是空串）。
   */
  async function pressureGate(from = null) {
    maybeReloadSettings('send') // reload if another process changed settings before judging pressure
    const pinned = settings.targetSessionId == null ? null : String(settings.targetSessionId)
    if (!pinned) return ''
    const own = peerHandoffMode()

    if (!(await sessionKnown(pinned))) {
      if (!own.enabled) {
        warn(`[dsh-whaleharmony] 钉住的会话不在了，但本端接力已关（${own.why}）：不改钉，请人工处理`)
        return `\n\n（插件提醒：钉住的会话 \`${pinned.slice(0, 12)}…\` 不在了。peer 自己的接力已关闭（${own.why}），`
          + `这条没投出去——需要改钉或交给 dsh-handoff 那一棒。）`
      }
      const to = await startSuccessor('钉住的会话不在了', null, from)
      return to
        ? `\n\n（插件提醒：钉住的会话 \`${pinned.slice(0, 12)}…\` 不在了，已起接班会话 \`${to.slice(0, 12)}…\`，这条改投过去。）`
        : `\n\n（插件提醒：钉住的会话 \`${pinned.slice(0, 12)}…\` 不在了，而且接班没起成，请人工看一眼。）`
    }

    const pressure = await pressureOf(pinned)
    const pct = percentOf(pressure)
    if (pct == null) return ''
    const { basis } = denominatorOf(pressure)

    if (pct >= hardAt()) {
  // When our own handoff is off, stay silent: shouting for another plugin's benefit
  // would only make the next session think it should write the handoff itself.
      // 注意别把上面「钉住的会话不在了」那条也闸掉：那是投递失败通知，跟交不交接无关。
      if (!own.enabled) return ''
      const to = await startSuccessor(`到线 ${pct}%`, pressure, from)
      return to
        ? `\n\n（插件提醒：上一个收件会话已到 ${pct}%（${basis}，硬线 ${hardAt()}%），交接已写、接班会话 \`${to.slice(0, 12)}…\` 已起，这条改投过来了。）`
        : `\n\n（插件提醒：这个收件会话已到 ${pct}%（${basis}），过了硬线但接班没起成——立刻写交接。）`
    }
    if (pct >= warnAt()) {
      if (!own.enabled) return ''
      return `\n\n（插件提醒：这个收件会话已到 ${pct}%（${basis}，动笔线 ${warnAt()}%），该写交接了。）`
    }
    return ''
  }

  // ---------------------------------------------------------------- HTTP
  const server = http.createServer(async (req, res) => {
    const reply = (code, obj) => {
      const body = JSON.stringify(obj)
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
      })
      res.end(body)
    }

    try {
      const url = new URL(req.url || '/', 'http://peer.invalid')
      const auth = String(req.headers.authorization || '')
      const given = auth.startsWith('Bearer ') ? auth.slice(7) : String(url.searchParams.get('token') || '')
      if (!safeEqual(given, token)) return reply(401, { ok: false, error: 'unauthorized' })

      if (req.method === 'GET' && url.pathname === '/hello') {
        maybeReloadSettings('hello')   // 0.8.0：/hello 是别人看我们状态最常走的口子，报之前先跟盘
        return reply(200, {
          ok: true,
          name: selfName,
          peer: 'dsh-whaleharmony',
          // version 现在是本插件版本（对端面板显示用）；原来那个数字协议号挪到 protocol，
          // 0.2.0 的对端把 version 当整数读也没关系——这里只是多给一个字段，不删旧的。
          version: PLUGIN_VERSION,
          // 0.5.0：protocol 2 起支持 route（定向投递）与 links；features 让对端知道能力，
          // Capabilities are negotiated up front instead of being guessed after a failure.
          protocol: 2,
          features: { directed: true, links: true, linkCreate: true, topics: true, chorus: true, chorusWatch: true },
          sessions: ctx.sessions.list().length,
          inbox: inbox.length,
          outbox: outbox.length,
          maxHop,
          // 面板对表用：端口、启动时刻、钉住的会话。对端读了这三项，两边的行才是同一个格式。
          port,
          started: STARTED_AT,
          // 0.4.22：本宿主进程的短 id（多宿主共用一份存储时，面板/日志里分得清谁是谁）。
          host: hostShort,
          pinned: settings.targetSessionId == null ? '' : String(settings.targetSessionId),
          // 这个会话（没钉就是全局默认）实际用几跳：对端据此画「小星芒」旁边那个上限。
          hopLimit: maxHopForSession(settings.targetSessionId == null ? '' : String(settings.targetSessionId)),
          // 本端自己那套接力现在干不干活（auto 时看本机有没有 dsh-handoff）。
          handoff: peerHandoffMode(),
          time: iso(),
        })
      }

      // 0.6.0：对端会话清单（「链接」页右列用）。只给活会话，标题来自本机 projcache。
      if (req.method === 'GET' && url.pathname === '/sessions') {
        return reply(200, {
          ok: true,
          name: selfName,
          version: PLUGIN_VERSION,
          features: { directed: true, links: true, linkCreate: true, chorus: true, chorusWatch: true },
          sessions: localSessionRows().map((s) => ({
            id: s.id,
            short: s.short,
            title: s.title,
            preset: s.preset,
            busy: s.busy,
            links: s.links.map((l) => ({ peer: l.peer, remoteHint: l.remoteHint })),
          })),
        })
      }

      // 1.1.0 phase 2: read-only Chorus watch endpoints (group-member authorized, fail closed).
      if (
        req.method !== 'GET' &&
        (url.pathname === '/chorus/activity' ||
          url.pathname === '/chorus/activity/stream' ||
          url.pathname === '/chorus/transcript')
      ) {
        res.setHeader('allow', 'GET')
        return reply(405, { ok: false, code: 'E_METHOD_NOT_ALLOWED', error: 'method not allowed' })
      }

      if (req.method === 'GET' && url.pathname === '/chorus/activity') {
        maybeReloadSettings('chorus-watch')
        const authz = authorizePeerWatch(chorusGroups(), {
          groupId: url.searchParams.get('groupId') || '',
          from: url.searchParams.get('from') || '',
          fromSession: url.searchParams.get('fromSession') || '',
        })
        if (!authz.ok) return reply(authz.status, { ok: false, code: authz.code, error: authz.message })
        const members = []
        for (const m of authz.group.members) {
          if (m.kind === 'local') members.push(await chorusLocalMemberView(m))
        }
        return reply(200, {
          ok: true,
          groupId: authz.group.id,
          asOf: iso(),
          ttlMs: chorusState.ttlMs,
          members,
        })
      }

      if (req.method === 'GET' && url.pathname === '/chorus/activity/stream') {
        maybeReloadSettings('chorus-watch')
        const authz = authorizePeerWatch(chorusGroups(), {
          groupId: url.searchParams.get('groupId') || '',
          from: url.searchParams.get('from') || '',
          fromSession: url.searchParams.get('fromSession') || '',
        })
        if (!authz.ok) return reply(authz.status, { ok: false, code: authz.code, error: authz.message })
        if (chorusPeerStreamCount >= CHORUS_SSE_MAX_UPSTREAM) {
          return reply(503, { ok: false, code: CHORUS_WATCH_ERRORS.BUSY, error: 'too many watch streams' })
        }
        chorusSseHeaders(res)
        res.write(sseRetry(CHORUS_SSE_RETRY_MS))
        chorusAddSubscriber(chorusPeerSubs, authz.group.id, req, res, 'peer')
        void chorusPushGroup(authz.group.id)
        return
      }

      if (req.method === 'GET' && url.pathname === '/chorus/transcript') {
        maybeReloadSettings('chorus-watch')
        const sessionId = String(url.searchParams.get('sessionId') || '').trim()
        const authz = authorizePeerWatch(chorusGroups(), {
          groupId: url.searchParams.get('groupId') || '',
          from: url.searchParams.get('from') || '',
          fromSession: url.searchParams.get('fromSession') || '',
          sessionId,
        })
        if (!authz.ok) return reply(authz.status, { ok: false, code: authz.code, error: authz.message })
        const since = parseSeqParam(url.searchParams.get('sinceSeq'))
        if (!since.ok) return reply(since.status, { ok: false, code: since.code, error: since.message })
        const before = parseSeqParam(url.searchParams.get('beforeSeq'))
        if (!before.ok) return reply(before.status, { ok: false, code: before.code, error: before.message })
        if (since.value != null && before.value != null) {
          return reply(400, { ok: false, code: CHORUS_WATCH_ERRORS.BAD_SEQ, error: 'use either sinceSeq or beforeSeq' })
        }
        let events = []
        try {
          events = await readSessionEvents(ctx.get?.('sessionPersistence'), sessionId, 600)
        } catch {
          return reply(500, { ok: false, error: 'transcript unavailable' })
        }
        const result = buildTranscript(events, {
          sinceSeq: since.value,
          beforeSeq: before.value,
          limit: url.searchParams.get('limit'),
        })
        return reply(200, { ok: true, groupId: authz.group.id, sessionId, ...result })
      }

      // 0.6.0：接链。带令牌的对端要求把它的某个会话和本端一个会话对上：
      //   action = new  → 现建一个（默认语义：对面还没为这一格建过会话）
      //   action = bind → 绑到 session 指定的本端会话（要求存在、活着）
      if (req.method === 'POST' && url.pathname === '/link') {
        const body = await readJson(req)
        const from = (String(body.from ?? 'peer').trim() || 'peer').slice(0, 64)
        const fromSession = String(body.fromSession ?? '').trim().slice(0, 64)
        if (!fromSession) {
          return reply(400, {
            ok: false,
            code: 'E_NO_FROM_SESSION',
            error: '缺 fromSession：接链必须知道对端是哪个会话',
          })
        }
        const action = String(body.action ?? '').trim()
        if (action !== 'new' && action !== 'bind') {
          return reply(400, { ok: false, code: 'E_ACTION', error: 'action 只能是 new 或 bind' })
        }
        const label = String(body.title ?? '').trim().slice(0, 64)
        let sid = ''
        if (action === 'bind') {
          sid = resolveLocalSession(body.session)
          if (!sid) {
            return reply(404, {
              ok: false,
              code: 'E_SESSION_NOT_FOUND',
              error: `本端没有这个活会话：${String(body.session ?? '') || '(空)'}`,
            })
          }
        } else {
          try {
            sid = await createLinkedSession({ initiator: from, label, fromSession })
          } catch (err) {
            return reply(500, { ok: false, code: 'E_CREATE_FAILED', error: `新建会话失败：${err?.message ?? err}` })
          }
          if (!sid) {
            return reply(500, { ok: false, code: 'E_CREATE_FAILED', error: '新建会话失败：宿主没有可用的会话工厂' })
          }
        }
        const row = addLinkRow({
          id: `l-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`,
          peer: from,
          local: sid,
          remoteHint: shortOf(fromSession),
          remoteLabel: label || null,
          ownerHost: hostId,
          createdAt: iso(),
        })
        log(`[dsh-whaleharmony] 接链：${from}/${shortOf(fromSession)} ⇄ ${shortOf(sid)}（${action}）`)
        return reply(200, {
          ok: true,
          link: row,
          session: { id: sid, short: shortOf(sid), title: sessionTitleOf(sid) },
        })
      }

      if (req.method === 'POST' && url.pathname === '/message') {
        const body = await readJson(req)
        const text = String(body.text ?? '').trim()
        const from = (String(body.from ?? 'peer').trim() || 'peer').slice(0, 64)
        if (!text) return reply(400, { ok: false, error: 'text 不能为空' })
        if (text.length > MAX_TEXT) return reply(413, { ok: false, error: `消息超过 ${MAX_TEXT} 字符` })

        const id = String(body.id ?? '').trim() || crypto.randomUUID()
        // 0.4.21：可选 originId（首条生成、转发链原样带）。老对端不带 → 只认 id / hop。
        const originId = String(body.originId ?? '').trim().slice(0, 128)
        const intent = ['question', 'note', 'handoff'].includes(String(body.intent)) ? String(body.intent) : 'note'
        // 链与跳数：发起方给 chain（uuid），每转发一次 hop+1；超过 maxHop 直接拒。
        // 2026-11-27 第二个设计问题——没有协议级状态可查，靠提示语约束不住。
        const chain = String(body.chain ?? '').trim() || crypto.randomUUID()
        const hop = Number.isFinite(Number(body.hop)) && Number(body.hop) >= 1 ? Math.floor(Number(body.hop)) : 1
        const fromSession = String(body.fromSession ?? '').trim().slice(0, 64)

        // 1.0.0: the topic branch. Every check below runs before dedupe/rate-limit and
        // never falls back to the link/default target. Order: format -> existence ->
        // closed -> peer binding -> target session.
        const topicValue = body.topicId
        const topicGiven = topicValue !== undefined && topicValue !== null
        const routeGiven = body.route !== undefined && body.route !== null
        const groupValue = body.groupId
        const groupGiven = groupValue !== undefined && groupValue !== null
        let chorusGroupId = null
        // A topic owner forwards its ticket with topicEcho:true (peer_send does this when
        // the topic is bound on this side). The receiving peer does not own that topic:
        // it delivers the message normally but keeps the topicId so its agent can reply
        // with it. A plain unknown topicId stays a hard 404.
        const topicEcho = body.topicEcho === true
        const rejectMessage = (status, code, message, auditTopicId = null) => {
          recordDelivery(id, false, {
            phase: 'route-rejected',
            code,
            error: String(message),
            routeSource: topicGiven ? 'topic' : 'explicit',
            topicId: auditTopicId,
            fromSession: fromSession || null,
            workspace: null,
            ...(chorusGroupId ? { groupId: chorusGroupId } : {}),
          })
          return reply(status, { ok: false, code, error: String(message) })
        }
        if (groupGiven) {
          if (typeof groupValue !== 'string') {
            return rejectMessage(400, CHORUS_ERRORS.BAD_GROUP, 'groupId must be a string')
          }
          const gid = groupValue.trim()
          if (!isValidGroupId(gid)) {
            return rejectMessage(
              400,
              CHORUS_ERRORS.BAD_GROUP,
              'groupId must be 1-128 letters, numbers, underscores, or hyphens',
            )
          }
          chorusGroupId = gid
        }
        if (chorusGroupId) {
          if (topicGiven) {
            return rejectMessage(400, CHORUS_ERRORS.BAD_GROUP, 'groupId and topicId cannot be combined')
          }
          maybeReloadSettings('chorus-message')
          const group = chorusGroups().find((item) => item.id === chorusGroupId)
          if (!group) return rejectMessage(404, CHORUS_ERRORS.GROUP_NOT_FOUND, 'Chorus group not found')
          if (!fromSession) {
            return rejectMessage(403, CHORUS_ERRORS.FORBIDDEN, 'group messages require fromSession')
          }
          const senderMember = group.members.some(
            (m) => m.kind === 'peer' && String(m.peer) === from && String(m.sessionId) === fromSession,
          )
          if (!senderMember) {
            return rejectMessage(403, CHORUS_ERRORS.FORBIDDEN, 'sender is not a member of this Chorus group')
          }
          const routeSession =
            body.route && typeof body.route === 'object' && typeof body.route.session === 'string'
              ? body.route.session.trim()
              : ''
          if (!routeSession) {
            return rejectMessage(400, CHORUS_ERRORS.BAD_GROUP, 'group messages require route.session')
          }
          if (!group.members.some((m) => m.kind === 'local' && String(m.sessionId) === routeSession)) {
            return rejectMessage(
              403,
              CHORUS_ERRORS.FORBIDDEN,
              'target session is not a member of this Chorus group',
            )
          }
        }
        let topic = null
        if (topicGiven) {
          if (routeGiven) return rejectMessage(400, 'E_ROUTE_AMBIGUOUS', 'route and topicId cannot be combined')
          if (typeof topicValue !== 'string') return rejectMessage(400, 'E_TOPIC_BAD', 'topicId must be a string')
          const tid = topicValue.trim()
          if (!tid || tid.length > TOPIC_ID_MAX) {
            return rejectMessage(400, 'E_TOPIC_BAD', `topicId must be non-empty and at most ${TOPIC_ID_MAX} characters`)
          }
          const rec = getTopic(currentTopics(), tid)
          if (!rec) {
            if (!topicEcho) return rejectMessage(404, 'E_TOPIC_UNKNOWN', 'Unknown topic', tid)
            topic = { id: tid, record: null, target: null, echo: true }
          } else {
            if (rec.closedAt) return rejectMessage(410, 'E_TOPIC_CLOSED', 'Topic is closed', tid)
            if (from !== String(rec.peer)) {
              return rejectMessage(403, 'E_TOPIC_FORBIDDEN', 'from does not match the topic peer', tid)
            }
            const targetInfo = inspectTopicTarget(rec.localSessionId)
            if (!targetInfo.ok) {
              return rejectMessage(targetInfo.archived ? 409 : 403, targetInfo.code, targetInfo.reason, tid)
            }
            topic = { id: tid, record: rec, target: targetInfo, echo: false }
          }
        }

        // 上限按「这一格会话」算：P2P-Net 里给钉住的会话单独设过就听它的，否则回落全局 maxHop。
        const hopCap = maxHopForSession(activeSessionId())
        if (hop > hopCap) {
          return reply(400, {
            ok: false,
            error: `这条链已经是第 ${hop} 跳，上限 ${hopCap}：别在 peer 里继续绕，改走交接文档或共享文件`,
            chain,
            hop,
          })
        }

        // 0.5.0 directed routing. Validation runs before dedupe/rate-limit (kept as-is).
        let route = null
        if (!topic && body.route && typeof body.route === 'object') {
          route = {
            workspace: typeof body.route.workspace === 'string' ? body.route.workspace.trim() : undefined,
            session: typeof body.route.session === 'string' ? body.route.session.trim() : undefined,
          }
        }
        let routed = null
        try {
          routed = route ? await resolveRoute(route) : null
        } catch (err) {
          recordDelivery(id, false, {
            phase: 'route-rejected',
            code: err.code || 'E_ROUTE',
            error: String(err?.message ?? err),
            routeSource: 'explicit',
            fromSession: fromSession || null,
            workspace: route?.workspace || null,
            ...(chorusGroupId ? { groupId: chorusGroupId } : {}),
          })
          return reply(err.status || 400, { ok: false, code: err.code || 'E_ROUTE', error: String(err?.message ?? err) })
        }
        let target = routed ? routed.target : null
        let routeSource = routed ? 'explicit' : 'default'
        if (chorusGroupId && (!routed || !routed.target || routeSource !== 'explicit')) {
          return rejectMessage(
            400,
            CHORUS_ERRORS.BAD_GROUP,
            'group message route could not be resolved to a member session',
          )
        }
        if (topic && !topic.echo) {
          target = { kind: 'session', sessionId: topic.record.localSessionId }
          routeSource = 'topic'
        } else if (!target) {
          const link = findLink(from, fromSession)
          if (link) {
            target = { kind: 'session', sessionId: String(link.local) }
            routeSource = 'link'
          }
        }

        // 0.4.21：去重前置——重试/回环不该消耗限流额度，也不该再起一轮。
        // id 跨重启有效（seen.json）；origin 见过就是这条消息绕回来了。
        if (originId && hasOrigin(originId)) {
          return reply(200, {
            ok: true,
            id,
            intent,
            chain,
            hop,
            duplicate: true,
            reason: 'origin-seen',
            name: selfName,
            queued: false,
            topicId: topic ? topic.id : null,
            ...(chorusGroupId ? { groupId: chorusGroupId } : {}),
          })
        }
        if (hasSeen(id)) {
          return reply(200, {
            ok: true,
            id,
            intent,
            chain,
            hop,
            duplicate: true,
            reason: 'id-seen',
            name: selfName,
            queued: false,
            topicId: topic ? topic.id : null,
            ...(chorusGroupId ? { groupId: chorusGroupId } : {}),
          })
        }

        // 限流：同一来源每小时 maxPerHour 条，超了拒收（发送方会看到 429）
        const now = Date.now()
        const stamps = (rate.get(from) ?? []).filter((t) => now - t < 3600_000)
        if (stamps.length >= maxPerHour) {
          return reply(429, { ok: false, error: `来自 ${from} 的投递超过每小时 ${maxPerHour} 条上限` })
        }
        stamps.push(now)
        rate.set(from, stamps)
        // 限流表别无限涨：来源名可伪造，定期把过期的桶清掉。
        if (rate.size > 200) {
          for (const [k, v] of rate) if (!v.some((t) => now - t < 3600_000)) rate.delete(k)
        }

        addSeen(id)
        if (originId) addOrigin(originId)
        persistSeen()
        const item = {
          id,
          from,
          text,
          intent,
          chain,
          hop,
          ...(originId ? { originId } : {}),
          ...(topic ? { topicId: topic.id } : {}),
          ...(chorusGroupId ? { groupId: chorusGroupId } : {}),
          at: iso(),
        }
        inbox.push(item)
        if (inbox.length > INBOX_MAX) inbox.shift()
        persist(item)
        const boot =
          settings.spawnReadBoot && desiredTarget().kind !== 'session'
            ? '（新会话：先读 `BOOT.md`，照 §0 判断冷醒还是续醒，再处理下面这条。）\n\n'
            : ''
        let framed
        if (chorusGroupId) {
          const advice = `Chorus group: ${chorusGroupId}。这是群广播；不要自动转发；确需在群里回复时用 peer_broadcast 带 groupId="${chorusGroupId}"。`
          framed = boot + `【来自 ${from} 的 peer 消息 · ${intent}】\n\n${text}\n\n${advice}\n\n${jobMarker(id)}`
        } else if (topic) {
          // Topic messages may start a fresh chain at hop=1: no hop+1 / limit advice.
          const advice = `Topic: ${topic.id}。回复：peer_send 带 topicId="${topic.id}"；这是新业务，可新开 chain / hop=1，不必沿用原 chain。`
          framed = boot + `【来自 ${from} 的 peer 消息 · ${intent}】\n\n${text}\n\n${advice}\n\n${jobMarker(id)}`
        } else {
          const rule =
            intent === 'question'
              ? `这条**需要回复**：处理完用 peer_send 回过去，reply 的 intent 用 note（除非你也要问他东西）。`
              : intent === 'handoff'
                ? `这是条交接：回一条很短的确认（intent 用 note）就行，不用展开。`
                : `这条**不需要回复**。知道了就够，别回「收到」占一轮 —— 确有必要才用 peer_send 提问。`
          // Never tell the peer to do something that will be rejected: when the hop
          // limit is reached, point at a shared file / handoff document instead.
          const exhausted = hop >= hopCap
          const advice = exhausted
            ? `（这条链已经用到第 ${hop} 跳 / 上限 ${hopCap}：**别在 peer 里回**——再加一跳会被 400 拒收。` +
              `要答就写进双方约定的共享目录，或写成交接文档，等人来看。）`
            : `（${rule} 回复时 peer 填 "${from}"，并原样带上 chain="${chain}"、hop=${hop + 1}。` +
              `来回别超过 ${hopCap} 跳，超过就写成交接文档或共享文件，等人来看。）`
          framed =
            boot +
            `【来自 ${from} 的 peer 消息 · ${intent} · 第 ${hop} 跳 / 上限 ${hopCap}】\n\n${text}\n\n` +
            advice +
            `\n\n${jobMarker(id)}`
        }
        // 投递前再看钉住的会话/压力（在 pump 里做），HTTP 只负责收下——发送方不用等换棒。
        const sent = enqueueDelivery(framed, id, from, target, {
          routeSource,
          fromSession: fromSession || null,
          workspace: routed?.workspace || (topic && topic.target ? topic.target.workspace : null),
          topicId: topic ? topic.id : null,
          groupId: chorusGroupId,
        })
        return reply(200, {
          ok: true,
          id,
          intent,
          chain,
          hop,
          name: selfName,
          queued: Boolean(sent?.queued),
          route: { source: routeSource, target },
          topicId: topic ? topic.id : null,
          ...(chorusGroupId ? { groupId: chorusGroupId } : {}),
        })
      }

      if (req.method === 'GET' && url.pathname === '/messages') {
        const limit = Math.min(Number(url.searchParams.get('limit')) || 10, INBOX_MAX)
        return reply(200, { ok: true, items: inbox.slice(-limit) })
      }

      return reply(404, { ok: false, error: 'not found' })
    } catch (err) {
      const msg = String(err?.message ?? err)
      if (/too large/i.test(msg)) return reply(413, { ok: false, error: 'body too large' })
      warn(`[dsh-whaleharmony] 请求处理失败：${msg}`)
      return reply(500, { ok: false, error: 'internal error' })
    }
  })

  // ---------------------------------------------------------------- 发现
  let udp = null
  function startDiscovery() {
    if (!discovery) return
    try {
      udp = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      udp.on('message', (buf, rinfo) => {
        let msg = null
        try {
          msg = JSON.parse(buf.toString('utf8'))
        } catch {
          return
        }
        if (!msg || msg.dshPeer !== 'ping') return
        const out = Buffer.from(JSON.stringify({ dshPeer: 'pong', name: selfName, port }))
        udp?.send(out, rinfo.port, rinfo.address)
      })
      udp.on('error', (err) => warn(`[dsh-whaleharmony] UDP 发现不可用：${err.message}`))
      udp.bind(DISCOVERY_PORT)
    } catch (err) {
      warn(`[dsh-whaleharmony] UDP 发现启动失败：${err.message}`)
    }
  }

  function probeDiscovery(waitMs = 1500, targetHost = '255.255.255.255', targetPort = DISCOVERY_PORT) {
    return new Promise((resolve) => {
      if (!udp) return resolve([])
      const found = new Map()
      const onMessage = (buf, rinfo) => {
        try {
          const msg = JSON.parse(buf.toString('utf8'))
          if (msg?.dshPeer === 'pong' && msg.name) {
            found.set(msg.name, { name: msg.name, host: rinfo.address, port: Number(msg.port) || port })
          }
        } catch {
          /* ignore */
        }
      }
      udp.on('message', onMessage)
      const packet = Buffer.from(JSON.stringify({ dshPeer: 'ping', name: selfName }))
      try {
        udp.setBroadcast(true)
        udp.send(packet, targetPort, targetHost)
      } catch (err) {
        warn(`[dsh-whaleharmony] 发现包发送失败：${err.message}`)
      }
      setTimeout(() => {
        udp?.off('message', onMessage)
        for (const item of found.values()) discovered.set(item.name, { ...item, at: iso() })
        resolve([...found.values()])
      }, Math.max(200, Math.min(Number(waitMs) || 1500, 5000)))
    })
  }

  // ---------------------------------------------------------------- 工具
  function peerUrl(p) {
    const url = String(p.url || '').replace(/\/+$/, '')
    return url
  }

  /**
   * Ask the peer's /hello whether it advertises topic support. Returns
   * { state: 'supported' | 'unsupported' | 'unknown' }. "unknown" (offline, timeout,
   * non-2xx) never authorizes a POST by itself: topic sends go to the outbox instead.
   */
  async function probeTopicsCapability(peerName) {
    const p = peers.find((x) => x.name === peerName)
    if (!p) return { state: 'unknown', error: `没有配置叫 "${peerName}" 的对端` }
    const url = peerUrl(p)
    if (!url) return { state: 'unknown', error: `对端 ${peerName} 没配 url` }
    try {
      const res = await fetch(`${url}/hello`, {
        headers: { authorization: `Bearer ${p.token || token}` },
        signal: AbortSignal.timeout(5000),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) return { state: 'unknown', error: `HTTP ${res.status}` }
      const features = body?.features && typeof body.features === 'object' ? { ...body.features } : null
      peerInfo.set(peerName, {
        name: body?.name || peerName,
        started: typeof body?.started === 'string' ? body.started : null,
        pinned: typeof body?.pinned === 'string' && body.pinned ? body.pinned : null,
        features,
      })
      return { state: features?.topics === true ? 'supported' : 'unsupported' }
    } catch (err) {
      return { state: 'unknown', error: String(err?.message ?? err) }
    }
  }

  /**
   * Chorus group messages need both a group-aware peer (features.chorus) and directed
   * delivery (features.directed). Unknown (offline/timeout/non-2xx) is never treated as
   * unsupported: the outbox keeps the message and re-checks before every retry.
   */
  async function probeChorusCapability(peerName) {
    const p = peers.find((x) => x.name === peerName)
    if (!p) return { state: 'unknown', error: `没有配置叫 "${peerName}" 的对端` }
    const url = peerUrl(p)
    if (!url) return { state: 'unknown', error: `对端 ${peerName} 没配 url` }
    try {
      const res = await fetch(`${url}/hello`, {
        headers: { authorization: `Bearer ${p.token || token}` },
        signal: AbortSignal.timeout(5000),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) return { state: 'unknown', error: `HTTP ${res.status}` }
      const features = body?.features && typeof body.features === 'object' ? { ...body.features } : null
      peerInfo.set(peerName, {
        name: body?.name || peerName,
        started: typeof body?.started === 'string' ? body.started : null,
        pinned: typeof body?.pinned === 'string' && body.pinned ? body.pinned : null,
        features,
      })
      const supported = features?.chorus === true && features?.directed === true
      return {
        state: supported ? 'supported' : 'unsupported',
        error: supported ? null : 'peer does not advertise Chorus directed delivery',
      }
    } catch (err) {
      return { state: 'unknown', error: String(err?.message ?? err) }
    }
  }

  async function sendTo(peerName, text, intent = 'note', extra = {}) {
    if (!peers.find((x) => x.name === peerName)) {
      throw new Error(`没有配置叫 "${peerName}" 的对端（已知：${peers.map((x) => x.name).join('、') || '空'}）`)
    }
    // 0.4.21：id 在首发时生成一次并冻结；重投永远用同一个 id（接收端按它去重）。
    const id = String(extra.id || '').trim() || crypto.randomUUID()
    // 发起方自己的 origin 也记进 seenOrigins：这条消息绕回来时直接丢（端到端防回环）。
    const originId = String(extra.originId || '').trim().slice(0, 128) || id
    if (addOrigin(originId)) persistSeen()
    const topicId = extra.topicId ? String(extra.topicId) : null
    const groupId = extra.groupId ? String(extra.groupId).trim() : null
    if (groupId && !isValidGroupId(groupId)) {
      throw chorusError(CHORUS_ERRORS.BAD_GROUP, 'invalid groupId')
    }
    if (groupId && topicId) {
      throw chorusError(CHORUS_ERRORS.BAD_GROUP, 'groupId and topicId cannot be combined')
    }
    // Only the side that owns the topic binding marks the ticket as an echo: the
    // recipient does not own it and must deliver the message normally while keeping
    // the topicId so its agent replies with the same ticket.
    const topicOwned = topicId ? Boolean(getTopic(currentTopics(), topicId)) : false
    // 0.5.0：定向投递。对端 /hello 明确说不支持 features.directed 时，本地降级成默认
    // fall back to the default inbox and record degraded; unprobed peers are sent as-is
    // because old peers ignore unknown fields.
    let route = extra.route && typeof extra.route === 'object' ? extra.route : null
    let degraded = false
    if (route) {
      const info = peerInfo.get(peerName)
      if (!groupId && info && info.features?.directed !== true) {
        route = null
        degraded = true
      }
    }
    const fromSession = String(extra.fromSession || '').trim().slice(0, 64) || null
    const msg = {
      id,
      text,
      intent,
      chain: extra.chain || crypto.randomUUID(),
      hop: extra.hop || 1,
      originId,
      ...(fromSession ? { fromSession } : {}),
      ...(route ? { route } : {}),
      ...(topicId ? { topicId } : {}),
      ...(groupId ? { groupId } : {}),
      ...(topicOwned ? { topicEcho: true } : {}),
    }
    if (groupId) {
      if (!route) throw chorusError(CHORUS_ERRORS.BAD_GROUP, 'group messages require a directed route')
      const cap = await probeChorusCapability(peerName)
      if (cap.state === 'unsupported') {
        throw chorusError(CHORUS_ERRORS.UNSUPPORTED, `peer ${peerName} does not advertise Chorus directed delivery`)
      }
      if (cap.state === 'unknown') {
        enqueueOutbox({
          ...msg,
          to: peerName,
          at: iso(),
          attempts: 0,
          lastError: cap.error || 'capability unknown',
          degraded,
        })
        return {
          ok: true,
          queued: true,
          id,
          chain: msg.chain,
          hop: msg.hop,
          name: null,
          degraded,
          route,
          topicId,
          groupId,
        }
      }
    }
    // 1.0.0: topic messages require features.topics === true on the peer *before* any
    // POST. Explicitly unsupported peers fail locally; an unconfirmed peer gets the
    // outbox (retried only after /hello confirms support, never sent bare).
    if (topicId) {
      const cap = await probeTopicsCapability(peerName)
      if (cap.state === 'unsupported') {
        const err = new Error(`E_TOPIC_UNSUPPORTED: peer ${peerName} does not advertise topics`)
        err.code = 'E_TOPIC_UNSUPPORTED'
        throw err
      }
      if (cap.state === 'unknown') {
        enqueueOutbox({ ...msg, to: peerName, at: iso(), attempts: 0, lastError: cap.error || 'capability unknown', degraded })
        return { ok: true, queued: true, id, chain: msg.chain, hop: msg.hop, name: null, degraded, route: null, topicId }
      }
    }
    const r = await postMessageToPeer(peerName, msg)
    if (r.ok) {
      return {
        ...r.body,
        id,
        queued: false,
        degraded,
        route: topicId ? null : route,
        topicId,
        ...(groupId ? { groupId } : {}),
      }
    }
    if (r.retry) {
      // 对端现在不在线：落发件箱，peer_list 探活或定时器会按原 id 重投。
      enqueueOutbox({ ...msg, to: peerName, at: iso(), attempts: 0, lastError: r.error, degraded })
      return {
        ok: true,
        queued: true,
        id,
        chain: msg.chain,
        hop: msg.hop,
        name: null,
        degraded,
        route: topicId ? null : route,
        topicId,
        ...(groupId ? { groupId } : {}),
      }
    }
    recordDeadLetter({ to: peerName, ...msg }, r.error)
    const err = new Error(`对端 ${peerName} 拒绝：${r.error}`)
    if (r.code) err.code = r.code
    if (Number.isFinite(r.status)) err.status = r.status
    throw err
  }

  // ---------------------------------------------------------------- 0.10.0 optional same-host transport
  // Static config: localEnabled is read once at apply time. Optional host services
  // are probed per call through ctx.get; none of them is added to `inject`.
  const localConfig = normalizeLocalConfig(config, { warn: (message) => warn(message) })
  // Kept in the outer scope: peer_broadcast is registered even when localEnabled is
  // false (remote-only groups), and must not hit a block-scoped ReferenceError.
  let localTransport = null
  if (localConfig.localEnabled) {
    // delivery.jsonl is shared with the remote path. Keep its existing rows and
    // field names untouched; only local rows carry transport:"local".
    const appendLocalAudit = (record) => {
      const release = acquireFileLock(DELIVERY_FILE)
      if (!release) {
        warn('[dsh-whaleharmony] Local audit skipped: delivery.jsonl is locked by another process')
        return false
      }
      try {
        fs.mkdirSync(STORE_DIR, { recursive: true })
        fs.appendFileSync(DELIVERY_FILE, `${JSON.stringify(record)}\n`, 'utf8')
        return true
      } catch (err) {
        warn(`[dsh-whaleharmony] Local audit write failed: ${err.message}`)
        return false
      } finally {
        release()
      }
    }

    localTransport = createLocalTransport({
      config: { ...config, ...localConfig, maxPerHour, maxHop },
      adapter: {
        getService: (serviceName) => {
          try {
            return typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined
          } catch {
            return undefined
          }
        },
        getSessions: () => ctx.sessions,
        getAllowWorkspaces: () => {
          maybeReloadSettings('local')
          return Array.isArray(settings.allowWorkspaces) ? settings.allowWorkspaces : []
        },
        getSettings: () => ({
          defaultWorkspace: settings.defaultWorkspace,
          spawnPreset: settings.spawnPreset,
        }),
        defaultSessionShape,
        assignToWorkspace,
        checkPressure: async (targetId) => {
          // Read-only: reuse pressureOf/percentOf/hardAt, never pressureGate,
          // because the latter may write a handoff or re-pin a session.
          const pressure = await pressureOf(targetId)
          const percent = percentOf(pressure)
          return percent != null && percent >= hardAt() ? { over: true, percent } : { over: false, percent }
        },
        audit: appendLocalAudit,
        warn,
        now: () => Date.now(),
      },
    })

    ctx.tools.register(
      {
        name: LOCAL_TOOL,
        description:
          'Same-host local messaging between top-level sessions (only registered when localEnabled is true). ' +
          'action="list" lists allowed top-level sessions; action="send" queues or steers an attributed relay into an allowed ' +
          'top-level session; action="create" opens a titled top-level session in an allowed workspace with a chosen preset ' +
          'and sends its first relay. Defaults to queue; returns acceptance, not the other agent\'s reply. Local failures ' +
          'are never retried over the remote HTTP or schedule transport.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'send', 'create'],
              description: 'list sessions / send to one session / create a titled session and send its first message.',
            },
            query: { type: 'string', description: 'list: case-insensitive substring to match against full session id or title.' },
            workspace: {
              type: 'string',
              description: 'list/create: absolute registered workspace path; must be inside settings.allowWorkspaces.',
            },
            limit: { type: 'integer', description: `list: number of rows to return, 1 to 100 (default ${20}).` },
            session_id: { type: 'string', description: 'send: target top-level session id.' },
            message: {
              type: 'string',
              description: 'send/create: required non-blank text; delivered verbatim after the attribution header.',
            },
            delivery: {
              type: 'string',
              enum: ['queue', 'steer'],
              description: 'send: queue (default) calls followup; steer calls steer. Omitted uses localDefaultDelivery.',
            },
            intent: {
              type: 'string',
              enum: ['note', 'question', 'handoff'],
              description: 'send: note (default) requires no reply; question asks for one; handoff passes work over.',
            },
            chain: {
              type: 'string',
              description: 'send: chain id copied from the received metadata when replying; omitted starts a fresh chain.',
            },
            hop: {
              type: 'integer',
              description: 'send: hop number of THIS message, at least 1 (default 1); when replying use received hop + 1.',
            },
            originId: {
              type: 'string',
              description: 'send: message id shown in the received metadata; prevents a local relay from looping back.',
            },
            title: { type: 'string', description: 'create: non-blank title after trimming, at most 120 characters.' },
            agentPreset: {
              type: 'string',
              description: 'create: explicit preset id; omitted falls back to caller preset, spawnPreset, then host default.',
            },
          },
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        // No timeoutMs here. rc.4's timeout wrapper is cooperative and would
        // replace a late accepted delivery with TOOL_TIMEOUT, inviting a retry.
        // Caller cancellation is honored before any steer/followup/acceptance.
        isConcurrencySafe: () => false,
        presentCall: (args) => {
          const action = ['list', 'send', 'create'].includes(args?.action) ? args.action : ''
          return {
            card: 'generic',
            kind: action === 'list' ? 'search' : 'other',
            title: action ? `peer_local ${action}` : 'peer_local',
          }
        },
        execute(args = {}, exec = {}) {
          return localTransport.execute(args, exec)
        },
      },
      {},
    )
  }

  ctx.tools.register(
    {
      name: 'peer_broadcast',
      description:
        'Broadcast a message from your current local session to every other member of a configured Chorus group. ' +
        'Local recipients use the same-host fast lane (requires localEnabled: true); remote recipients use composed ' +
        'point-to-point messages to their configured peer and session. Each recipient is reported separately; queued ' +
        'is not delivered. Reuse the returned broadcastId to retry idempotently.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['groupId', 'text'],
        properties: {
          groupId: { type: 'string', description: 'Chorus group id shown in the Chorus group API.' },
          text: { type: 'string', description: 'Message body, plain text, 1 to 24000 characters.' },
          intent: {
            type: 'string',
            enum: ['note', 'question', 'handoff'],
            description: 'How recipients should treat the message. Defaults to note.',
          },
          broadcastId: {
            type: 'string',
            description:
              'Optional idempotency key (1-128 printable characters). Same broadcastId + recipient reuses the same message id; omit to start a new broadcast.',
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      isConcurrencySafe: () => false,
      async execute(args = {}, exec = {}) {
        const groupId = typeof args.groupId === 'string' ? args.groupId.trim() : ''
        if (!groupId || !isValidGroupId(groupId)) {
          throw chorusError(CHORUS_ERRORS.BAD_ARGS, 'groupId must be 1-128 letters, numbers, underscores, or hyphens')
        }
        const text = typeof args.text === 'string' ? args.text : ''
        if (!text.trim()) throw chorusError(CHORUS_ERRORS.BAD_ARGS, 'text must not be empty')
        if (text.length > 24000) throw chorusError(CHORUS_ERRORS.BAD_ARGS, 'text must be at most 24000 characters')
        const intent = ['note', 'question', 'handoff'].includes(args.intent) ? args.intent : 'note'
        let broadcastId = crypto.randomUUID()
        if (args.broadcastId !== undefined && args.broadcastId !== null) {
          const clean = validBroadcastId(args.broadcastId)
          if (!clean) {
            throw chorusError(
              CHORUS_ERRORS.BAD_ARGS,
              `broadcastId must be 1-${CHORUS_BROADCAST_ID_MAX} printable characters`,
            )
          }
          broadcastId = clean
        }

        maybeReloadSettings('chorus-broadcast')
        const group = chorusGroups().find((item) => item.id === groupId)
        if (!group) throw chorusError(CHORUS_ERRORS.GROUP_NOT_FOUND, 'no Chorus group with that id')
        const callerId = String(exec?.agent?.session?.header?.id ?? exec?.agent?.session?.id ?? '').trim()
        if (!callerId || !group.members.some((m) => m.kind === 'local' && m.sessionId === callerId)) {
          throw chorusError(CHORUS_ERRORS.NOT_MEMBER, 'only a local member session can broadcast to this group')
        }
        const message = chorusMessage(group, text)
        if (message.length > MAX_TEXT) {
          throw chorusError(CHORUS_ERRORS.BAD_ARGS, `assembled Chorus message exceeds ${MAX_TEXT} characters`)
        }
        const recipients = group.members.filter((m) => !(m.kind === 'local' && m.sessionId === callerId))
        if (!recipients.length) throw chorusError(CHORUS_ERRORS.BAD_ARGS, 'group has no other members')

        const results = await Promise.all(
          recipients.map(async (member) => {
            const target =
              member.kind === 'local'
                ? { kind: 'local', sessionId: member.sessionId }
                : { kind: 'peer', peer: member.peer, sessionId: member.sessionId }
            const id = deriveBroadcastMessageId(broadcastId, member)
            const failure = (err) => ({
              target,
              status: 'failed',
              id,
              ...(err?.code ? { code: String(err.code) } : {}),
              error: String(err?.message ?? err),
            })

            if (member.kind === 'local') {
              if (!localConfig.localEnabled) {
                return {
                  target,
                  status: 'failed',
                  id,
                  code: CHORUS_ERRORS.LOCAL_DISABLED,
                  error: 'set localEnabled to true to broadcast to local sessions',
                }
              }
              if (!localTransport) return failure(new Error('local transport unavailable'))
              try {
                await localTransport.execute(
                  { action: 'send', session_id: member.sessionId, message, intent, delivery: 'queue', originId: id },
                  exec,
                )
                return { target, status: 'delivered', id, duplicate: false }
              } catch (err) {
                if (err?.code === 'E_LOCAL_ORIGIN_SEEN') {
                  return { target, status: 'delivered', id, duplicate: true }
                }
                return failure(err)
              }
            }

            try {
              const r = await sendTo(member.peer, message, intent, {
                fromSession: callerId,
                route: { session: member.sessionId },
                groupId: group.id,
                id,
                originId: id,
              })
              return {
                target,
                status: r?.queued ? 'queued' : 'delivered',
                id,
                ...(r?.duplicate === true ? { duplicate: true } : {}),
              }
            } catch (err) {
              if (err?.retained === true) {
                return {
                  target,
                  status: 'blocked',
                  id,
                  ...(err?.code ? { code: String(err.code) } : {}),
                  error: String(err?.message ?? err),
                }
              }
              return failure(err)
            }
          }),
        )

        const counts = { delivered: 0, queued: 0, blocked: 0, failed: 0 }
        for (const result of results) counts[result.status] += 1
        return {
          ok: counts.failed === 0 && counts.blocked === 0,
          broadcastId,
          group: { id: group.id, name: group.name },
          counts,
          complete: counts.delivered === results.length,
          results,
        }
      },
    },
    {},
  )

  ctx.tools.register(
    {
      name: 'peer_send',
      description:
        'Send a message to another DSH agent on the same network running the dsh-whaleharmony plugin. The peer agent receives it as a chat message in its inbox session and starts a turn, so it can reply with peer_send. Use peer_list first when unsure which peers exist. Pass topicId to route the message through a topic binding (the peer must advertise features.topics); replies with the same topicId start a fresh chain at hop=1.',
      parameters: {
        type: 'object',
        properties: {
          peer: { type: 'string', description: 'Peer name as configured on this side.' },
          text: { type: 'string', description: 'Message body, plain text, at most 24k characters.' },
          intent: {
            type: 'string',
            enum: ['note', 'question', 'handoff'],
            description:
              'What the peer should do with it. note (default) = no reply expected, use it for anything informational; question = you need an answer; handoff = pass work over, one short acknowledgement comes back.',
          },
          chain: {
            type: 'string',
            description:
              'Chain id when replying: copy the chain the incoming message showed. Omit to start a new chain.',
          },
          hop: {
            type: 'number',
            description:
              'Hop number of THIS message. When replying use the hop the message showed + 1. Omit for 1 (new chain).',
          },
          originId: {
            type: 'string',
            description:
              'Forwarded-message origin (optional). When relaying a message onward, pass the originId the incoming message showed; a message that loops back to its origin is dropped instead of starting another turn.',
          },
          topicId: {
            type: 'string',
            description:
              'Topic id from peer_topic create or from an incoming message (optional). Only delivered to peers whose /hello advertises features.topics === true; the peer routes it straight into the bound session. Retries keep the same topicId.',
          },
          route: {
            type: 'object',
            description:
              'Directed delivery (protocol 2 peers only): { workspace?: string, session?: "new" | "<sessionId>" }. Omitted = the peer routes by its link table / default inbox. New peers downgrade to the default inbox and report degraded:true when the target peer has no features.directed.',
            properties: {
              workspace: { type: 'string', description: 'Target workspace path on the peer; must be inside its allowWorkspaces.' },
              session: { type: 'string', description: '"new" to open a session there, or an existing session id on the peer.' },
            },
            additionalProperties: false,
          },
        },
        required: ['peer', 'text'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
      },
      timeoutMs: 20000,
      isConcurrencySafe: () => true,
      async execute(args = {}, exec = {}) {
        const peer = String(args.peer || '')
        const text = String(args.text || '').trim()
        const intent = ['question', 'note', 'handoff'].includes(String(args.intent)) ? String(args.intent) : 'note'
        if (!text) throw new Error('text 不能为空')
        const chain = String(args.chain || '').trim() || null
        const hop = Number.isFinite(Number(args.hop)) && Number(args.hop) >= 1 ? Math.floor(Number(args.hop)) : 1
        const originId = String(args.originId || '').trim() || null
        const route = args.route && typeof args.route === 'object' ? { ...args.route } : null
        let topicId = null
        if (args.topicId !== undefined && args.topicId !== null) {
          if (typeof args.topicId !== 'string') {
            const err = new Error(`${TOPIC_ERRORS.BAD_ARGS}: topicId must be a string`)
            err.code = TOPIC_ERRORS.BAD_ARGS
            throw err
          }
          const tid = args.topicId.trim()
          if (!tid || tid.length > TOPIC_ID_MAX) {
            const err = new Error(`${TOPIC_ERRORS.BAD_ARGS}: topicId must be non-empty and at most ${TOPIC_ID_MAX} characters`)
            err.code = TOPIC_ERRORS.BAD_ARGS
            throw err
          }
          topicId = tid
        }
        if (topicId && route) {
          const err = new Error(`${TOPIC_ERRORS.BAD_ARGS}: route and topicId cannot be combined`)
          err.code = TOPIC_ERRORS.BAD_ARGS
          throw err
        }
        const fromSession =
          String(exec?.agent?.session?.header?.id ?? exec?.agent?.session?.id ?? '').trim().slice(0, 64) || null
        const r = await sendTo(peer, text, intent, { chain, hop, originId, route, fromSession, topicId })
        // 只回 JSON 里能表达的值：对端可能不回 id，undefined 会让 output 校验失败。
        return {
          ok: true,
          peer,
          intent,
          id: r?.id ?? null,
          remote: r?.name ?? null,
          chain: r?.chain ?? chain,
          hop,
          queued: Boolean(r?.queued),
          degraded: r?.degraded === true,
          route: r?.route ?? null,
          topicId: r?.topicId ?? topicId ?? null,
          fromSession,
        }
      },
    },
    {},
  )

  ctx.tools.register(
    {
      name: 'peer_topic',
      description:
        'Manage topic bindings. A topic routes a peer\'s messages carrying the same topicId straight into one bound local session. ' +
        'action="list" (optional peer) returns topics with closedAt and pendingBlocks; action="create" requires peer and takes an optional sessionId (default: the calling session); ' +
        'action="rebind" requires topicId and sessionId (a live top-level session inside allowWorkspaces) and resumes the topic\'s blocked deliveries; ' +
        'action="close" requires topicId and refuses with E_TOPIC_PENDING while undelivered blocked jobs remain. Never writes settings.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'create', 'rebind', 'close'],
            description: 'list / create / rebind / close.',
          },
          peer: {
            type: 'string',
            description: 'create: name of the configured peer that will be allowed to write to this topic (list: optional filter).',
          },
          sessionId: {
            type: 'string',
            description: 'create/rebind: local top-level session id to bind (create defaults to the calling session).',
          },
          topicId: {
            type: 'string',
            description: 'rebind/close: topic id returned by create or list.',
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
      },
      timeoutMs: 10000,
      isConcurrencySafe: () => false,
      async execute(args = {}, exec = {}) {
        const action = typeof args?.action === 'string' ? args.action.trim() : ''
        if (!action) throw topicError(TOPIC_ERRORS.BAD_ARGS, 'action is required')
        if (action === 'list') {
          const peerFilter = typeof args.peer === 'string' ? args.peer.trim() : ''
          const doc = currentTopics()
          const rows = listTopicEntries(doc, peerFilter ? { peer: peerFilter } : {})
          return { ok: true, topics: rows.map((t) => topicView(t.id, t)) }
        }
        if (action === 'create') {
          const peer = typeof args.peer === 'string' ? args.peer.trim() : ''
          if (!peer) throw topicError(TOPIC_ERRORS.BAD_ARGS, 'create requires peer')
          if (!peers.some((p) => String(p?.name) === peer)) {
            throw topicError(TOPIC_ERRORS.FORBIDDEN, `peer "${peer}" is not configured`)
          }
          const callerId = String(
            exec?.agent?.session?.header?.id ?? exec?.agent?.session?.id ?? exec?.agent?.id ?? '',
          ).trim()
          const rawSession = typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : callerId
          if (!rawSession) throw topicError(TOPIC_ERRORS.BAD_ARGS, 'create requires sessionId (the caller has no session)')
          const sid = resolveTopicSessionId(rawSession)
          const target = inspectTopicTarget(sid)
          if (!target.ok) throw topicError(TOPIC_ERRORS.FORBIDDEN, target.reason)
          const result = mutateTopics((doc) => {
            if (countTopics(doc) >= TOPIC_MAX) {
              throw topicError(TOPIC_ERRORS.LIMIT, `topics.json already holds ${TOPIC_MAX} entries`)
            }
            const id = newTopicId()
            const record = newTopicRecord({
              peer,
              localSessionId: target.sessionId,
              workspace: target.workspace,
              now: iso(),
            })
            return { doc: addTopic(doc, id, record), value: { id, record } }
          })
          return { ok: true, topic: topicView(result.value.id, result.value.record) }
        }
        if (action === 'rebind') {
          const rawTopic = typeof args.topicId === 'string' ? args.topicId.trim() : ''
          if (!rawTopic || rawTopic.length > TOPIC_ID_MAX) throw topicError(TOPIC_ERRORS.BAD_ARGS, 'rebind requires topicId')
          const rawSession = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
          if (!rawSession) throw topicError(TOPIC_ERRORS.BAD_ARGS, 'rebind requires sessionId')
          const before = getTopic(currentTopics(), rawTopic)
          if (!before) throw topicError(TOPIC_ERRORS.UNKNOWN, `unknown topic: ${rawTopic}`)
          if (before.closedAt) throw topicError(TOPIC_ERRORS.CLOSED, `topic is closed: ${rawTopic}`)
          const sid = resolveTopicSessionId(rawSession)
          const target = inspectTopicTarget(sid)
          if (!target.ok) throw topicError(TOPIC_ERRORS.FORBIDDEN, target.reason)
          const result = mutateTopics((doc) => {
            const cur = getTopic(doc, rawTopic)
            if (!cur) throw topicError(TOPIC_ERRORS.UNKNOWN, `unknown topic: ${rawTopic}`)
            if (cur.closedAt) throw topicError(TOPIC_ERRORS.CLOSED, `topic is closed: ${rawTopic}`)
            const nextRecord = {
              ...cur,
              localSessionId: target.sessionId,
              workspace: target.workspace,
              updatedAt: iso(),
            }
            return {
              doc: { version: doc.version, topics: { ...doc.topics, [rawTopic]: nextRecord } },
              value: { record: nextRecord },
            }
          })
          // Queued is the default status: resuming clears the explicit blocked fields.
          let resumed = 0
          for (const job of queue) {
            if (job && job.topicId === rawTopic && job.status === 'blocked') {
              delete job.status
              delete job.blockedReason
              delete job.blockedAt
              // The resumed delivery follows the new binding, never the archived session.
              job.target = { kind: 'session', sessionId: target.sessionId }
              job.workspace = target.workspace
              resumed += 1
            }
          }
          if (resumed) {
            saveQueue()
            void pump()
          }
          return { ok: true, topic: topicView(rawTopic, result.value.record), resumed }
        }
        if (action === 'close') {
          const rawTopic = typeof args.topicId === 'string' ? args.topicId.trim() : ''
          if (!rawTopic || rawTopic.length > TOPIC_ID_MAX) throw topicError(TOPIC_ERRORS.BAD_ARGS, 'close requires topicId')
          const before = getTopic(currentTopics(), rawTopic)
          if (!before) throw topicError(TOPIC_ERRORS.UNKNOWN, `unknown topic: ${rawTopic}`)
          if (before.closedAt) return { ok: true, topic: topicView(rawTopic, before) }
          if (pendingBlocksFor(rawTopic) > 0) {
            throw topicError(
              TOPIC_ERRORS.PENDING,
              `topic ${rawTopic} still has undelivered blocked jobs; rebind them before closing`,
            )
          }
          const result = mutateTopics((doc) => {
            const cur = getTopic(doc, rawTopic)
            if (!cur) throw topicError(TOPIC_ERRORS.UNKNOWN, `unknown topic: ${rawTopic}`)
            const next = closeTopic(doc, rawTopic, iso())
            return { doc: next, value: { record: next.topics[rawTopic] } }
          })
          return { ok: true, topic: topicView(rawTopic, result.value.record) }
        }
        throw topicError(TOPIC_ERRORS.BAD_ARGS, `unknown action: ${action}`)
      },
    },
    {},
  )

  ctx.tools.register(
    {
      name: 'peer_set_defaults',
      description:
        'Read or change what a spawned session looks like: which agent preset, whether it reads BOOT.md first, and which workspace it lands in. No arguments returns the current settings. Writes $DSH_HOME/storages/dsh-peer/settings.json, so the settings panel and this tool edit the same file.',
      parameters: {
        type: 'object',
        properties: {
          spawnPreset: { type: 'string', description: 'Agent preset id for spawned sessions; empty string = follow the current session.' },
          spawnReadBoot: { type: 'boolean', description: 'Inject "read BOOT.md first" into a newly spawned session (default true).' },
          defaultWorkspace: { type: 'string', description: 'Absolute workspace path for spawned sessions (must exist).' },
          targetSessionId: { type: 'string', description: 'Pinned inbox session for peer messages; empty string = unpin.' },
          allowWorkspaces: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Workspace roots allowed as directed-delivery targets (realpath prefix match). Empty = directed delivery disabled.',
          },
          contextBudget: { type: 'number', description: 'Pressure denominator in tokens (default 500000).' },
          handoffWarn: { type: 'number', description: 'Percent that appends "write the handoff now" (default 60).' },
          handoffHard: { type: 'number', description: 'Percent that makes the plugin write the handoff and start the successor (default 65).' },
          handoff: {
            type: 'string',
            enum: ['auto', 'on', 'off'],
            description:
              'Whether this side runs its own handoff. auto (default) = defer to dsh-handoff when that plugin is installed; on = always do it; off = never.',
          },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
      },
      timeoutMs: 10000,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        return withSettings(async () => {
        const patch = {}
        if (typeof args.spawnPreset === 'string') patch.spawnPreset = args.spawnPreset.trim()
        if (typeof args.spawnReadBoot === 'boolean') patch.spawnReadBoot = args.spawnReadBoot
        if (typeof args.defaultWorkspace === 'string') {
          const p = args.defaultWorkspace.trim()
          if (p && !fs.existsSync(p)) throw new Error(`工作区不存在：${p}`)
          patch.defaultWorkspace = p
        }
        if (typeof args.targetSessionId === 'string') patch.targetSessionId = args.targetSessionId.trim() || null
        if (Array.isArray(args.allowWorkspaces)) {
          patch.allowWorkspaces = args.allowWorkspaces.map((x) => String(x || '').trim()).filter(Boolean)
        }
        if (Number.isFinite(Number(args.contextBudget)) && Number(args.contextBudget) > 0) {
          patch.contextBudget = Math.floor(Number(args.contextBudget))
        }
        if (Number.isFinite(Number(args.handoffWarn)) && Number(args.handoffWarn) > 0) {
          patch.handoffWarn = Number(args.handoffWarn)
        }
        if (Number.isFinite(Number(args.handoffHard)) && Number(args.handoffHard) > 0) {
          patch.handoffHard = Number(args.handoffHard)
        }
        if (typeof args.handoff === 'string') {
          const m = args.handoff.trim().toLowerCase()
          if (!['auto', 'on', 'off'].includes(m)) throw new Error('handoff 只能是 auto / on / off')
          patch.handoff = m
        }
        if (Number.isFinite(Number(args.contextBudget)) && Number(args.contextBudget) > 0) {
          budgetExplicit = true
        }
        if (Object.keys(patch).length) saveSettings(patch)
        // Toggling handoff also restores emergency-lifted thresholds (>100 counts as lifted).
        if (typeof patch.handoff === 'string') healHandoffThresholds(`handoff→${patch.handoff}`)
        return { ok: true, settings: { ...settings }, file: SETTINGS_FILE }
        })
      },
    },
    {},
  )

  ctx.tools.register(
    {
      name: 'peer_pin',
      description:
        'Pin the peer inbox to one session: further peer messages are delivered into that session instead of opening a new one each time. Pass sessionId to pin, clear:true to unpin. Writes the same settings.json the panel edits.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Session id to pin — usually the session you are talking in.' },
          clear: { type: 'boolean', description: 'true = unpin (go back to "a new session per message").' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
      },
      timeoutMs: 10000,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        return withSettings(async () => {
          if (args.clear) {
            const next = saveSettings({ targetSessionId: null })
            return { ok: true, pinned: null, settings: next, file: SETTINGS_FILE }
          }
          const sid = String(args.sessionId || '').trim()
          if (!sid) throw new Error('给 sessionId，或者传 clear:true 取消钉住')
          if (!(await sessionKnown(sid))) throw new Error(`这个会话认不出来（被删了？）：${sid}`)
          const next = saveSettings({ targetSessionId: sid })
          return { ok: true, pinned: sid, settings: next, file: SETTINGS_FILE }
        })
      },
    },
    {},
  )

  ctx.tools.register(
    {
      name: 'peer_link',
      description:
        'Manage 1:1 peer links (protocol 2): a link routes messages from one peer (optionally one of its sessions, remoteHint) into one local session. list/create/remove. Legacy peer_pin still works and remains the default inbox.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'create', 'remove'], description: 'list (default) / create / remove.' },
          peer: { type: 'string', description: 'Peer name as configured on this side.' },
          localSession: { type: 'string', description: 'Local session id that should receive this peer\'s messages.' },
          remoteHint: {
            type: 'string',
            description: 'Optional peer-side session code used in fromSession to pick this link; empty = default link for the peer.',
          },
          id: { type: 'string', description: 'Link id for remove.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
      },
      timeoutMs: 10000,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        return withSettings(async () => {
          const action = String(args.action || 'list').trim()
          if (action === 'list') return { ok: true, links: listLinks(), file: SETTINGS_FILE }
          if (action === 'create') {
            const peer = String(args.peer || '').trim()
            const local = String(args.localSession || '').trim()
            if (!peer || !local) throw new Error('create 需要 peer 和 localSession')
            if (!peers.find((p) => p.name === peer)) {
              throw new Error(`没有配置叫 "${peer}" 的对端（已知：${peers.map((p) => p.name).join('、') || '空'}）`)
            }
            const st = await sessionState(local)
            if (st.state === 'missing') throw new Error(`本地会话不存在：${local}`)
            if (st.state === 'archived') throw new Error(`本地会话已归档：${local}`)
            const rows = linkRows()
            const dup = rows.find((l) => String(l.peer) === peer && String(l.local) === local)
            if (dup) return { ok: true, links: listLinks(), created: dup, existing: true, file: SETTINGS_FILE }
            const link = {
              id: 'l-' + crypto.randomUUID().slice(0, 8),
              peer,
              local,
              remoteHint: String(args.remoteHint || '').trim(),
              ownerHost: hostId,
              createdAt: iso(),
            }
            saveSettings((disk) => ({ links: [...(Array.isArray(disk.links) ? disk.links : []), link] }))
            return { ok: true, links: listLinks(), created: link, file: SETTINGS_FILE }
          }
          if (action === 'remove') {
            const id = String(args.id || '').trim()
            const peer = String(args.peer || '').trim()
            const local = String(args.localSession || '').trim()
            if (!id && !(peer && local)) throw new Error('remove 需要 id，或 peer + localSession')
            saveSettings((disk) => ({
              links: (Array.isArray(disk.links) ? disk.links : []).filter(
                (l) => !(id && String(l.id) === id) && !(peer && local && String(l.peer) === peer && String(l.local) === local),
              ),
            }))
            return { ok: true, links: listLinks(), file: SETTINGS_FILE }
          }
          throw new Error('action 只能是 list / create / remove')
        })
      },
    },
    {},
  )

  ctx.tools.register(
    {
      name: 'peer_list',
      description:
        'List the dsh-whaleharmony peers configured on this side, probe each one with GET /hello, and report which are online. Read-only.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
      },
      timeoutMs: 30000,
      isConcurrencySafe: () => true,
      async execute() {
        const out = []
        for (const p of peers) {
          const url = peerUrl(p)
          const row = { name: p.name ?? '(未命名)', url: url || null }
          if (!url) {
            out.push({ ...row, online: false, remoteName: null, remoteSessions: null, error: '未配置 url' })
            continue
          }
          try {
            const res = await fetch(`${url}/hello`, {
              headers: { authorization: `Bearer ${p.token || token}` },
              signal: AbortSignal.timeout(5000),
            })
            const body = await res.json().catch(() => ({}))
            const features = body?.features && typeof body.features === 'object' ? { ...body.features } : null
            // 0.5.0：任何一次 /hello 探测都更新能力缓存，发送端据此决定要不要降级。
            peerInfo.set(row.name, {
              name: body?.name || row.name,
              started: typeof body?.started === 'string' ? body.started : null,
              pinned: typeof body?.pinned === 'string' && body.pinned ? body.pinned : null,
              features,
            })
            out.push({
              ...row,
              online: res.ok,
              remoteName: body?.name ?? null,
              remoteVersion: typeof body?.version === 'string' ? body.version : null,
              remoteSessions: body?.sessions ?? null,
              remoteFeatures: features,
              error: res.ok ? null : `HTTP ${res.status}`,
            })
          } catch (err) {
            out.push({ ...row, online: false, remoteName: null, remoteSessions: null, error: String(err?.message ?? err) })
          }
        }
        // 0.4.21/0.4.22：只重投探活成功的那些对端；离线的不加 attempts、不空转。
        const online = out.filter((r) => r.online).map((r) => r.name)
        if (online.length) void flushOutbox(online)
        return {
          self: { name: selfName, port, listening, host: hostShort, outbox: outbox.length },
          peers: out,
          discovered: [...discovered.values()],
        }
      },
    },
    {},
  )

  ctx.tools.register(
    {
      name: 'peer_discover',
      description:
        'Find dsh-whaleharmony instances on this network by UDP broadcast on port 45912, waiting briefly for replies. Pass host/port to probe one address directly instead of broadcasting (useful when the firewall blocks broadcast).',
      parameters: {
        type: 'object',
        properties: {
          host: { type: 'string', description: 'Unicast target host; omit to broadcast 255.255.255.255.' },
          port: { type: 'number', description: 'UDP port to probe, default 45912.' },
          waitMs: { type: 'number', description: 'How long to wait for replies, 200-5000 ms, default 1500.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
      },
      timeoutMs: 10000,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        const host = String(args.host || '').trim() || '255.255.255.255'
        const dport = Number(args.port) || DISCOVERY_PORT
        const found = await probeDiscovery(Number(args.waitMs) || 1500, host, dport)
        return {
          self: selfName,
          probe: { host, port: dport, udpReady: Boolean(udp) },
          found: found.map((x) => ({ name: x.name ?? null, host: x.host ?? null, port: x.port ?? null })),
        }
      },
    },
    {},
  )

  ctx.tools.register(
    {
      name: 'peer_inbox',
      description:
        'Read the most recent messages this side received from peers (newest last). Persisted to $DSH_HOME/storages/dsh-peer/inbox.jsonl, so they survive a restart; delivered messages already appeared in the chat.',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'How many recent messages, 1-100, default 10.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
      },
      timeoutMs: 10000,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        const limit = Math.max(1, Math.min(Number(args.limit) || 10, INBOX_MAX))
        // Latest delivery.jsonl record per message id (last line wins).
        const latest = new Map()
        try {
          const raw = fs.readFileSync(DELIVERY_FILE, 'utf8')
          for (const line of raw.split('\n')) {
            const s = line.trim()
            if (!s) continue
            try {
              const rec = JSON.parse(s)
              if (rec && typeof rec.id === 'string' && rec.id) latest.set(rec.id, rec)
            } catch {
              /* skip malformed rows */
            }
          }
        } catch {
          /* no delivery log yet */
        }
        const items = inbox.slice(-limit).map((item) => {
          const rec = latest.get(String(item.id))
          return {
            ...item,
            topicId: item.topicId ?? null,
            groupId: item.groupId ?? null,
            delivery: rec
              ? {
                  ok: rec.ok === true,
                  phase: rec.phase ?? null,
                  at: rec.at ?? null,
                  retained: rec.retained === true,
                }
              : null,
          }
        })
        return { self: selfName, items }
      },
    },
    {},
  )

  // ---------------------------------------------------------------- 面板 API
  // 设置页和「环境」栏都只跟同源的 /api/dsh-whaleharmony 说话（浏览器里 fetch，不跨源）。
  // 鉴权交给 DSH 的 WebServer（route 上写 auth: 'required'），handler 能进来说明
  // 是过了准入的页面。这里**只返回能见人的字段**：token、对端 token 一概不出现。

  function sendJson(res, code, body) {
    const text = JSON.stringify(body)
    res.statusCode = code
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store') // 状态接口别让浏览器缓存
    res.end(text)
  }

  /**
   * 一条对端：GET /hello，5 秒超时，顺手量 RTT。
   * 只返回面板要显示的字段，不把对端 token 带出去。
   */
  async function probeOne(p) {
    const url = peerUrl(p)
    const row = {
      name: String(p?.name ?? '(未命名)'),
      url: url || null,
      online: false,
      rttMs: null,
      remoteName: null,
      remoteVersion: null,
      remoteSessions: null,
      remotePort: null,
      remoteStarted: null,
      remotePinned: null,
      remoteHopLimit: null,
      remoteFeatures: null,
      error: null,
    }
    if (!url) {
      row.error = '未配置 url'
      return row
    }
    const started = Date.now()
    try {
      const res = await fetch(`${url}/hello`, {
        headers: { authorization: `Bearer ${p.token || token}` },
        signal: AbortSignal.timeout(5000),
      })
      row.rttMs = Date.now() - started
      const body = await res.json().catch(() => ({}))
      row.online = res.ok
      row.remoteName = body?.name ?? null
      // 0.2.0 的对端 version 是数字 1（协议号），当版本号显示会误导；只认字符串。
      row.remoteVersion = typeof body?.version === 'string' ? body.version : null
      row.remoteSessions = Number.isFinite(Number(body?.sessions)) ? Number(body.sessions) : null
      row.remotePort = Number.isFinite(Number(body?.port)) ? Number(body.port) : null
      row.remoteStarted = typeof body?.started === 'string' ? body.started : null
      row.remotePinned = typeof body?.pinned === 'string' && body.pinned ? body.pinned : null
      row.remoteHopLimit = Number.isFinite(Number(body?.hopLimit)) ? Number(body.hopLimit) : null
      row.remoteFeatures = body?.features && typeof body.features === 'object' ? { ...body.features } : null
      peerInfo.set(row.name, {
        name: row.remoteName || row.name,
        started: row.remoteStarted,
        pinned: row.remotePinned,
        features: row.remoteFeatures,
      })
      if (!res.ok) row.error = `HTTP ${res.status}`
    } catch (err) {
      row.error = String(err?.message ?? err)
    }
    return row
  }

  /** 并发探所有对端：串行的话 N 个超时会叠成 N × 5 秒。 */
  function probePeers() {
    return Promise.all(peers.map((p) => probeOne(p)))
  }

  /**
   * 某个会话的上下文压力：活的会话走 tokenMeter，冷的会话走投影缓存，
   * 都拿不到就 null（面板显示「—」）。只返回数字，不碰消息内容。
   */
  async function pressureOf(sessionId) {
    if (!sessionId) return null
    try {
      const live = ctx.get?.('agents')?.get?.(sessionId)
      const meter = ctx.get?.('tokenMeter')
      if (live?.session && meter && typeof meter.contextPressure === 'function') {
        const p = meter.contextPressure(live.session)
        if (p) return p
      }
      const persistence = ctx.get?.('sessionPersistence')
      const cache = ctx.get?.('sessionProjectionCache')
      if (persistence && cache && typeof persistence.list === 'function') {
        const list = (await persistence.list()) || []
        const snap = list.find((s) => s?.header?.id === sessionId)
        if (snap) {
          const block = cache.cachedSnapshot(snap.header, ['contextPressure'])
          const val = block && block.values ? block.values.contextPressure : null
          if (val) return val
        }
      }
    } catch (err) {
      warn(`[dsh-whaleharmony] 读会话压力失败：${err.message}`)
    }
    return null
  }

  /**
   * 压力百分比（一位小数）。分母见 denominatorOf：写过 contextBudget 就按它，
   * if contextBudget was never written, use the session window instead of a fixed
   * 500k denominator, so the percentage matches the window-based calculation.
   */
  function percentOf(p) {
    const tokens = Number(p?.pressureTokens)
    const { win } = denominatorOf(p)
    if (!Number.isFinite(tokens) || !Number.isFinite(win) || win <= 0) return null
    return Math.round((tokens / win) * 1000) / 10
  }

  /** 最近一次交接：handoffs.jsonl 的最后一行；没有就 null。 */
  function readLastHandoff() {
    try {
      const raw = fs.readFileSync(HANDOFFS_FILE, 'utf8')
      const lines = raw.split('\n').map((s) => s.trim()).filter(Boolean)
      if (!lines.length) return null
      return JSON.parse(lines[lines.length - 1])
    } catch {
      return null // 还没写过（或者文件坏了）：面板显示「无」
    }
  }

  /**
   * Agent 预设列表。id 是预设的 config.id（standard / dsh-maintain …），
   * 不是 Loader 的行 id（preset-dsh-maintain）——见参考文档 §4。
   */
  async function presetItems() {
    const svc = ctx.get?.('agentPresets')
    if (!svc || typeof svc.list !== 'function') return []
    const rows = (await svc.list()) || []
    return rows
      .filter((x) => x && typeof x.id === 'string' && x.id && !x.broken)
      .sort((a, b) => Number(a.order ?? 999) - Number(b.order ?? 999))
      .map((x) => ({ id: x.id, label: String(x.name || x.id) }))
  }

  /** 工作区列表：宿主工作区注册表（ctx.workspaceRegistry.list()），显示 title、值存 path。 */
  function workspaceItems() {
    const svc = workspaceRegistryNow()
    if (!svc || typeof svc.list !== 'function') return []
    const rows = workspaceRecords(svc)
    return rows
      .map((w) => ({ workspace: w, path: workspaceDirectory(svc, w) }))
      .filter((entry) => entry.workspace && typeof entry.path === 'string' && entry.path)
      .map(({ workspace: w, path: dir }) => ({ path: dir, title: String(w.title || dir) }))
  }

  /** /api/dsh-whaleharmony 的 prefix 路由：按 pathname 自己分发。 */
  async function panelHandler(req, res) {
    const method = String(req.method || 'GET').toUpperCase()
    let route = '/'
    try {
      route = new URL(String(req.url || '/'), 'http://127.0.0.1').pathname.replace(/\/+$/, '')
    } catch {
      route = '/'
    }

    try {
      if (
        method !== 'GET' &&
        (route === '/api/dsh-whaleharmony/chorus/activity' ||
          route === '/api/dsh-whaleharmony/chorus/stream' ||
          route === '/api/dsh-whaleharmony/chorus/transcript')
      ) {
        if (typeof res.setHeader === 'function') res.setHeader('allow', 'GET')
        return sendJson(res, 405, { ok: false, code: 'E_METHOD_NOT_ALLOWED', error: 'method not allowed' })
      }

      if (method === 'GET' && route === '/api/dsh-whaleharmony/state') {
        maybeReloadSettings('state')   // 0.8.0：面板/别的进程改过 settings，先跟盘再报数
        const pinnedId = settings.targetSessionId == null ? null : String(settings.targetSessionId)
        const [peerRows, pressure] = await Promise.all([probePeers(), pressureOf(pinnedId)])
        return sendJson(res, 200, {
          self: {
            name: selfName,
            port,
            version: PLUGIN_VERSION,
            started: STARTED_AT,
            host: hostShort,
            preset: String(settings.spawnPreset || ''),
            workspace: String(settings.defaultWorkspace || ''),
            pinnedSession: pinnedId,
            // 比约定形状多这一个：面板要显示「钉住会话 id 前 8 位 + 压力%」
            pinnedPressure: pressure ? { ...pressure, percent: percentOf(pressure) } : null,
            // 回跳上限：全局默认 + 这一格实际用的（会话级优先）。P2P-Net 页面按这两个画。
            maxHop,
            hopLimit: maxHopForSession(pinnedId),
            // 客户端多边形有几个顶点 = 这台机器上有几个会话
            sessions: ctx.sessions.list().length,
            handoff: peerHandoffMode(),
          },
          peers: peerRows,
          // 正在跑的会话（真状态，来自 agent/status）；拿不到就是空数组
          busySessions: [...agentStatus].filter(([, v]) => v === 'running').map(([id]) => id),
          // 最近投递：光点沿组线跑一遍用
          recentDeliveries: recentDeliveries.slice(-12),
          hopLimits: settings.hopLimits && typeof settings.hopLimits === 'object' ? { ...settings.hopLimits } : {},
          lastHandoff: readLastHandoff(),
          settings: { ...settings },
        })
      }

      // 1.1.0 Chorus 群与候选会话。
      if (method === 'GET' && route === '/api/dsh-whaleharmony/chorus') {
        maybeReloadSettings('chorus')
        let chorusQuery = null
        try {
          chorusQuery = new URL(String(req.url || '/'), 'http://127.0.0.1').searchParams
        } catch {
          chorusQuery = null
        }
        const peerRows = await probePeersCached(chorusQuery?.get('refresh') === '1')
        const peerOut = await Promise.all(
          peerRows.map(async (row) => {
            const chorus = row.online === true && row.remoteFeatures?.chorus === true
            let sessions = []
            let error = row.online ? null : row.error || 'offline'
            if (chorus) {
              try {
                const response = await peerCall(row.name, '/sessions', {
                  method: 'GET',
                  headers: { accept: 'application/json' },
                })
                if (response.ok && Array.isArray(response.body.sessions)) {
                  sessions = response.body.sessions
                    .filter((session) => session && typeof session.id === 'string')
                    .map((session) => ({
                      id: String(session.id),
                      short: String(session.short ?? ''),
                      title: String(session.title ?? ''),
                      preset: String(session.preset ?? ''),
                      busy: session.busy === true,
                    }))
                } else {
                  error = response.body?.error || `HTTP ${response.status}`
                }
              } catch (err) {
                error = String(err?.message ?? err)
              }
            } else if (row.online) {
              error = 'peer does not advertise chorus'
            }
            return {
              name: row.name,
              online: row.online === true,
              chorus,
              directed: row.remoteFeatures?.directed === true,
              sessions,
              ...(error ? { error } : {}),
            }
          }),
        )
        const local = localSessionRows().filter((session) => inspectChorusLocalMember(session.id).ok)
        return sendJson(res, 200, {
          ok: true,
          self: { name: selfName },
          groups: chorusGroups(),
          local,
          peers: peerOut,
        })
      }

      // 1.1.0 phase 2: dashboard activity snapshot (local + cached remote members).
      if (method === 'GET' && route === '/api/dsh-whaleharmony/chorus/activity') {
        let q = null
        try {
          q = new URL(String(req.url || '/'), 'http://127.0.0.1').searchParams
        } catch {
          q = null
        }
        const groupId = String(q?.get('groupId') || '').trim()
        if (!isValidGroupId(groupId)) {
          return sendJson(res, 400, { ok: false, code: CHORUS_WATCH_ERRORS.BAD_GROUP, error: 'groupId is invalid' })
        }
        const snap = await chorusActivitySnapshot(groupId)
        if (!snap) {
          return sendJson(res, 404, {
            ok: false,
            code: CHORUS_WATCH_ERRORS.GROUP_NOT_FOUND,
            error: 'no such Chorus group',
          })
        }
        return sendJson(res, 200, snap)
      }

      // 1.1.0 phase 2: dashboard SSE (same-origin cookie auth through webServer).
      if (method === 'GET' && route === '/api/dsh-whaleharmony/chorus/stream') {
        let q = null
        try {
          q = new URL(String(req.url || '/'), 'http://127.0.0.1').searchParams
        } catch {
          q = null
        }
        const groupId = String(q?.get('groupId') || '').trim()
        if (!isValidGroupId(groupId)) {
          return sendJson(res, 400, { ok: false, code: CHORUS_WATCH_ERRORS.BAD_GROUP, error: 'groupId is invalid' })
        }
        maybeReloadSettings('chorus-stream')
        if (!chorusGroups().some((g) => g.id === groupId)) {
          return sendJson(res, 404, {
            ok: false,
            code: CHORUS_WATCH_ERRORS.GROUP_NOT_FOUND,
            error: 'no such Chorus group',
          })
        }
        if (chorusDownstreamCount >= CHORUS_SSE_MAX_DOWNSTREAM) {
          return sendJson(res, 503, {
            ok: false,
            code: CHORUS_WATCH_ERRORS.BUSY,
            error: 'too many dashboard streams',
          })
        }
        chorusSseHeaders(res)
        res.write(sseRetry(CHORUS_SSE_RETRY_MS))
        chorusAddSubscriber(chorusPanelSubs, groupId, req, res, 'panel')
        void chorusPushGroup(groupId)
        chorusEnsureSupervisor(groupId)
        return
      }

      // 1.1.0 phase 2: group-scoped transcript (local read or authorized peer proxy).
      if (method === 'GET' && route === '/api/dsh-whaleharmony/chorus/transcript') {
        let q = null
        try {
          q = new URL(String(req.url || '/'), 'http://127.0.0.1').searchParams
        } catch {
          q = null
        }
        maybeReloadSettings('chorus-transcript')
        const groupId = String(q?.get('groupId') || '').trim()
        if (!isValidGroupId(groupId)) {
          return sendJson(res, 400, { ok: false, code: CHORUS_WATCH_ERRORS.BAD_GROUP, error: 'groupId is invalid' })
        }
        const group = chorusGroups().find((g) => g.id === groupId)
        if (!group) {
          return sendJson(res, 404, {
            ok: false,
            code: CHORUS_WATCH_ERRORS.GROUP_NOT_FOUND,
            error: 'no such Chorus group',
          })
        }
        const sessionId = String(q?.get('sessionId') || '').trim()
        const member = group.members.find((m) => String(m.sessionId) === sessionId)
        if (!sessionId || !member) {
          return sendJson(res, 404, {
            ok: false,
            code: CHORUS_WATCH_ERRORS.SESSION_NOT_FOUND,
            error: 'session is not a member of this group',
          })
        }
        const since = parseSeqParam(q?.get('sinceSeq'))
        if (!since.ok) return sendJson(res, since.status, { ok: false, code: since.code, error: since.message })
        const before = parseSeqParam(q?.get('beforeSeq'))
        if (!before.ok) return sendJson(res, before.status, { ok: false, code: before.code, error: before.message })
        if (since.value != null && before.value != null) {
          return sendJson(res, 400, {
            ok: false,
            code: CHORUS_WATCH_ERRORS.BAD_SEQ,
            error: 'use either sinceSeq or beforeSeq',
          })
        }
        if (member.kind === 'local') {
          let events = []
          try {
            events = await readSessionEvents(ctx.get?.('sessionPersistence'), sessionId, 600)
          } catch {
            return sendJson(res, 502, { ok: false, error: 'transcript unavailable' })
          }
          const result = buildTranscript(events, {
            sinceSeq: since.value,
            beforeSeq: before.value,
            limit: q?.get('limit'),
          })
          return sendJson(res, 200, { ok: true, groupId, sessionId, ...result })
        }
        const local = group.members.find((m) => m.kind === 'local')
        if (!local) {
          return sendJson(res, 403, {
            ok: false,
            code: CHORUS_WATCH_ERRORS.FORBIDDEN,
            error: 'no local member session to authorize the read',
          })
        }
        const target = new URLSearchParams({
          groupId,
          sessionId,
          from: selfName,
          fromSession: local.sessionId,
        })
        if (since.value != null) target.set('sinceSeq', String(since.value))
        if (before.value != null) target.set('beforeSeq', String(before.value))
        if (q?.get('limit')) target.set('limit', String(q.get('limit')))
        try {
          const r = await peerCall(member.peer, `/chorus/transcript?${target.toString()}`, {
            method: 'GET',
            headers: { accept: 'application/json' },
          })
          if (!r.ok) {
            const status = [400, 403, 404].includes(r.status) ? r.status : 502
            return sendJson(res, status, {
              ok: false,
              code: r.body?.code || null,
              error: r.body?.error || `peer HTTP ${r.status}`,
            })
          }
          const body = r.body || {}
          return sendJson(res, 200, {
            ok: true,
            groupId,
            sessionId,
            segments: Array.isArray(body.segments) ? body.segments : [],
            nextSeq: body.nextSeq ?? null,
            hasMore: Boolean(body.hasMore),
            truncated: Boolean(body.truncated),
          })
        } catch (err) {
          return sendJson(res, 502, { ok: false, error: String(err?.message ?? err) })
        }
      }

      if (method === 'POST' && route === '/api/dsh-whaleharmony/chorus/groups') {
        let body = {}
        try {
          body = await readJson(req)
        } catch (err) {
          return sendJson(res, 400, {
            ok: false,
            code: CHORUS_ERRORS.BAD_ARGS,
            error: String(err?.message ?? err),
          })
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { ok: false, code: CHORUS_ERRORS.BAD_ARGS, error: 'body must be a JSON object' })
        }
        const action = String(body.action || '')
        if (!['create', 'update', 'delete'].includes(action)) {
          return sendJson(res, 400, {
            ok: false,
            code: CHORUS_ERRORS.BAD_ARGS,
            error: 'action must be create, update, or delete',
          })
        }
        maybeReloadSettings('chorus-groups')
        const current = chorusGroups()
        const rawId = body.groupId
        let requestedId = ''
        if (action === 'create') {
          if (rawId !== undefined && rawId !== null) {
            if (typeof rawId !== 'string') {
              return sendJson(res, 400, {
                ok: false,
                code: CHORUS_ERRORS.BAD_GROUP,
                error: 'groupId must be a string when provided',
              })
            }
            requestedId = rawId.trim()
            if (!isValidGroupId(requestedId)) {
              return sendJson(res, 400, {
                ok: false,
                code: CHORUS_ERRORS.BAD_GROUP,
                error: 'groupId must be 1-128 letters, numbers, underscores, or hyphens',
              })
            }
          }
        } else {
          if (typeof rawId !== 'string') {
            return sendJson(res, 400, {
              ok: false,
              code: CHORUS_ERRORS.BAD_GROUP,
              error: 'groupId is required',
            })
          }
          requestedId = rawId.trim()
          if (!isValidGroupId(requestedId)) {
            return sendJson(res, 400, {
              ok: false,
              code: CHORUS_ERRORS.BAD_GROUP,
              error: 'groupId must be 1-128 letters, numbers, underscores, or hyphens',
            })
          }
        }

        if (action === 'delete') {
          if (!current.some((group) => group.id === requestedId)) {
            return sendJson(res, 404, {
              ok: false,
              code: CHORUS_ERRORS.GROUP_NOT_FOUND,
              error: 'Chorus group not found',
            })
          }
          let notFound = false
          const saved = await withSettings(async () =>
            saveSettings((disk) => {
              const groups = sanitizeChorusGroups(disk.chorusGroups, CHORUS_GROUP_MAX)
              if (!groups.some((group) => group.id === requestedId)) {
                notFound = true
                return { chorusGroups: groups }
              }
              return { chorusGroups: groups.filter((group) => group.id !== requestedId) }
            }),
          )
          if (notFound) {
            return sendJson(res, 404, {
              ok: false,
              code: CHORUS_ERRORS.GROUP_NOT_FOUND,
              error: 'Chorus group not found',
            })
          }
          const savedGroups = sanitizeChorusGroups(saved.chorusGroups, CHORUS_GROUP_MAX)
          if (savedGroups.some((group) => group.id === requestedId)) {
            return sendJson(res, 503, {
              ok: false,
              code: 'E_CHORUS_SAVE_FAILED',
              error: 'Could not save Chorus group changes',
            })
          }
          return sendJson(res, 200, { ok: true, groups: savedGroups })
        }

        const name = cleanGroupName(body.name)
        if (!name || name.length > 64) {
          return sendJson(res, 400, {
            ok: false,
            code: CHORUS_ERRORS.BAD_GROUP,
            error: 'Group name must contain 1 to 64 characters after removing control characters',
          })
        }
        const existing = action === 'update' ? current.find((group) => group.id === requestedId) : null
        if (action === 'update' && !existing) {
          return sendJson(res, 404, {
            ok: false,
            code: CHORUS_ERRORS.GROUP_NOT_FOUND,
            error: 'Chorus group not found',
          })
        }
        if (current.some((group) => group.id !== existing?.id && group.name.toLowerCase() === name.toLowerCase())) {
          return sendJson(res, 409, {
            ok: false,
            code: CHORUS_ERRORS.CONFLICT,
            error: 'A Chorus group with that name already exists',
          })
        }
        if (action === 'create' && requestedId && current.some((group) => group.id === requestedId)) {
          return sendJson(res, 409, {
            ok: false,
            code: CHORUS_ERRORS.CONFLICT,
            error: 'A Chorus group with that ID already exists',
          })
        }
        if (action === 'create' && current.length >= CHORUS_GROUP_MAX) {
          return sendJson(res, 400, {
            ok: false,
            code: CHORUS_ERRORS.LIMIT,
            error: `At most ${CHORUS_GROUP_MAX} Chorus groups are supported`,
          })
        }

        const checked = await validateChorusMembers(body.members, existing)
        if (!checked.ok) {
          return sendJson(res, checked.status || 400, {
            ok: false,
            code: checked.code,
            error: checked.message,
          })
        }
        const at = new Date().toISOString()
        const group = {
          id: existing?.id || requestedId || crypto.randomUUID(),
          name,
          createdAt: existing?.createdAt || at,
          updatedAt: at,
          members: checked.members,
        }
        let conflict = ''
        let notFound = false
        let changed = false
        const saved = await withSettings(async () =>
          saveSettings((disk) => {
            const groups = sanitizeChorusGroups(disk.chorusGroups, CHORUS_GROUP_MAX)
            if (action === 'create') {
              if (groups.length >= CHORUS_GROUP_MAX) {
                conflict = 'limit'
                return { chorusGroups: groups }
              }
              if (groups.some((item) => item.id === group.id)) {
                conflict = 'id'
                return { chorusGroups: groups }
              }
              if (groups.some((item) => item.name.toLowerCase() === group.name.toLowerCase())) {
                conflict = 'name'
                return { chorusGroups: groups }
              }
              return { chorusGroups: [...groups, group] }
            }
            const index = groups.findIndex((item) => item.id === group.id)
            if (index < 0) {
              notFound = true
              return { chorusGroups: groups }
            }
            if (existing && groups[index].updatedAt !== existing.updatedAt) {
              changed = true
              return { chorusGroups: groups }
            }
            if (groups.some((item) => item.id !== group.id && item.name.toLowerCase() === group.name.toLowerCase())) {
              conflict = 'name'
              return { chorusGroups: groups }
            }
            const next = groups.slice()
            next[index] = group
            return { chorusGroups: next }
          }),
        )
        if (notFound) {
          return sendJson(res, 404, {
            ok: false,
            code: CHORUS_ERRORS.GROUP_NOT_FOUND,
            error: 'Chorus group not found',
          })
        }
        if (changed) {
          return sendJson(res, 409, {
            ok: false,
            code: CHORUS_ERRORS.CONFLICT,
            error: 'Chorus group changed concurrently; reload and retry',
          })
        }
        if (conflict) {
          return sendJson(res, conflict === 'limit' ? 400 : 409, {
            ok: false,
            code: conflict === 'limit' ? CHORUS_ERRORS.LIMIT : CHORUS_ERRORS.CONFLICT,
            error:
              conflict === 'limit'
                ? `At most ${CHORUS_GROUP_MAX} Chorus groups are supported`
                : conflict === 'id'
                  ? 'A Chorus group with that ID already exists'
                  : 'A Chorus group with that name already exists',
          })
        }
        const savedGroups = sanitizeChorusGroups(saved.chorusGroups, CHORUS_GROUP_MAX)
        const savedGroup = savedGroups.find((item) => item.id === group.id)
        if (!savedGroup || savedGroup.updatedAt !== group.updatedAt) {
          return sendJson(res, 503, {
            ok: false,
            code: 'E_CHORUS_SAVE_FAILED',
            error: 'Could not save Chorus group changes',
          })
        }
        return sendJson(res, 200, { ok: true, group: savedGroup, groups: savedGroups })
      }

      // 0.6.0「链接」页：一次把三块取齐（本端会话 / 对端会话 / 现有链接）。
      if (method === 'GET' && route === '/api/dsh-whaleharmony/link-page') {
        let q = null
        try {
          q = new URL(String(req.url || '/'), 'http://127.0.0.1').searchParams
        } catch {
          q = null
        }
        const wantPeer = String(q?.get('peer') || '').trim()
        const peerRows = await probePeers()
        const activeRow =
          (wantPeer && peerRows.find((r) => r.name === wantPeer)) ||
          peerRows.find((r) => r.online) ||
          peerRows[0] ||
          null
        const activeName = activeRow ? activeRow.name : ''
        let remote = { ok: false, sessions: [], error: activeName ? '还没探到对端' : '没有配置对端' }
        if (activeRow && activeRow.online && activeRow.url) {
          const cap = !!(activeRow.remoteFeatures && activeRow.remoteFeatures.linkCreate)
          if (!cap) {
            remote = {
              ok: false,
              sessions: [],
              error: `对端 v${activeRow.remoteVersion || '?'} 不支持接链（要 0.6.0 以上；先在那边装同一版）`,
            }
          } else {
            try {
              const r = await peerCall(activeName, '/sessions', {
                method: 'GET',
                headers: { accept: 'application/json' },
              })
              remote = r.ok
                ? { ok: true, sessions: Array.isArray(r.body.sessions) ? r.body.sessions : [] }
                : { ok: false, sessions: [], error: r.body?.error || `HTTP ${r.status}` }
            } catch (err) {
              remote = { ok: false, sessions: [], error: String(err?.message ?? err) }
            }
          }
        }
        return sendJson(res, 200, {
          ok: true,
          self: {
            name: selfName,
            version: PLUGIN_VERSION,
            host: hostShort,
            // 旧钉住语义：消息在没有链接时落它。「链接页」要把这一格也画出来，否则页面上写着
            // ...while a default inbox target is actually active.
            pinned: settings.targetSessionId == null ? null : String(settings.targetSessionId),
          },
          peers: peerRows.map((r) => ({
            name: r.name,
            online: r.online,
            remoteName: r.remoteName,
            remoteVersion: r.remoteVersion,
            remotePinned: r.remotePinned,
            linkCreate: !!(r.remoteFeatures && r.remoteFeatures.linkCreate),
            error: r.error,
          })),
          active: activeName,
          sessions: localSessionRows(),
          remote,
          links: listLinks().map((l) => ({
            ...l,
            localShort: shortOf(l.local),
            localTitle: l.local ? sessionTitleOf(l.local) : '',
            localLive: !!resolveLocalSession(l.local),
          })),
          target: {
            workspace: String(settings.defaultWorkspace || ''),
            preset: String(settings.spawnPreset || ''),
          },
        })
      }

      // 建一条链接：本端会话 ⇄ 对端会话（remote='new' = 让对端现建一个）。
      if (method === 'POST' && route === '/api/dsh-whaleharmony/link-create') {
        let body = {}
        try {
          body = await readJson(req)
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) })
        }
        const peerName = String(body.peer ?? '').trim()
        const localWant = String(body.local ?? '').trim()
        const remote = String(body.remote ?? 'new').trim()
        if (!peerName) return sendJson(res, 400, { ok: false, error: 'peer 不能为空' })
        const localId = resolveLocalSession(localWant)
        if (!localId) return sendJson(res, 400, { ok: false, error: `本端没有这个活会话：${localWant}` })
        const action = !remote || remote === 'new' ? 'new' : 'bind'
        let r = null
        try {
          r = await peerCall(peerName, '/link', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              from: selfName,
              fromSession: localId,
              action,
              ...(action === 'bind' ? { session: remote } : {}),
              title: sessionTitleOf(localId),
            }),
          })
        } catch (err) {
          return sendJson(res, 502, { ok: false, error: String(err?.message ?? err) })
        }
        if (!r.ok) {
          return sendJson(res, 502, {
            ok: false,
            error: r.body?.error || `对端拒绝：HTTP ${r.status}`,
            code: r.body?.code || null,
          })
        }
        const got = r.body || {}
        const row = addLinkRow({
          id: `l-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`,
          peer: peerName,
          local: localId,
          remoteHint: (got.session && got.session.short) || (action === 'bind' ? shortOf(remote) : ''),
          remoteLabel: (got.session && got.session.title) || null,
          ownerHost: hostId,
          createdAt: iso(),
        })
        log(`[dsh-whaleharmony] 建立链接：${shortOf(localId)} ⇄ ${peerName}/${row.remoteHint || '?'}`)
        return sendJson(res, 200, {
          ok: true,
          link: { ...row, localTitle: sessionTitleOf(localId) },
          remoteSession: got.session || null,
        })
      }

      // 删链接：只删本端这一半（对端那半得它在自己那页删，或者以后做双向撤销）。
      if (method === 'POST' && route === '/api/dsh-whaleharmony/link-remove') {
        let body = {}
        try {
          body = await readJson(req)
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) })
        }
        const removed = removeLinkRow(body.id)
        if (!removed) return sendJson(res, 404, { ok: false, error: '没有这条链接' })
        return sendJson(res, 200, { ok: true, removed })
      }

      if (method === 'GET' && route === '/api/dsh-whaleharmony/presets') {
        return sendJson(res, 200, { items: await presetItems() })
      }

      if (method === 'GET' && route === '/api/dsh-whaleharmony/workspaces') {
        return sendJson(res, 200, { items: workspaceItems() })
      }

      // P2P-Net 中间栏：这一格会话最近的「你和我」。只读，不写会话日志。
      if (method === 'GET' && route === '/api/dsh-whaleharmony/transcript') {
        let q = null
        try {
          q = new URL(String(req.url || '/'), 'http://127.0.0.1').searchParams
        } catch {
          q = null
        }
        const sid = String(q?.get('sessionId') || activeSessionId() || '')
        if (!sid) return sendJson(res, 200, { ok: true, sessionId: null, items: [] })
        const items = await readTranscript(sid, q?.get('limit'))
        return sendJson(res, 200, { ok: true, sessionId: sid, items })
      }

      if (method === 'POST' && route === '/api/dsh-whaleharmony/settings') {
        let body = {}
        try {
          body = await readJson(req)
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) })
        }
        const patch = {}
        if (typeof body.spawnPreset === 'string') patch.spawnPreset = body.spawnPreset.trim()
        if (typeof body.spawnReadBoot === 'boolean') patch.spawnReadBoot = body.spawnReadBoot
        if (typeof body.defaultWorkspace === 'string') {
          const p = body.defaultWorkspace.trim()
          if (p) {
            // 必须是个真存在的目录：写错了它要等到下一次拉起才炸，不如现在拦成 400。
            let stat = null
            try {
              stat = fs.statSync(p)
            } catch {
              stat = null
            }
            if (!stat || !stat.isDirectory()) {
              return sendJson(res, 400, { ok: false, error: `工作区不存在或不是目录：${p}` })
            }
          }
          patch.defaultWorkspace = p
        }
        if (!Object.keys(patch).length) {
          return sendJson(res, 400, {
            ok: false,
            error: '没有可写的字段（spawnPreset / spawnReadBoot / defaultWorkspace）',
          })
        }
        // 和 peer_set_defaults 走同一个 saveSettings：面板和工具改的是同一份文件。
        // withSettings 排队，免得和工具并发时互相覆盖。
        return await withSettings(async () => {
          const next = saveSettings(patch)
          sendJson(res, 200, { ok: true, settings: next, file: SETTINGS_FILE })
        })
      }

      // 会话级回跳上限（0.4.11）：P2P-Net 页面里改，也是 peer 收消息时算上限的唯一入口。
      // 只改这一个会话，不碰全局 maxHop；传 null / 0 = 清掉，回落到全局。
      if (method === 'POST' && route === '/api/dsh-whaleharmony/hop-limit') {
        let body = {}
        try {
          body = await readJson(req)
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) })
        }
        const sessionId = String(body.sessionId ?? '').trim()
        if (!sessionId) return sendJson(res, 400, { ok: false, error: 'sessionId 不能为空' })
        const raw = body.maxHop
        const clear = raw === null || raw === undefined || raw === '' || Number(raw) === 0
        let value = null
        if (!clear) {
          const n = Number(raw)
          if (!Number.isFinite(n) || Math.floor(n) !== n || n < 1 || n > 20) {
            return sendJson(res, 400, { ok: false, error: 'maxHop 只能是 1–20 的整数（传 null/0 表示清掉）' })
          }
          value = n
        }
        return await withSettings(async () => {
          // 0.4.22：嵌套字段用「锁内重读磁盘」的形式改，另一个宿主加的别的会话上限不会被盖掉。
          const next = saveSettings((disk) => {
            const map = { ...(disk.hopLimits && typeof disk.hopLimits === 'object' ? disk.hopLimits : {}) }
            if (value == null) delete map[sessionId]
            else map[sessionId] = value
            return { hopLimits: map }
          })
          sendJson(res, 200, {
            ok: true,
            sessionId,
            hopLimit: value,
            effective: maxHopForSession(sessionId),
            defaultMaxHop: maxHop,
            hopLimits: next.hopLimits,
            file: SETTINGS_FILE,
          })
        })
      }

      // 别把请求体晾着，否则连接可能挂着不收尾
      if (method === 'POST') {
        try {
          await readJson(req)
        } catch {
          /* ignore */
        }
      }
      return sendJson(res, 404, { ok: false, error: 'no such route' })
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: String(err?.message ?? err) })
    }
  }

  // 注册（返回的 disposer 必须交给 ctx.effect，否则插件卸载后路由还挂着）
  let webServer = null
  try {
    webServer = (typeof ctx.get === 'function' ? ctx.get('webServer') : null) ?? ctx.webServer ?? null
  } catch {
    webServer = null
  }
  if (webServer && typeof webServer.register === 'function') {
    ctx.effect(
      () =>
        webServer.register({
          kind: 'prefix', // 'exact' 只匹配一个路径；'prefix' 同时匹配 p 和 p/...
          path: '/api/dsh-whaleharmony',
          auth: 'required', // 由 WebServer 走同一套准入，浏览器同源 fetch 才过得去
          handler: panelHandler,
        }),
      'dsh-whaleharmony: /api/dsh-whaleharmony panel routes',
    )
  } else {
    warn('[dsh-whaleharmony] 没有 webServer 服务：面板接口 /api/dsh-whaleharmony 不注册（设置页只会显示「—」）')
  }

  // ---------------------------------------------------------------- 生命周期
  let listening = false
  // 同一台机器上可能有两个 DSH 宿主（桌面版 + `dsh web`）共用一份 profile：
  // 只有一个能抢到端口，另一个要是也去改 schedule、去投递，就会互相把任务删来删去
  // —— 2026-11-29 投递「成功但没到」的根因之一。
  let passive = false
  const PLACEHOLDER_TOKENS = new Set(['replace-with-a-shared-token', 'changeme', 'change-me', 'token'])
  if (!token) {
    warn('[dsh-whaleharmony] 未配置 token：HTTP 服务不启动，peer_send 也会被对端拒绝。请在两端的 config 里填同一个 token。')
  } else if (PLACEHOLDER_TOKENS.has(token) || token.length < 12) {
    // 2026-12-07 审计：bundle 模板里带的是公开占位符，照装就会用一个人人知道的令牌
    // 监听 0.0.0.0；令牌等于「对端能指挥本机 agent」，必须 fail closed。
    warn('[dsh-whaleharmony] token 是占位符或短于 12 字符：拒绝启动 HTTP 服务。请换成两端共享的随机令牌。')
  } else {
    server.listen(port, host, () => {
      listening = true
      log(`[dsh-whaleharmony] 监听 http://${host}:${port}（名字 ${selfName}）`)
    })
    server.on('error', (err) => {
      if (err && (err.code === 'EADDRINUSE' || /EADDRINUSE/.test(String(err.message)))) {
        passive = true
        warn('[dsh-whaleharmony] 端口已被另一个 DSH 宿主占着：本进程只看不投，别再让它改 schedule')
        return
      }
      warn(`[dsh-whaleharmony] 监听失败：${err.message}`)
    })
  }
  startDiscovery()

  // "Thinking" state comes from the host's own agent/status events (running / idle).
  // 拿不到事件的环境（headless / 老宿主）就不闪，别造假。
  if (typeof ctx.on === 'function') {
    ctx.on('agent/status', (payload) => {
      const id = String(payload?.agent?.id || payload?.sessionId || '')
      const status = String(payload?.status || '')
      if (!id || !status) return
      agentStatus.set(id, status)
      chorusState.recordAgentStatus(payload)
      onChorusLocalChange(id)
    })
    try {
      ctx.on('agent/paused', (payload) => {
        const id = String(payload?.agent?.id || '')
        if (!id) return
        chorusState.recordAgentPaused(payload)
        onChorusLocalChange(id)
      })
      ctx.on('agent/resumed', (payload) => {
        const id = String(payload?.agent?.id || '')
        if (!id) return
        chorusState.recordAgentResumed(payload)
        onChorusLocalChange(id)
      })
      ctx.on('agent/assistant-stream', (payload) => {
        const id = String(payload?.agent?.id || '')
        if (!id) return
        chorusState.recordAssistantStream(payload)
        onChorusLocalChange(id)
      })
      ctx.on('session/event', (session, event) => {
        const id = String(session?.id || '')
        if (!id) return
        chorusState.recordSessionEvent(session, event)
        onChorusLocalChange(id)
      })
    } catch {
      /* older hosts: activity stays unknown */
    }
    try {
      // Observe the two wait-producing waterfalls without claiming them: always pass next().
      ctx.on('approval/request', (req, next) => {
        const id = String(req?.agent?.id || '')
        if (id) chorusState.markRequest(id, 'approval', 1)
        let released = false
        const done = () => {
          if (released || !id) return
          released = true
          chorusState.markRequest(id, 'approval', -1)
        }
        let out
        try {
          out = next()
        } catch (err) {
          done()
          throw err
        }
        if (out && typeof out.then === 'function') return out.finally(done)
        done()
        return out
      })
      ctx.on('user-questions/request', (request, next) => {
        const id = String(request?.agent?.id || '')
        if (id) chorusState.markRequest(id, 'question', 1)
        let released = false
        const done = () => {
          if (released || !id) return
          released = true
          chorusState.markRequest(id, 'question', -1)
        }
        let out
        try {
          out = next()
        } catch (err) {
          done()
          throw err
        }
        if (out && typeof out.then === 'function') return out.finally(done)
        done()
        return out
      })
    } catch {
      /* approval/question events unavailable: waitKind stays null */
    }
  }

  // Initial snapshot from the live agent registry; missing status stays unknown, never idle.
  try {
    const liveAgents = ctx.get?.('agents')?.list?.() || []
    for (const a of liveAgents) {
      const id = String(a?.id || a?.session?.id || '')
      if (!id) continue
      const status = a?.status === 'running' || a?.status === 'idle' ? a.status : null
      chorusState.setInitial(id, status)
    }
  } catch {
    /* no agent registry: unknown */
  }

  // 2026-12-07：上次进程没投完的消息，启动后接着投（回过的 200 不能吞）。
  loadQueue()
  if (queue.length) void pump()

  // 0.4.21：发件箱接上重投；定时器兜底（peer_list 探活成功时也会顺手 flush）。
  loadOutbox()
  const outboxTimer = setInterval(() => void flushOutbox(), outboxRetryMs())
  outboxTimer.unref?.()
  if (outbox.length) {
    const bootFlush = setTimeout(() => void flushOutbox(), 1500)
    bootFlush.unref?.()
  }

  ctx.effect(() => () => {
    listening = false
    clearInterval(outboxTimer)
    try {
      for (const groupId of [...chorusSupervisors.keys()]) chorusStopGroup(groupId)
      for (const timer of chorusPushTimers.values()) clearTimeout(timer)
      chorusPushTimers.clear()
      for (const subs of [...chorusPanelSubs.values(), ...chorusPeerSubs.values()]) {
        for (const sub of [...subs]) sub.cleanup?.()
      }
      chorusState.clear()
    } catch {
      /* ignore */
    }
    try {
      server.close()
    } catch {
      /* ignore */
    }
    try {
      udp?.close()
    } catch {
      /* ignore */
    }
  })
}
