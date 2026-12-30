// Offline tests for the dsh-whaleharmony panel API: fake ctx, real route handler, real disk writes.
//
// Run from the repository root:
//   node tests/api.mjs
//
// 只用 Node 内置模块；不起真 DSH、不碰真实 storages（DSH_HOME 指到临时目录），
// 也不监听固定端口（端口现找）。覆盖：
//   GET  /api/dsh-whaleharmony/state      形状 / 对端并发探活 / RTT / 对方版本 / 死端口
//   GET  /api/dsh-whaleharmony/presets    config.id 作 id、坏预设被剔除、按 order 排
//   GET  /api/dsh-whaleharmony/workspaces title + path
//   POST /api/dsh-whaleharmony/settings   正常写盘 / 非法工作区 400 / 空 body 400
//   GET  /hello                   多出来的 version（插件版本）+ protocol，未授权 401
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'whaleharmony-api-'))
process.env.DSH_HOME = TMP // 必须在 import index.js 之前设：它在模块顶层读 DSH_HOME
const SETTINGS_FILE = path.join(TMP, 'storages', 'dsh-peer', 'settings.json')
const WORKSPACE = path.join(TMP, 'host-a')
fs.mkdirSync(WORKSPACE, { recursive: true })
// 0.4.21：预置一条「上一个进程见过」的 id，验证跨重启去重（loadSeen 从盘上接上）。
fs.mkdirSync(path.join(TMP, 'storages', 'dsh-peer'), { recursive: true })
fs.writeFileSync(
  path.join(TMP, 'storages', 'dsh-peer', 'seen.json'),
  JSON.stringify({ ids: ['seen-at-boot'], origins: [] }) + '\n',
  'utf8',
)

const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8'))

let passed = 0
function ok(label, extra) {
  passed += 1
  console.log('PASS ' + label + (extra ? '  :: ' + extra : ''))
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

async function freePort() {
  return await new Promise((resolve, reject) => {
    const s = http.createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
  })
}

/** 假对端：GET /hello 延迟 delayMs 才回，用来量 RTT 和验证「并发探」 */
async function startFakePeer({ name, version, sessions, delayMs, features = null, remoteSessions = [] }) {
  const received = []
  const server = http.createServer((req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.url === '/hello') {
      setTimeout(() => send(200, { ok: true, name, version, sessions, ...(features ? { features } : {}) }), delayMs)
      return
    }
    if (req.url === '/sessions' && features?.linkCreate === true) {
      send(200, { ok: true, name, sessions: remoteSessions })
      return
    }
    if (req.url === '/message' && req.method === 'POST') {
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => {
        const body = JSON.parse(raw)
        received.push(body)
        send(200, { ok: true, id: body.id, name })
      })
      return
    }
    send(404, { ok: false })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, port: server.address().port, received }
}

/** 假对端（能收 /message）：发件箱重投测试用，收到的 body 按顺序存进 received。
 *  rich: true 时再装 /sessions 与 /link（0.6.0 接链用），并把 features.linkCreate 报成 true。 */
async function startFakeMessagePeer({ port, name, rich = false }) {
  const received = []
  const links = []
  const sessions = [
    { id: 'session-r0000001-0000-0000-0000-000000000001', short: 'r0000001', title: 'peer-b', preset: 'code', busy: false, links: [] },
    { id: 'session-r0000002-0000-0000-0000-000000000002', short: 'r0000002', title: 'peer-notes', preset: 'standard', busy: true, links: [] },
  ]
  const send = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const server = http.createServer((req, res) => {
    if (req.url === '/hello') {
      send(res, 200, {
        ok: true,
        name,
        version: rich ? '0.6.0' : '0.4.21',
        sessions: sessions.length,
        ...(rich ? { features: { directed: true, links: true, linkCreate: true }, pinned: sessions[0].id } : {}),
      })
      return
    }
    if (rich && req.url === '/sessions' && req.method === 'GET') {
      send(res, 200, { ok: true, name, sessions })
      return
    }
    if (rich && req.url === '/link' && req.method === 'POST') {
      let raw = ''
      req.on('data', (c) => {
        raw += c
      })
      req.on('end', () => {
        let body = {}
        try {
          body = JSON.parse(raw)
        } catch {
          /* ignore */
        }
        links.push(body)
        const picked =
          body.action === 'bind' ? sessions.find((s) => s.short === body.session) || null : { id: 'session-new-0001', short: 'new00001', title: '与host-a对接' }
        if (!picked) {
          send(res, 404, { ok: false, code: 'E_SESSION_NOT_FOUND', error: '没有这个会话' })
          return
        }
        send(res, 200, { ok: true, session: picked, link: { id: 'l-fake', local: picked.id, remoteHint: body.fromSession } })
      })
      return
    }
    if (req.url === '/message' && req.method === 'POST') {
      let raw = ''
      req.on('data', (c) => {
        raw += c
      })
      req.on('end', () => {
        let body = {}
        try {
          body = JSON.parse(raw)
        } catch {
          /* ignore */
        }
        received.push(body)
        send(res, 200, { ok: true, id: body.id, chain: body.chain, hop: body.hop, name })
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((r) => server.listen(port, '127.0.0.1', r))
  return { server, received, links }
}

// ------------------------------------------------------------------ 假 ctx
const routes = []
const disposers = []
const toolDefs = new Map()
const services = new Map()
const eventHandlers = new Map()
let handoffToolPresent = false // 模拟「本机装了 dsh-handoff」

services.set('agentPresets', {
  list: async () => [
    { id: 'dsh-maintain', name: 'DSH 维护', order: 2 },
    { id: 'standard', name: '标准', order: 0 },
    { id: 'broken-one', name: '坏的', order: 1, broken: '缺少依赖' },
  ],
})
services.set('workspaceRegistry', {
  list: () => [
    { id: 'w1', path: WORKSPACE, title: 'host-a' },
    { id: 'w2', path: 'C:\\elsewhere', title: 'elsewhere' },
    { id: 'w3', path: '', title: '坏记录（path 为空，应被剔除）' },
  ],
})
// agents / tokenMeter / sessionPersistence / sessionProjectionCache：
// 默认按「没有钉住会话」的路径跑（pinnedPressure 必须是 null，而不是抛错）；
// 到 B 块那一段再把压力来源接上。
let pressureTokens = 100_000
const liveSessions = [{ id: 'session-old' }]
const sched = { creates: [], edits: [], runs: [], n: 0, onRun: null, failCreate: null, failEdit: null, result: null }
const taskTargets = new Map() // 任务 id → 建任务时的 target（清空 creates 后仍能按目标回包）

services.set('agents', { get: () => ({ session: { fake: true } }) })
// 假会话日志：/transcript 要能从里面挑出「你和我」的话
services.set('sessionPersistence', {
  stat: async () => ({ eventCount: 5 }),
  open: async () => ({
    read: async () => ({
      events: [
        { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 1, time: 1000, data: { message: { role: 'user', content: [{ type: 'text', text: '你在吗' }] } } },
        {
          type: 'assistant/message',
          seq: 2,
          time: 2000,
          data: {
            message: {
              role: 'assistant',
              content: [
                { type: 'reasoning', text: '先确认他还在不在。' },
                { type: 'text', text: '在。' },
                { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"STATE.md"}' },
              ],
            },
          },
        },
        { type: 'tool/call', seq: 3, time: 2500, data: { name: 'read' } },
        { type: 'tool/result', seq: 4, time: 2600, data: {} },
      ],
    }),
    close: async () => {},
  }),
})
services.set('tokenMeter', {
  contextPressure: () => ({ pressureTokens, contextWindow: 1_048_576 }),
})

const ctx = {
  logger: { info: () => {}, warn: (m) => console.log('WARN', m) },
  // 宿主事件：agent/status 用来喂「正在思考」，测试里手动触发
  on: (event, fn) => {
    eventHandlers.set(event, fn)
  },
  tools: {
    // handoff_status 是 dsh-handoff 的探针：它在不在，决定本端要不要自己接力。
    get: (name) => (name === 'handoff_status' ? (handoffToolPresent ? { name } : undefined) : undefined),
    register: (def) => {
      toolDefs.set(def.name, def)
      return () => {}
    },
  },
  sessions: {
    list: () => liveSessions.slice(),
    get: (id) => liveSessions.find((s) => s.id === id),
  },
  schedule: {
    create: async (req) => {
      if (sched.failCreate) {
        const err = new Error(sched.failCreate)
        err.code = 'invalid_rule'
        throw err
      }
      const id = 'task-' + (sched.n += 1)
      sched.creates.push({ id, req })
      taskTargets.set(id, req.target)
      return { id }
    },
    edit: async (req) => {
      if (sched.failEdit) {
        const err = new Error(sched.failEdit)
        err.code = 'invalid_rule'
        throw err
      }
      sched.edits.push(req)
      return { ok: true }
    },
    run: async (req) => {
      sched.runs.push(req)
      if (sched.onRun) await sched.onRun(req)
      if (sched.pending) return { code: 'schedule_execution_pending' }
      if (sched.result) return sched.result
      return { code: 'ok' }
    },
  },
  effect: (fn) => {
    const d = fn()
    if (typeof d === 'function') disposers.push(d)
    return () => {}
  },
  get: (name) => services.get(name),
  webServer: {
    register: (route) => {
      routes.push(route)
      return () => {
        const i = routes.indexOf(route)
        if (i >= 0) routes.splice(i, 1)
      }
    },
  },
}

// ------------------------------------------------------------------ 真 HTTP + fetch
// 插件把 handler 注册给 DSH 的 webServer（这里是假的）；测试再起一个本机小服务，
// 把请求原样交给那个 handler，然后用 fetch 打过去 —— 走的是和浏览器一样的
// 真 node:http 请求（真 headers、真 body 流），只是不经过 DSH 自己的鉴权。
let proxy = null
let proxyPort = 0

function startProxy() {
  proxy = http.createServer((req, res) => {
    const route = routes[0]
    if (!route) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'no route' }))
      return
    }
    Promise.resolve(route.handler(req, res)).catch((err) => {
      try {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: String(err?.message ?? err) }))
      } catch {
        /* 头已经发出去了就只能算了 */
      }
    })
  })
  return new Promise((r) => proxy.listen(0, '127.0.0.1', r)).then(() => {
    proxyPort = proxy.address().port
  })
}

async function call(method, url, body) {
  assert.equal(routes.length, 1, '应该正好注册了 1 条 /api/dsh-whaleharmony 路由')
  const res = await fetch(`http://127.0.0.1:${proxyPort}${url}`, {
    method,
    headers:
      body === undefined
        ? { accept: 'application/json' }
        : { accept: 'application/json', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const raw = await res.text()
  let json = null
  try {
    json = JSON.parse(raw)
  } catch {
    json = null
  }
  return {
    status: res.status,
    headers: { 'cache-control': res.headers.get('cache-control') },
    json,
    raw,
  }
}

// ------------------------------------------------------------------ 开跑
const mod = await import(pathToFileURL(path.join(PLUGIN_DIR, 'index.js')).href)
const apiPort = await freePort()
const deadPort = await freePort() // 拿完就关着：连它会立刻 ECONNREFUSED
const a = await startFakePeer({ name: 'peer-b', version: '0.3.0', sessions: 3, delayMs: 400 })
const b = await startFakePeer({
  name: 'peer-c',
  version: '0.6.0',
  sessions: 1,
  delayMs: 400,
  features: { directed: true, links: true, linkCreate: true },
  remoteSessions: [{ id: 'session-spare0001', short: 'spare0001', title: 'Remote review', preset: 'standard', busy: true, links: [] }],
})
let revived = null

try {
  mod.apply(ctx, {
    name: 'host-a',
    port: apiPort,
    host: '127.0.0.1',
    token: 'test-token-123456', minRunIntervalMs: 50, maxPerHour: 100, outboxRetryMs: 1000,
    discovery: false,
    peers: [
      { name: 'peer-b', url: `http://127.0.0.1:${a.port}` },
      { name: 'spare', url: `http://127.0.0.1:${b.port}` },
      { name: 'dead', url: `http://127.0.0.1:${deadPort}` },
    ],
    target: { kind: 'new_once' },
  })
  await wait(250)
  await startProxy()

  // 0) 路由形状
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/api/dsh-whaleharmony')
  assert.equal(routes[0].auth, 'required')
  ok('路由已注册', 'prefix /api/dsh-whaleharmony（auth: required）')

  // 1) GET /state
  const t0 = Date.now()
  const st = await call('GET', '/api/dsh-whaleharmony/state')
  const elapsed = Date.now() - t0
  assert.equal(st.status, 200)
  assert.equal(st.headers['cache-control'], 'no-store')
  const d = st.json

  assert.equal(d.self.name, 'host-a')
  assert.equal(d.self.port, apiPort)
  assert.equal(d.self.version, pkg.version, 'self.version 应读 package.json')
  assert.equal(d.self.preset, '')
  assert.equal(d.self.workspace, '')
  assert.equal(d.self.pinnedSession, null)
  assert.equal(d.self.pinnedPressure, null)
  assert.deepEqual(d.settings, {
    spawnPreset: '',
    spawnReadBoot: true,
    defaultWorkspace: '',
    targetSessionId: null,
    contextBudget: 500_000,
    handoffWarn: 60,
    handoffHard: 65,
    handoffDir: '',
    deliveryRetryMs: 600_000,
    handoff: 'auto',
    minRunIntervalMs: 50,
    hopLimits: {},
    links: [],
    allowWorkspaces: [],
  })
  assert.equal(d.lastHandoff, null)

  assert.equal(d.peers.length, 3)
  const [pNas, pSpare, pDead] = d.peers
  assert.equal(pNas.name, 'peer-b')
  assert.equal(pNas.online, true)
  assert.equal(pNas.remoteName, 'peer-b')
  assert.equal(pNas.remoteVersion, '0.3.0')
  assert.equal(pNas.remoteSessions, 3)
  assert.ok(pNas.rttMs >= 380, 'RTT 应至少是假对端的 400ms 延迟，实际 ' + pNas.rttMs)
  assert.equal(pSpare.online, true)
  assert.equal(pDead.online, false)
  assert.ok(pDead.error, '死端口要有 error')
  // 两个延迟 400ms 的对端串行会 ≥800ms；并发应当 ≈400ms
  assert.ok(elapsed < 700, `对端探活必须并发（实际 ${elapsed}ms；串行会 ≥800ms）`)
  ok(
    'GET /state',
    JSON.stringify({ self: d.self, peers: d.peers.map((p) => [p.name, p.online, p.rttMs, p.remoteVersion]), elapsedMs: elapsed }),
  )

  // 2) GET /presets：id 用 config.id、坏的剔除、按 order 排
  const pr = await call('GET', '/api/dsh-whaleharmony/presets')
  assert.equal(pr.status, 200)
  assert.deepEqual(pr.json.items, [
    { id: 'standard', label: '标准' },
    { id: 'dsh-maintain', label: 'DSH 维护' },
  ])
  ok('GET /presets', JSON.stringify(pr.json.items))

  // 3) GET /workspaces：title 显示 + path 取值，空 path 剔除
  const ws = await call('GET', '/api/dsh-whaleharmony/workspaces')
  assert.equal(ws.status, 200)
  assert.deepEqual(ws.json.items, [
    { path: WORKSPACE, title: 'host-a' },
    { path: 'C:\\elsewhere', title: 'elsewhere' },
  ])
  ok('GET /workspaces', JSON.stringify(ws.json.items))

  // 4) POST /settings 正常：写盘、回新 settings
  const save = await call('POST', '/api/dsh-whaleharmony/settings', {
    spawnPreset: 'standard',
    spawnReadBoot: false,
    defaultWorkspace: WORKSPACE,
  })
  assert.equal(save.status, 200)
  assert.equal(save.json.ok, true)
  assert.equal(save.json.settings.spawnPreset, 'standard')
  assert.equal(save.json.settings.spawnReadBoot, false)
  assert.equal(save.json.settings.defaultWorkspace, WORKSPACE)
  const disk = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
  assert.equal(disk.spawnPreset, 'standard')
  assert.equal(disk.spawnReadBoot, false)
  assert.equal(disk.defaultWorkspace, WORKSPACE)
  ok('POST /settings 正常', JSON.stringify({ status: save.status, settings: save.json.settings, file: save.json.file }))

  // 5) POST /settings 非法工作区：400，且盘上的值不动
  const bad = await call('POST', '/api/dsh-whaleharmony/settings', {
    defaultWorkspace: path.join(TMP, '没有这间屋'),
  })
  assert.equal(bad.status, 400)
  assert.match(bad.json.error, /不存在/)
  assert.equal(JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')).defaultWorkspace, WORKSPACE, '400 不该改盘上的值')
  ok('POST /settings 非法工作区 → 400', JSON.stringify(bad.json))

  // 6) POST /settings 给一个存在但**不是目录**的路径：也 400
  const notDir = path.join(TMP, '这是文件.txt')
  fs.writeFileSync(notDir, 'x', 'utf8')
  const fileAsWs = await call('POST', '/api/dsh-whaleharmony/settings', { defaultWorkspace: notDir })
  assert.equal(fileAsWs.status, 400)
  assert.match(fileAsWs.json.error, /不是目录/)
  ok('POST /settings 文件当工作区 → 400', JSON.stringify(fileAsWs.json))

  // 7) POST /settings 空 body：400（别静默当成功）
  const empty = await call('POST', '/api/dsh-whaleharmony/settings', {})
  assert.equal(empty.status, 400)
  assert.match(empty.json.error, /没有可写的字段/)
  ok('POST /settings 空 body → 400', JSON.stringify(empty.json))

  // 8) /state 要能看见刚存的值（面板的初值就靠这一份）
  const st2 = await call('GET', '/api/dsh-whaleharmony/state')
  assert.equal(st2.json.self.preset, 'standard')
  assert.equal(st2.json.self.workspace, WORKSPACE)
  assert.equal(st2.json.settings.spawnReadBoot, false)
  ok('GET /state 反映新设置', JSON.stringify({ preset: st2.json.self.preset, workspace: st2.json.self.workspace }))

  // 9) 未知路由 404
  const nope = await call('GET', '/api/dsh-whaleharmony/nope')
  assert.equal(nope.status, 404)
  ok('未知路由 → 404', JSON.stringify(nope.json))

  // 10) 本端 /hello：version 是插件版本，protocol 保留，未授权 401
  const hello = await fetch(`http://127.0.0.1:${apiPort}/hello`, {
    headers: { authorization: 'Bearer test-token-123456' },
  })
  const hb = await hello.json()
  assert.equal(hello.status, 200)
  assert.equal(hb.name, 'host-a')
  assert.equal(hb.version, pkg.version)
  assert.equal(hb.protocol, 2, '0.5.0：protocol 2')
  assert.deepEqual(hb.features, { directed: true, links: true, linkCreate: true, topics: true }, '/hello 必须带 features（1.0.0 增 topics）')
  assert.equal(hb.sessions, liveSessions.length)
  // 面板对表要的三项：端口 / 启动时刻 / 钉住的会话
  assert.ok(Number.isFinite(hb.port), '/hello 要带 port')
  assert.match(String(hb.started), /^\d{4}-\d{2}-\d{2}T/, '/hello 要带 started')
  assert.equal(hb.pinned, '', '还没钉时 pinned 是空串')
  const noauth = await fetch(`http://127.0.0.1:${apiPort}/hello`)
  assert.equal(noauth.status, 401)
  ok('/hello 带插件版本', JSON.stringify({ version: hb.version, protocol: hb.protocol, sessions: hb.sessions }))

  // 11) 老工具没被这次改动碰坏：peer_list 仍串行探活（含新加的 remoteVersion），
  //     peer_set_defaults 仍读写同一份 settings.json
  for (const name of ['peer_send', 'peer_list', 'peer_discover', 'peer_inbox', 'peer_set_defaults', 'peer_pin']) {
    assert.ok(toolDefs.has(name), '工具 ' + name + ' 应该还在')
  }
  const listed = await toolDefs.get('peer_list').execute()
  assert.equal(listed.peers.length, 3)
  assert.equal(listed.peers[0].online, true)
  assert.equal(listed.peers[0].remoteVersion, '0.3.0')
  assert.equal(listed.peers[2].online, false)
  const defaults = await toolDefs.get('peer_set_defaults').execute({ spawnReadBoot: true })
  assert.equal(defaults.ok, true)
  assert.equal(defaults.settings.spawnReadBoot, true)
  assert.equal(defaults.settings.defaultWorkspace, WORKSPACE, '工具和面板改的是同一份')
  ok('老工具回归', JSON.stringify({ tools: [...toolDefs.keys()], peerListOnline: listed.peers[0].online }))

  liveSessions.push({ id: 'session-chorus0001' })
  const chorusState = await call('GET', '/api/dsh-whaleharmony/chorus')
  assert.equal(chorusState.status, 200)
  assert.deepEqual(chorusState.json.local.map((session) => session.id), ['session-old', 'session-chorus0001'])
  assert.deepEqual(chorusState.json.groups, [])
  const chorusRemote = chorusState.json.peers.find((peer) => peer.name === 'spare')
  assert.equal(chorusRemote.sessions[0].id, 'session-spare0001')
  assert.equal(chorusRemote.sessions[0].busy, true)
  const chorusCreated = await call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create',
    groupId: 'chorus-shared-test',
    name: 'review team',
    members: [
      { kind: 'local', sessionId: 'session-old' },
      { kind: 'peer', peer: 'spare', sessionId: 'session-spare0001' },
    ],
  })
  assert.equal(chorusCreated.status, 200, chorusCreated.raw)
  assert.equal(chorusCreated.json.group.id, 'chorus-shared-test')
  assert.equal(chorusCreated.json.group.members.length, 2)
  await assert.rejects(
    () =>
      toolDefs.get('peer_broadcast').execute(
        { groupId: chorusCreated.json.group.id, text: 'hello group' },
        { agent: { session: { header: { id: 'session-not-a-member' } } } },
      ),
    /E_CHORUS_NOT_MEMBER/,
  )
  const chorusBroadcast = await toolDefs.get('peer_broadcast').execute(
    { groupId: chorusCreated.json.group.id, text: 'review the latest draft' },
    { agent: { session: { header: { id: 'session-old' } } } },
  )
  assert.equal(chorusBroadcast.ok, true)
  assert.equal(chorusBroadcast.delivered, 1)
  assert.equal(b.received.at(-1).route.session, 'session-spare0001')
  assert.match(b.received.at(-1).text, /review the latest draft/)
  const chorusUpdated = await call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'update',
    groupId: chorusCreated.json.group.id,
    name: 'Review group',
    members: [
      { kind: 'local', sessionId: 'session-old' },
      { kind: 'local', sessionId: 'session-chorus0001' },
    ],
  })
  assert.equal(chorusUpdated.status, 200, chorusUpdated.raw)
  assert.equal(chorusUpdated.json.group.name, 'Review group')
  const localBroadcast = await toolDefs.get('peer_broadcast').execute(
    { groupId: chorusCreated.json.group.id, text: 'local-only message' },
    { agent: { session: { header: { id: 'session-old' } } } },
  )
  assert.equal(localBroadcast.failed, 1)
  assert.match(localBroadcast.results[0].error, /E_CHORUS_LOCAL_DISABLED/)
  const chorusDeleted = await call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'delete',
    groupId: chorusCreated.json.group.id,
  })
  assert.equal(chorusDeleted.status, 200, chorusDeleted.raw)
  const chorusTooSmall = await call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create',
    name: 'solo',
    members: [{ kind: 'local', sessionId: 'session-old' }],
  })
  assert.equal(chorusTooSmall.status, 400)
  liveSessions.pop()
  ok('Chorus dashboard: live session state + persisted group CRUD + minimum membership')

  // ---------------------------------------------------------------- B 块
  const HANDOFFS = path.join(TMP, 'storages', 'dsh-peer', 'handoffs.jsonl')

  async function postMessage(text, extra = {}) {
    const res = await fetch(`http://127.0.0.1:${apiPort}/message`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token-123456', 'content-type': 'application/json' },
      body: JSON.stringify({ from: '测试对端', text, intent: 'note', ...extra }),
    })
    assert.equal(res.status, 200, '投递应当被接住')
    return res.json()
  }

  /** 某个任务最后一次被写入的 prompt */
  function lastPrompt(id) {
    const rows = sched.edits.filter((e) => e.id === id && e.action === 'update' && e.patch?.prompt)
    return rows.length ? rows[rows.length - 1].patch.prompt : ''
  }

  // 12) 钉住会话：写进同一份 settings.json
  const pin = await toolDefs.get('peer_pin').execute({ sessionId: 'session-old' })
  assert.equal(pin.ok, true)
  assert.equal(pin.pinned, 'session-old')
  const pinnedDisk = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
  assert.equal(pinnedDisk.targetSessionId, 'session-old')
  const stPin = await call('GET', '/api/dsh-whaleharmony/state')
  assert.equal(stPin.json.self.pinnedSession, 'session-old')
  // No contextBudget in settings: the denominator follows the session window
  // (100000 / 1048576 ~= 9.5%) instead of a fixed 500k.
  assert.equal(stPin.json.self.pinnedPressure.percent, 9.5)
  // 写过 contextBudget 就按它：十万 / 五十万 = 20.0%
  await toolDefs.get('peer_set_defaults').execute({ contextBudget: 500_000 })
  const stPinBudget = await call('GET', '/api/dsh-whaleharmony/state')
  assert.equal(stPinBudget.json.self.pinnedPressure.percent, 20)
  ok('peer_pin 钉住 + /state 显示压力（窗口口径 9.5% / 预算口径 20%）', JSON.stringify(stPinBudget.json.self))

  // 13) 过动笔线（60%）：消息尾巴要带「该写交接了」，而且投到钉住的会话
  pressureTokens = 305_000 // 61.0%
  sched.edits.length = 0
  sched.runs.length = 0
  await postMessage('动笔线测试')
  await wait(50)
  const inboxTask = sched.runs[0]?.id
  assert.ok(inboxTask, '应当真的投了一次')
  const editRow = sched.edits.filter((e) => e.id === inboxTask && e.patch?.prompt).pop()
  assert.ok(editRow, '投递要写字进任务')
  assert.match(editRow.patch.prompt, /该写交接了/)
  // 第一次投递是新建任务，target 在 create 上；之后改钉才走 edit.target
  const createdForTask = sched.creates.filter((c) => c.id === inboxTask).pop()
  const deliverTarget = editRow.patch.target ?? createdForTask?.req?.target
  assert.deepEqual(deliverTarget, { kind: 'session', sessionId: 'session-old' }, '钉住后要投 session，不是 new_once')
  // 0.4.22：收件箱任务标题带 host 短 id，两个宿主共用 schedule.json 时分得清是谁建的。
  const inboxCreate = sched.creates.find((c) => String(c.req.title).startsWith('dsh-whaleharmony 收件箱'))
  assert.ok(inboxCreate, '应当建过收件箱任务')
  assert.match(inboxCreate.req.title, /@[0-9a-f]{8}/)
  ok('过 60% 附提醒且投到钉住的会话', JSON.stringify(deliverTarget))

  // 14) 过硬线（65%）：插件自己写交接 + 起接班 + 改钉 + 记 handoffs.jsonl
  pressureTokens = 330_000 // 66.0%
  sched.edits.length = 0
  sched.runs.length = 0
  sched.creates.length = 0
  // 接班任务跑完 → 多出一个会话，插件据此改钉
  sched.onRun = async () => {
    if (!liveSessions.some((s) => s.id === 'session-new-1')) liveSessions.push({ id: 'session-new-1' })
  }
  await postMessage('硬线测试')
  await wait(120)
  sched.onRun = null

  const after = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
  assert.equal(after.targetSessionId, 'session-new-1', '硬线后钉住要改到新会话')
  const rows = fs
    .readFileSync(HANDOFFS, 'utf8')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => JSON.parse(s))
  const last = rows[rows.length - 1]
  assert.equal(last.fromSession, 'session-old')
  assert.equal(last.toSession, 'session-new-1')
  assert.equal(last.pressure, 66)
  assert.ok(fs.existsSync(last.file), '交接文件要真的写出来：' + last.file)
  const handoffBody = fs.readFileSync(last.file, 'utf8')
  assert.match(handoffBody, /session-old/, '交接文件里要留旧会话 id')
  // 最后那条投递要落到新会话，并说明换棒了
  const finalEdit = sched.edits.filter((e) => e.patch?.prompt).pop()
  assert.match(finalEdit.patch.prompt, /改投过来了/)
  assert.deepEqual(finalEdit.patch.target, { kind: 'session', sessionId: 'session-new-1' })
  // 接班任务用完要删掉，别在定时列表里堆
  assert.ok(
    sched.edits.some((e) => e.action === 'delete'),
    '临时接班任务要删',
  )
  ok('过 65% 自动换棒', JSON.stringify({ from: last.fromSession, to: last.toSession, pressure: last.pressure, file: path.basename(last.file) }))

  // 15) 取消钉住 → 回到「每条消息一个新会话」
  const unpin = await toolDefs.get('peer_pin').execute({ clear: true })
  assert.equal(unpin.pinned, null)
  assert.equal(JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')).targetSessionId, null)
  ok('peer_pin clear 取消钉住')

  // 16) 目标会话正忙（schedule.run 一直 pending）：仍然按「已收下」应答，
  //     给对端 200 + queued，而不是 500 —— 500 会让对端以为没收下、反复重发。
  sched.pending = true
  const busy = await postMessage('忙线测试')
  sched.pending = false
  assert.equal(busy.ok, true)
  assert.equal(busy.queued, true, '忙线时应当回 queued，不是失败')
  ok('忙线回 queued 而不是 500', JSON.stringify({ ok: busy.ok, queued: busy.queued }))

  // 16b) 同一句话发两次：两条都要投（以前按 prompt 文本查重会把第二条当重复吞掉）
  sched.pending = false
  sched.result = { code: 'ok', lastDelivery: { messageId: 'm-ok', targetSessionId: 'session-old' } }
  pressureTokens = 100_000 // 别让旧会话停在硬线上，触发换棒
  await toolDefs.get('peer_pin').execute({ sessionId: 'session-old' })
  const qf = path.join(TMP, 'storages', 'dsh-peer', 'delivery-queue.json')
  await postMessage('同一句话')
  await postMessage('同一句话')
  await new Promise((r) => setTimeout(r, 1500))
  const sameTextPrompts = sched.edits
    .map((e) => e.patch?.prompt || '')
    .filter((p) => p.includes('同一句话'))
  const markers = new Set(
    sameTextPrompts.map((p) => (p.match(/<!-- dsh-peer:([^\s]+) -->/) || [])[1]).filter(Boolean),
  )
  assert.equal(markers.size, 2, '两条同文本消息的 job 标记必须不同')
  ok('同文本消息不被去重吞掉', String(markers.size))

  // 16c) 队列落盘：回 200 时消息在队列文件里，进程重启不会丢
  sched.pending = true
  await postMessage('队列落盘测试')
  await new Promise((r) => setTimeout(r, 40))
  assert.ok(fs.existsSync(qf), '要有 delivery-queue.json')
  const queuedRows = JSON.parse(fs.readFileSync(qf, 'utf8'))
  assert.ok(queuedRows.some((j) => String(j.text).includes('队列落盘测试')), '待投消息要写进队列文件')
  assert.ok(
    queuedRows.every((j) => typeof j.ownerHost === 'string' && j.ownerHost.length === 36),
    '0.4.22：队列条目要带 ownerHost',
  )
  sched.pending = false
  await new Promise((r) => setTimeout(r, 300))
  ok('待投队列落盘', String(queuedRows.length))

  sched.result = null

  // 17) 钉住的会话已被归档：宿主 create/edit 抛「… is archived」（code: invalid_rule）。
  //     The plugin must catch it: /message still returns 200, the pin is cleared, and
  //     a failed (retained) delivery row is written instead of crashing the host.
  const DELIVERY_FILE = path.join(TMP, 'storages', 'dsh-peer', 'delivery.jsonl')
  const deliveryRows = () =>
    fs.existsSync(DELIVERY_FILE)
      ? fs
          .readFileSync(DELIVERY_FILE, 'utf8')
          .split('\n')
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l))
      : []

  const pinnedGone = await toolDefs.get('peer_pin').execute({ sessionId: 'session-gone' })
  assert.equal(pinnedGone.pinned, 'session-gone')
  sched.failEdit = 'target Session "session-gone" is archived.'
  sched.failCreate = 'target Session "session-gone" is archived.'
  const goneRes = await postMessage('归档目标测试')
  // 队列泵是串行的：上一条「忙线」还在等 5 秒退避，这条要排在它后面，所以等久一点（最多 15 秒）。
  for (let i = 0; i < 300; i += 1) {
    if (deliveryRows().some((r) => r.phase === 'target-archived')) break
    await wait(50)
  }
  sched.failEdit = null
  sched.failCreate = null

  assert.equal(goneRes.ok, true, '目标会话被归档也不能让 /message 失败')
  const goneRows = deliveryRows().filter((r) => r.phase === 'target-archived')
  assert.ok(goneRows.length >= 1, '要落一条 phase=target-archived 的失败投递')
  assert.equal(goneRows.at(-1).ok, false)
  assert.equal(
    JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')).targetSessionId,
    null,
    '目标会话已归档时要自动解钉，否则下一条消息又是一次 crash',
  )
  ok('目标会话已归档 → 不弄死宿主 + 自动解钉', JSON.stringify(goneRows.at(-1)))

  // 18) 与 dsh-handoff 的耦合：本机有它就让位，两边不许各起一个接班
  pressureTokens = 330_000
  await toolDefs.get('peer_pin').execute({ sessionId: 'session-old' })

  const helloNow = async () =>
    (await fetch(`http://127.0.0.1:${apiPort}/hello`, { headers: { authorization: 'Bearer test-token-123456' } })).json()

  handoffToolPresent = false
  const solo = await helloNow()
  assert.equal(solo.handoff.enabled, true, '没有 dsh-handoff：peer 自己接力')
  assert.match(solo.handoff.why, /没有 dsh-handoff/)

  handoffToolPresent = true
  const paired = await helloNow()
  assert.equal(paired.handoff.enabled, false, '有 dsh-handoff：让位')
  assert.match(paired.handoff.why, /dsh-handoff/)

  sched.creates.length = 0
  const deferred = await postMessage('耦合测试：有 handoff 时不该自己换棒')
  assert.equal(deferred.queued, true, '让位也照样收下消息')
  assert.equal(
    sched.creates.filter((c) => c.req?.target?.kind === 'new_once').length,
    0,
    '让位时不许起接班会话',
  )
  assert.equal(
    JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')).targetSessionId,
    'session-old',
    '让位时不该改钉',
  )

  // 显式开关压过自动判断
  const offSwitch = await toolDefs.get('peer_set_defaults').execute({ handoff: 'off' })
  assert.equal(offSwitch.settings.handoff, 'off')
  handoffToolPresent = false
  assert.equal((await helloNow()).handoff.enabled, false, 'off 时即使没有 handoff 也不做')
  const onSwitch = await toolDefs.get('peer_set_defaults').execute({ handoff: 'on' })
  assert.equal(onSwitch.settings.handoff, 'on')
  assert.equal((await helloNow()).handoff.enabled, true, 'on 时即使有 handoff 也自己做')
  await toolDefs.get('peer_set_defaults').execute({ handoff: 'auto' })
  ok('与 dsh-handoff 耦合：有则让位，显式开关压过自动', JSON.stringify(paired.handoff))

  // 18b) `handoff: off` must silence both handoff prompts too (not only the successor),
  //      两条交接喊话（动笔线 / 硬线）都必须闭嘴；但「钉住的会话不在了」是**投递失败通知**，
  //      跟交不交接无关，必须留着（否则这条消息投丢了没人知道）。
  await toolDefs.get('peer_set_defaults').execute({ handoff: 'off' })
  handoffToolPresent = false
  await toolDefs.get('peer_pin').execute({ sessionId: 'session-old' })

  pressureTokens = 305_000 // 61.0%，过动笔线
  const offWarnPrompt = await promptFor({})
  assert.doesNotMatch(offWarnPrompt, /该写交接了/, 'off 时动笔线不许喊')

  pressureTokens = 330_000 // 66.0%，过硬线
  const offHardPrompt = await promptFor({})
  assert.doesNotMatch(offHardPrompt, /硬线/, 'off 时硬线也不许喊')
  ok('handoff=off: neither handoff prompt is injected', `warn=${offWarnPrompt.length}B hard=${offHardPrompt.length}B`)

  // 会话不在了：off 也要给「这条没投出去」的提醒（既有行为，别顺手删掉）。
  // sessionKnown 只在持久化层能列出会话时才判得出「不在了」，所以这段临时把 list 接上。
  const persistenceSvc = services.get('sessionPersistence')
  persistenceSvc.list = async () => liveSessions.map((s) => ({ header: { id: s.id } }))
  liveSessions.length = 0
  const gonePrompt = await promptFor({})
  delete persistenceSvc.list
  liveSessions.push({ id: 'session-old' })
  assert.match(gonePrompt, /不在了/, '会话不在了必须给通知')
  assert.match(gonePrompt, /没投出去/, '要讲清这条没投出去')
  ok('handoff=off: the "pinned session is gone" notice is kept', gonePrompt.slice(0, 60))

  // 应急抬线自动收回：阈值 > 100（抬过线）→ 切 handoff 时还原 60/65，并留一条审计
  await toolDefs.get('peer_set_defaults').execute({ handoffWarn: 200, handoffHard: 200 })
  const healed = await toolDefs.get('peer_set_defaults').execute({ handoff: 'auto' })
  assert.equal(healed.settings.handoffWarn, 60, '抬线的阈值要还原')
  assert.equal(healed.settings.handoffHard, 65, '抬线的阈值要还原')
  const auditRaw = fs.readFileSync(path.join(TMP, 'storages', 'dsh-peer', 'delivery.jsonl'), 'utf8')
  assert.match(auditRaw, /"type":"settings-restore"/, '还原要留痕')
  assert.match(auditRaw, /"handoffWarn":200/, '留痕要带旧值')
  ok('200/200 emergency thresholds are restored and audited', JSON.stringify(healed.settings.handoffWarn))

  // 18c) 0.8.0: decimal display basis + settings reload
  //      ① 预算 500000 要显示「预算 500k」——按 1024 分会写成 488k，读的人当 48.8 万
  await toolDefs.get('peer_set_defaults').execute({ contextBudget: 500_000 })
  await toolDefs.get('peer_set_defaults').execute({ handoff: 'on' })
  pressureTokens = 305_000 // 61%，过动笔线
  const basisPrompt = await promptFor({})
  assert.match(basisPrompt, /预算 500k/, '预算要按十进制显示 500k')
  ok('0.8.0：分母口径显示「预算 500k」（不是 488k）', (basisPrompt.match(/预算 \d+k/) || [''])[0])

  //      ② 外部改 settings.json → 不重启也生效（/state 读前跟盘）
  const disk0 = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
  const writeDisk = async (obj) => {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(obj, null, 2) + '\n')
    await wait(30) // 让 mtime 明确变化（Windows 上同一毫秒可能撞车）
  }
  await writeDisk({ ...disk0, handoff: 'off' })
  const stReload = await call('GET', '/api/dsh-whaleharmony/state')
  assert.equal(stReload.json.self.handoff.mode, 'off', '外部改盘后 /state 要跟盘')
  ok('0.8.0：外部改 settings.json，/state 立刻跟盘', stReload.json.self.handoff.why)

  //      ③ 坏 JSON 不许把设置清空（保留内存现值）；文件修好后要重新跟上
  fs.writeFileSync(SETTINGS_FILE, '{ 这不是 JSON')
  await wait(30)
  const stBroken = await call('GET', '/api/dsh-whaleharmony/state')
  assert.equal(stBroken.json.self.handoff.mode, 'off', '坏文件要保留内存现值，不能清成默认')
  await writeDisk({ ...disk0, handoff: 'on' })
  const stFixed = await call('GET', '/api/dsh-whaleharmony/state')
  assert.equal(stFixed.json.self.handoff.mode, 'on', '文件修好后要重新跟盘')
  ok('0.8.0：坏 JSON 保留现值、修好后重新跟盘', 'ok')

  //      ④ heal 只写一次盘：记录数 +1，之后重载不再产生写盘（她要求把「不抖」写成可测的）
  const restoreCount = () =>
    fs.existsSync(DELIVERY_FILE)
      ? fs.readFileSync(DELIVERY_FILE, 'utf8').split('\n').filter((l) => l.includes('settings-restore')).length
      : 0
  const beforeRestore = restoreCount()
  await toolDefs.get('peer_set_defaults').execute({ handoffWarn: 200, handoffHard: 200 })
  await toolDefs.get('peer_set_defaults').execute({ handoff: 'auto' })
  const afterHeal = restoreCount()
  assert.equal(afterHeal, beforeRestore + 1, 'heal 要写一条 settings-restore')
  await call('GET', '/api/dsh-whaleharmony/state')
  await call('GET', '/api/dsh-whaleharmony/state')
  assert.equal(restoreCount(), afterHeal, '后续重载不许再产生写盘')
  ok('0.8.0：heal 只写一次盘（记录 +1，重载不再写）', `${beforeRestore}→${afterHeal}`)

  // 19) 链跳到上限时，尾巴不能再教对端「hop+1」（0.4.10）
  //     A message already at hop 2 (limit 2) must not ask the peer for hop=3;
  //     at the limit the tail points at a shared directory / handoff document instead.
  pressureTokens = 100_000
  await toolDefs.get('peer_pin').execute({ sessionId: 'session-old' })

  /** 某次投递写进任务的 prompt（新建的在 create 上，改钉的在 edit 上） */
  function lastFramedPrompt(jobId) {
    const edit = sched.edits.filter((e) => e.id === jobId && e.patch?.prompt).pop()
    const created = sched.creates.filter((c) => c.id === jobId).pop()
    return edit?.patch?.prompt ?? created?.req?.prompt ?? ''
  }

  async function promptFor(extra) {
    sched.edits.length = 0
    sched.runs.length = 0
    sched.creates.length = 0
    await postMessage('链跳测试', extra)
    for (let i = 0; i < 100; i += 1) {
      const id = sched.runs[0]?.id
      if (id && lastFramedPrompt(id)) return lastFramedPrompt(id)
      await wait(50)
    }
    return ''
  }

  const hop1 = await promptFor({ chain: 'chain-hop-limit', hop: 1 })
  assert.match(hop1, /hop=2/, '第 1 跳要给「回 hop=2」的建议')
  assert.match(hop1, /需要回复|不需要回复/, '第 1 跳要带原来的回复规矩')

  const hop2 = await promptFor({ chain: 'chain-hop-limit', hop: 2 })
  assert.doesNotMatch(hop2, /hop=3/, '第 2 跳（=上限）不许再教对端加一跳')
  assert.doesNotMatch(hop2, /原样带上 chain=/, '到上限就不该再给「原样带上 chain」的回信模板')
  assert.match(hop2, /别在 peer 里回/, '到上限要明说别在 peer 里回')
  assert.match(hop2, /共享目录/, '要指到共享目录/交接文档那条路')

  // 真越界仍然 400（提示改了，闸门不能松）
  const over = await fetch(`http://127.0.0.1:${apiPort}/message`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-token-123456', 'content-type': 'application/json' },
    body: JSON.stringify({ from: '测试对端', text: '越界的第三跳', chain: 'chain-hop-limit', hop: 3 }),
  })
  assert.equal(over.status, 400, '超过上限仍要拒收')
  ok('链到上限：尾巴改指共享目录，不再教 hop+1', JSON.stringify({ hop1: /hop=2/.test(hop1), hop2Advice: /别在 peer 里回/.test(hop2) }))

  // 20) 会话级回跳上限（0.4.11）：P2P-Net 里给钉住的会话单独设上限，收消息时按它算
  await toolDefs.get('peer_pin').execute({ sessionId: 'session-old' })
  // 走面板代理（和浏览器同一条路），不是 peer 的收件端口
  const hopPost = (body) => call('POST', '/api/dsh-whaleharmony/hop-limit', body)

  const setOne = await hopPost({ sessionId: 'session-old', maxHop: 1 })
  assert.equal(setOne.status, 200)
  const setOneBody = setOne.json
  assert.equal(setOneBody.hopLimit, 1)
  assert.equal(setOneBody.effective, 1, '设完立刻生效')
  assert.equal(setOneBody.defaultMaxHop, 2, '全局默认没被动过')

  const stHop = await call('GET', '/api/dsh-whaleharmony/state')
  assert.equal(stHop.json.self.hopLimit, 1, '/state 要报这一格实际用的上限')
  assert.equal(stHop.json.self.maxHop, 2, '全局默认仍然是 2')
  assert.equal(stHop.json.hopLimits['session-old'], 1, '按会话的记录要出现在 state 里')
  const helloS = await fetch(`http://127.0.0.1:${apiPort}/hello`, {
    headers: { authorization: 'Bearer test-token-123456' },
  }).then((r) => r.json())
  assert.equal(helloS.hopLimit, 1, '/hello 也要报钉住会话的上限，对端才知道这边几跳')

  // 会话上限 1 → 第 2 跳就该拒（全局是 2，说明生效的是会话级）
  const second = await fetch(`http://127.0.0.1:${apiPort}/message`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-token-123456', 'content-type': 'application/json' },
    body: JSON.stringify({ from: '测试对端', text: '第二跳', chain: 'chain-session-cap', hop: 2 }),
  })
  assert.equal(second.status, 400, '会话上限 1 时，第 2 跳必须拒')
  const secondBody = await second.json()
  assert.match(secondBody.error, /上限 1/, '报错要写会话级的上限')

  // 第 1 跳收下，且尾巴已经是「到上限」那版
  sched.edits.length = 0
  sched.runs.length = 0
  sched.creates.length = 0
  const first = await postMessage('第一跳', { chain: 'chain-session-cap', hop: 1 })
  assert.equal(first.ok, true)
  let firstPrompt = ''
  for (let i = 0; i < 100; i += 1) {
    firstPrompt = lastFramedPrompt(sched.runs[0]?.id)
    if (firstPrompt) break
    await wait(50)
  }
  assert.match(firstPrompt, /上限 1/, 'prompt 头要写会话级上限')
  assert.match(firstPrompt, /别在 peer 里回/, '上限 1 时第 1 跳就已经用满')

  // 传 null / 0 清掉 → 回落到全局 2
  const cleared = (await hopPost({ sessionId: 'session-old', maxHop: null })).json
  assert.equal(cleared.hopLimit, null)
  assert.equal(cleared.effective, 2, '清掉后回落到全局')
  assert.equal(cleared.hopLimits['session-old'], undefined)

  // 非法值不许写：小数 / 超范围 / 空 sessionId
  assert.equal((await hopPost({ sessionId: 'session-old', maxHop: 1.5 })).status, 400)
  assert.equal((await hopPost({ sessionId: 'session-old', maxHop: 99 })).status, 400)
  assert.equal((await hopPost({ sessionId: '   ', maxHop: 2 })).status, 400)
  ok('会话级回跳上限：写入 / 生效 / 清掉 / 非法值', JSON.stringify({ set: setOneBody.effective, cleared: cleared.effective }))

  // 21) P2P-Net 的两个活数据（0.4.15）：会话数、最近投递、正在思考
  await toolDefs.get('peer_pin').execute({ sessionId: 'session-old' })
  sched.edits.length = 0
  sched.runs.length = 0
  sched.creates.length = 0
  await postMessage('光点测试')
  for (let i = 0; i < 100; i += 1) {
    const d = (await call('GET', '/api/dsh-whaleharmony/state')).json
    if (d.recentDeliveries && d.recentDeliveries.length) break
    await wait(50)
  }
  const stLive = (await call('GET', '/api/dsh-whaleharmony/state')).json
  assert.equal(stLive.self.sessions, liveSessions.length, '客户端多边形顶点数要看得到会话数')
  const lastD = stLive.recentDeliveries.at(-1)
  assert.ok(lastD, '投递后要在 /state 留一条痕迹，光点才有得跑')
  assert.equal(lastD.peer, '测试对端')
  assert.equal(lastD.session, 'session-old', '痕迹要带投到哪一格')
  assert.equal(typeof lastD.at, 'string')

  const onAgent = eventHandlers.get('agent/status')
  assert.equal(typeof onAgent, 'function', '要订阅 agent/status 才能画「正在思考」')
  onAgent({ agent: { id: 'session-old' }, status: 'running' })
  assert.deepEqual((await call('GET', '/api/dsh-whaleharmony/state')).json.busySessions, ['session-old'])
  onAgent({ agent: { id: 'session-old' }, status: 'idle' })
  assert.deepEqual((await call('GET', '/api/dsh-whaleharmony/state')).json.busySessions, [])
  ok('图的活数据：会话数 / 投递痕迹 / 思考状态', JSON.stringify({ sessions: stLive.self.sessions, last: lastD }))

  // 22) 中间栏的对话流水（0.4.18）：只挑 user/assistant 的文字，工具调用不进
  const tr = await call('GET', '/api/dsh-whaleharmony/transcript?sessionId=session-old&limit=10')
  assert.equal(tr.status, 200)
  assert.equal(tr.json.sessionId, 'session-old')
  // 完整对话：用户的话、我的思考、我的回答、我调了什么工具，按原顺序
  assert.deepEqual(tr.json.items.map((m) => m.role), ['user', 'reasoning', 'assistant', 'tool'])
  assert.equal(tr.json.items[0].text, '你在吗')
  assert.equal(tr.json.items[1].text, '先确认他还在不在。')
  assert.equal(tr.json.items[2].text, '在。')
  assert.equal(tr.json.items[3].text, 'read')
  assert.match(tr.json.items[3].args, /STATE\.md/)
  ok('对话流水：用户/思考/回答/工具都在，按顺序', JSON.stringify(tr.json.items.map((m) => m.role)))

  // 23) 0.4.21：去重表跨重启——上一个进程见过的 id，重启后直接 ack，不再起一轮
  const bootDup = await postMessage('重启后的重复', { id: 'seen-at-boot' })
  assert.equal(bootDup.ok, true)
  assert.equal(bootDup.duplicate, true)
  assert.equal(bootDup.queued, false)
  ok('跨重启去重：seen.json 里的 id 不再投', JSON.stringify(bootDup))

  // 24) 同 id 同进程重复：只投一次，新 id 落盘
  const once = await postMessage('只投一次', { id: 'dup-in-process' })
  const twice = await postMessage('只投一次', { id: 'dup-in-process' })
  assert.equal(once.duplicate, undefined)
  assert.equal(twice.duplicate, true)
  const seenDisk = JSON.parse(fs.readFileSync(path.join(TMP, 'storages', 'dsh-peer', 'seen.json'), 'utf8'))
  assert.ok(seenDisk.ids.includes('dup-in-process'), '新 id 要落 seen.json')
  ok('同 id 重复只投一次，id 落盘', String(seenDisk.ids.length))

  // 25) originId：同一条消息绕回来（同 origin）直接 ack
  const originA = await postMessage('首条', { id: 'origin-msg-a', originId: 'origin-X' })
  const originLoop = await postMessage('绕回来', { id: 'origin-msg-b', originId: 'origin-X' })
  assert.equal(originA.ok, true)
  assert.equal(originA.queued, true)
  assert.equal(originLoop.duplicate, true)
  assert.equal(originLoop.reason, 'origin-seen')
  ok('originId 防回环', JSON.stringify({ first: originA.queued, loop: originLoop.reason }))

  // 26) 发件箱：对端离线时 peer_send 不丢话，落 outbox；探活后按原 id 重投
  const outboxFile = path.join(TMP, 'storages', 'dsh-peer', 'outbox.jsonl')
  const sent = await toolDefs.get('peer_send').execute({ peer: 'dead', text: '离线也不丢' })
  assert.equal(sent.queued, true)
  assert.ok(fs.existsSync(outboxFile), '要落 outbox.jsonl')
  const queuedEntry = fs
    .readFileSync(outboxFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .find((e) => e.id === sent.id)
  assert.ok(queuedEntry, 'outbox 里要有这条 id')
  assert.equal(queuedEntry.text, '离线也不丢')
  revived = await startFakeMessagePeer({ port: deadPort, name: 'dead' })
  await toolDefs.get('peer_list').execute()
  for (let i = 0; i < 100; i += 1) {
    if (revived.received.some((m) => m.id === sent.id)) break
    await wait(50)
  }
  assert.ok(revived.received.some((m) => m.id === sent.id), '重投要用原 id')
  for (let i = 0; i < 100 && fs.readFileSync(outboxFile, 'utf8').trim(); i += 1) await wait(50)
  assert.equal(fs.readFileSync(outboxFile, 'utf8').trim(), '', '投出去后发件箱要清空')
  ok('发件箱：离线落盘、探活按原 id 重投', JSON.stringify({ id: sent.id.slice(0, 8), received: revived.received.length }))

  // 27) 0.4.22：settings 锁内读-改-写——另一个宿主加的字段不能被旧快照盖掉
  await toolDefs.get('peer_set_defaults').execute({ spawnPreset: 'code' })
  const foreign = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
  foreign.handoffHard = 77
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(foreign, null, 2) + '\n', 'utf8')
  await toolDefs.get('peer_set_defaults').execute({ spawnReadBoot: false })
  const merged = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
  assert.equal(merged.handoffHard, 77, '别的宿主写的字段不能被旧快照盖掉')
  assert.equal(merged.spawnPreset, 'code', '自己的字段要保留')
  assert.equal(merged.spawnReadBoot, false, '这次的 patch 要生效')
  ok('settings 锁内读改写：外部字段保留', JSON.stringify({ handoffHard: merged.handoffHard, spawnPreset: merged.spawnPreset }))

  // 28) 0.4.22：任务归属落在 state.json（两个宿主只认自己建的收件箱任务）
  const stateDisk = JSON.parse(fs.readFileSync(path.join(TMP, 'storages', 'dsh-peer', 'state.json'), 'utf8'))
  assert.match(String(stateDisk.taskOwner || ''), /^[0-9a-f-]{36}$/, 'state 要记 taskOwner')
  assert.ok(String(stateDisk.taskId || '').startsWith('task-'), 'state 要记任务 id')
  assert.match(String(stateDisk.hostId || ''), /^[0-9a-f-]{36}$/, 'hostId must be persisted (reused after restart)')
  assert.equal(stateDisk.hostId, stateDisk.taskOwner, '老 state 没有 hostId 时沿用 taskOwner，现役任务不白丢')
  ok(
    '任务归属：state 记 hostId / taskOwner',
    JSON.stringify({ host: String(stateDisk.hostId).slice(0, 8), task: stateDisk.taskId }),
  )

  // ---------------------------------------------------------------- 0.5.0 链接表 + 定向投递
  liveSessions.push({ id: 'session-a1' }, { id: 'session-a2' }, { id: 'session-archived', archived: true })

  const linkTool = toolDefs.get('peer_link')
  const lk1 = await linkTool.execute({ action: 'create', peer: 'peer-b', localSession: 'session-a1', remoteHint: 'r-a1' })
  const lk2 = await linkTool.execute({ action: 'create', peer: 'peer-b', localSession: 'session-a2', remoteHint: 'r-a2' })
  assert.ok(lk1.links.length === 1 && lk2.links.length === 2, 'peer_link create 应逐条累加')
  assert.match(String(lk1.created.id), /^l-[0-9a-f]{8}$/, '链接 id 形如 l-xxxxxxxx')
  await assert.rejects(() => linkTool.execute({ action: 'create', peer: 'nobody', localSession: 'session-a1' }), /没有配置/)
  await assert.rejects(() => linkTool.execute({ action: 'create', peer: 'peer-b', localSession: 'session-nope' }), /不存在/)
  const listedLinks = await linkTool.execute({ action: 'list' })
  assert.equal(listedLinks.links.length, 2)
  ok('peer_link：1:1 建链 + 对端/会话校验', JSON.stringify(listedLinks.links.map((l) => [l.peer, l.local, l.remoteHint])))

  // 两条 1:1 链接收不同会话，不串
  sched.onRun = async (req) => {
    const target = taskTargets.get(req.id)
    const sid = target?.sessionId || 'session-old'
    sched.result = { code: 'ok', lastDelivery: { messageId: 'm-route', targetSessionId: sid } }
  }
  const deliveredRows = () =>
    sched.edits
      .filter((e) => e.patch?.prompt)
      .map((e) => ({ prompt: e.patch.prompt, target: e.patch.target || sched.creates.filter((c) => c.id === e.id).pop()?.req?.target }))
  sched.edits.length = 0
  sched.creates.length = 0
  sched.runs.length = 0
  await postMessage('链A的消息', { from: 'peer-b', fromSession: 'r-a1' })
  await postMessage('链B的消息', { from: 'peer-b', fromSession: 'r-a2' })
  await wait(500)
  const routeRows = deliveredRows()
  const rowA = routeRows.find((r) => r.prompt.includes('链A的消息'))
  const rowB = routeRows.find((r) => r.prompt.includes('链B的消息'))
  assert.equal(rowA?.target?.sessionId, 'session-a1', 'r-a1 要落 session-a1，实际 ' + JSON.stringify(rowA?.target))
  assert.equal(rowB?.target?.sessionId, 'session-a2', 'r-a2 要落 session-a2，实际 ' + JSON.stringify(rowB?.target))
  assert.ok(sched.creates.length >= 2, '两条链接应各有一个常驻任务')
  ok('两条 1:1 链接不串会话', JSON.stringify({ a: rowA?.target?.sessionId, b: rowB?.target?.sessionId, creates: sched.creates.length }))

  // 无 route / 无链接 → 旧行为：默认收件会话
  await toolDefs.get('peer_pin').execute({ sessionId: 'session-old' })
  sched.edits.length = 0
  sched.creates.length = 0
  sched.runs.length = 0
  const plainRes = await postMessage('无路由消息', {})
  await wait(400)
  const plainAudit = deliveryRows().find((r) => r.id === plainRes.id)
  assert.equal(plainAudit?.routeSource, 'default', '没有 route/link 时 routeSource=default')
  assert.equal(plainAudit?.resolvedSession, 'session-old', '没有 route/link 时仍走默认收件会话')
  assert.equal(sched.creates.filter((c) => c.req?.target?.kind === 'new_once').length, 0, '默认行为不该新起会话')
  ok('无 route 走默认（旧行为不破）', JSON.stringify(plainAudit))

  // 定向投递：explicit > link；错误语义 403/404/410
  const outsideDir = fs.mkdtempSync(path.join(TMP, 'outside-'))
  const allowSet = await toolDefs.get('peer_set_defaults').execute({ allowWorkspaces: [WORKSPACE] })
  assert.deepEqual(allowSet.settings.allowWorkspaces.map((x) => fs.realpathSync(x)), [fs.realpathSync(WORKSPACE)])
  const rawPost = (body) =>
    fetch(`http://127.0.0.1:${apiPort}/message`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token-123456', 'content-type': 'application/json' },
      body: JSON.stringify({ from: '其他对端', text: '定向测试', intent: 'note', ...body }),
    })
  const forbidden = await rawPost({ route: { workspace: outsideDir, session: 'session-a1' } })
  assert.equal(forbidden.status, 403, '工作区不在白名单 → 403')
  assert.equal((await forbidden.json()).code, 'E_WORKSPACE_FORBIDDEN')
  const noSession = await rawPost({ route: { session: 'session-nope' } })
  assert.equal(noSession.status, 404, '会话不存在 → 404')
  assert.equal((await noSession.json()).code, 'E_NO_SESSION')
  const archived = await rawPost({ route: { session: 'session-archived' } })
  assert.equal(archived.status, 410, '会话已归档 → 410')
  assert.equal((await archived.json()).code, 'E_SESSION_ARCHIVED')
  const noWs = await rawPost({ route: { workspace: path.join(TMP, 'missing-ws'), session: 'session-a1' } })
  assert.equal(noWs.status, 404, '工作区不存在 → 404')
  assert.equal((await noWs.json()).code, 'E_WORKSPACE_NOT_FOUND')
  ok('定向校验：403 越界 / 404 缺会话 / 410 归档 / 404 缺工作区', JSON.stringify({ forbidden: forbidden.status, noSession: noSession.status, archived: archived.status }))

  // allowWorkspaces 清空后：显式 route 一律 403（链接路由不受影响）
  await toolDefs.get('peer_set_defaults').execute({ allowWorkspaces: [] })
  const denied = await rawPost({ route: { session: 'session-a1' } })
  assert.equal(denied.status, 403, 'allowWorkspaces 空时显式 route 应 403')
  assert.equal((await denied.json()).code, 'E_DIRECTED_DISABLED')
  await toolDefs.get('peer_set_defaults').execute({ allowWorkspaces: [WORKSPACE] })
  ok('allowWorkspaces 空时禁定向', JSON.stringify({ status: denied.status }))

  // explicit 覆盖 link：同一来源带 route 就投 route 指定的会话
  sched.edits.length = 0
  sched.creates.length = 0
  sched.runs.length = 0
  const overrideRes = await postMessage('显式覆盖', { fromSession: 'r-a1', route: { session: 'session-a2' } })
  await wait(400)
  const overrideAudit = deliveryRows().find((r) => r.id === overrideRes.id)
  assert.equal(overrideAudit?.routeSource, 'explicit', 'route 存在时 routeSource=explicit')
  assert.equal(overrideAudit?.resolvedSession, 'session-a2', 'route 应压过 link')
  ok('优先级 explicit > link', JSON.stringify(overrideAudit))

  // route = { workspace }（不带 session）→ 在该工作区新起会话
  sched.edits.length = 0
  sched.creates.length = 0
  sched.runs.length = 0
  const spawnRes = await rawPost({ route: { workspace: WORKSPACE } })
  assert.equal(spawnRes.status, 200, '工作区定向应被接住')
  const spawnBody = await spawnRes.json()
  assert.equal(spawnBody.route.source, 'explicit')
  assert.equal(spawnBody.route.target.kind, 'new_once')
  await wait(300)
  const spawnTask = sched.creates.find((c) => c.req?.target?.create?.cwd)
  assert.equal(spawnTask?.req?.target?.create?.cwd, fs.realpathSync(WORKSPACE), 'new 要落在指定工作区')
  ok('route.workspace + session:"new" 落到指定工作区', JSON.stringify(spawnTask?.req?.target))

  // 旧对端（/hello 无 features）：带 route 也要本地降级，并记 degraded
  if (!revived) revived = await startFakeMessagePeer({ port: deadPort, name: 'dead' })
  const probed = await toolDefs.get('peer_list').execute()
  const deadRow = probed.peers.find((p) => p.name === 'dead')
  assert.equal(deadRow?.online, true, 'dead 应在线（假服务器已起）')
  assert.equal(deadRow?.remoteFeatures, null, '假老对端没有 features')
  const beforeCount = revived.received.length
  const degraded = await toolDefs.get('peer_send').execute({ peer: 'dead', text: '定向但对面老', route: { session: 'whatever' } })
  assert.equal(degraded.degraded, true, '对面没有 features.directed 时本地降级')
  assert.equal(revived.received.length, beforeCount + 1)
  assert.equal(revived.received.at(-1).route, undefined, '降级后不许把 route 发给老对端')
  const withSession = await toolDefs.get('peer_send').execute(
    { peer: 'dead', text: '带 fromSession' },
    { agent: { session: { header: { id: 'session-sender-1' } } } },
  )
  assert.equal(withSession.fromSession, 'session-sender-1')
  assert.equal(revived.received.at(-1).fromSession, 'session-sender-1', 'fromSession 要随消息发出去')
  ok('旧对端收到 route 本地降级并记 degraded', JSON.stringify({ degraded: degraded.degraded, fromSession: withSession.fromSession }))

  // ---------------------------------------------------------------- 0.6.0 接链（/link + 链接页）
  // 本端多一个「巴特勒」；建会话的服务接上，好验 action=new 那条路。
  const BATLER = 'session-5e551001-0000-0000-0000-000000000002'
  liveSessions.push({ id: BATLER })
  const agentsSvc = services.get('agents')
  const createdMeta = []
  agentsSvc.create = async (opts) => {
    liveSessions.push({ id: opts.sessionId })
    createdMeta.push(opts.meta || {})
    return { agent: { id: opts.sessionId }, dispose: async () => {} }
  }
  services.set('sessionTitle', { rename: () => ({ title: 'x' }) })
  services.set('workspaceController', { insertSessionBefore: async () => {} })

  const rawLink = (body) =>
    fetch(`http://127.0.0.1:${apiPort}/link`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token-123456', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const readLinks = () => {
    try {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')).links || []
    } catch {
      return []
    }
  }

  // 协议校验：缺 fromSession / 乱写 action / bind 到不存在的会话
  let r = await rawLink({ action: 'new' })
  assert.equal(r.status, 400)
  assert.equal((await r.json()).code, 'E_NO_FROM_SESSION')
  r = await rawLink({ action: 'whatever', fromSession: 'aaaaaaaa' })
  assert.equal(r.status, 400)
  assert.equal((await r.json()).code, 'E_ACTION')
  r = await rawLink({ action: 'bind', fromSession: 'aaaaaaaa', session: 'session-nope' })
  assert.equal(r.status, 404)
  assert.equal((await r.json()).code, 'E_SESSION_NOT_FOUND')
  ok('接链协议校验：400 缺 fromSession / 400 坏 action / 404 会话不存在')

  // action=new：对端现建一个会话 + 本端记一行链接
  const beforeNew = readLinks().length
  r = await rawLink({ action: 'new', from: '巴特勒', fromSession: BATLER, title: '巴特勒' })
  assert.equal(r.status, 200)
  const made = await r.json()
  assert.ok(made.session && String(made.session.id).startsWith('session-'), '现建的会话要有 id')
  assert.ok(liveSessions.some((s) => s.id === made.session.id), '现建的会话要在活会话里')
  const newRow = readLinks().find((l) => l.local === made.session.id && l.peer === '巴特勒')
  assert.ok(newRow, '本端要落一行链接')
  assert.equal(newRow.remoteHint, '5e551001', 'remoteHint 存对端会话的 8 位码')
  assert.equal(readLinks().length, beforeNew + 1)
  ok('action=new 现建会话并落链接', JSON.stringify({ session: made.session.short, remoteHint: newRow.remoteHint }))
  // 0.6.3: a newly created session must carry cwd and preset; an empty shape is unusable
  await toolDefs.get('peer_set_defaults').execute({ spawnPreset: 'standard', defaultWorkspace: WORKSPACE })
  r = await rawLink({ action: 'new', from: '巴特勒', fromSession: 'bbbb1111' })
  assert.equal(r.status, 200)
  const shapeMeta = createdMeta.at(-1) || {}
  assert.equal(shapeMeta.cwd, WORKSPACE, '新建会话必须带 cwd（缺了会落到 _no-cwd）')
  assert.equal(shapeMeta.agentPreset, 'standard', '新建会话必须带 preset（空预设跑不了）')
  ok('现建会话带 cwd + preset', JSON.stringify(shapeMeta))
  // 0.6.4: a host defaultDirectory of `/` is invalid; fall back to the workspace path
  await toolDefs.get('peer_set_defaults').execute({ spawnPreset: 'standard', defaultWorkspace: '' })
  services.set('workingDirectory', { defaultDirectory: '/' })
  r = await rawLink({ action: 'new', from: '巴特勒', fromSession: 'cccc1111' })
  assert.equal(r.status, 200)
  const slashMeta = createdMeta.at(-1) || {}
  assert.equal(slashMeta.cwd, WORKSPACE, 'defaultDirectory 是 / 时要退回工作区路径，不能造出 --root-- 会话')
  ok('cwd 兜底跳过 /（走工作区）', JSON.stringify(slashMeta))

  // action=bind：绑已有会话；同一组合再发一次不重复写（幂等）
  r = await rawLink({ action: 'bind', fromSession: 'aaaaaaaa', session: 'session-old' })
  assert.equal(r.status, 200)
  const boundLocal = await r.json()
  assert.equal(boundLocal.link.local, 'session-old')
  const afterBind = readLinks().length
  r = await rawLink({ action: 'bind', fromSession: 'aaaaaaaa', session: 'session-old' })
  assert.equal(r.status, 200)
  assert.equal((await r.json()).link.id, boundLocal.link.id, '同一组合应回同一条')
  assert.equal(readLinks().length, afterBind, '幂等：不该多出一行')
  ok('action=bind 绑已有会话且幂等')

  // ---------------------------------------------------------------- 0.6.0 链接页
  // 换一个「支持接链」的假对端（同一端口先关旧的），再探一次让 peerInfo 记住 features。
  if (revived) {
    await new Promise((resolve) => revived.server.close(resolve))
    revived = null
  }
  revived = await startFakeMessagePeer({ port: deadPort, name: 'dead', rich: true })
  await toolDefs.get('peer_list').execute()

  const page = await call('GET', '/api/dsh-whaleharmony/link-page?peer=dead')
  assert.equal(page.status, 200)
  assert.equal(page.json.active, 'dead')
  assert.equal(page.json.remote.ok, true, '对端支持接链时 remote.ok 应为 true')
  assert.equal(page.json.remote.sessions.length, 2, '对端会话要取回来')
  assert.equal(page.json.remote.sessions[1].short, 'r0000002')
  assert.ok(page.json.sessions.some((s) => s.id === BATLER), '本端会话列表要带巴特勒')
  assert.ok(page.json.links.length >= 3, '现有链接要列出来')
  // 0.6.1：页面要能看见「默认收件」（旧钉住），否则会写成「还没有链接」却实际在跑一条
  assert.equal(page.json.self.pinned, 'session-old', '本端钉住的会话要带出来')
  const deadPeer = page.json.peers.find((p) => p.name === 'dead')
  assert.equal(deadPeer?.remotePinned, 'session-r0000001-0000-0000-0000-000000000001', '对端钉住的会话也要带出来')
  ok('链接页：本端 + 对端 + 现有链接一次取齐', JSON.stringify({ remote: page.json.remote.sessions.length, links: page.json.links.length, pinned: page.json.self.pinned }))

  // 对端老版本：linkCreate 没有 → 明确报「要 0.6.0」，不假装能接
  const oldPage = await call('GET', '/api/dsh-whaleharmony/link-page?peer=peer-b')
  assert.equal(oldPage.status, 200)
  assert.equal(oldPage.json.remote.ok, false)
  assert.match(String(oldPage.json.remote.error), /0\.6\.0/, '老对端要提示去升级')
  ok('链接页：对端不支持时给明确原因', JSON.stringify(oldPage.json.remote.error))

  // 从页面建链接：new → 对端收到 action=new；bind → 收到 action=bind 且带 session
  const madeOnRemote = await call('POST', '/api/dsh-whaleharmony/link-create', { peer: 'dead', local: BATLER, remote: 'new' })
  assert.equal(madeOnRemote.status, 200)
  const sentNew = revived.links.at(-1)
  assert.equal(sentNew.action, 'new')
  assert.equal(sentNew.fromSession, BATLER, '要告诉对端本端是哪个会话')
  assert.equal(sentNew.title, '5e551001', '没有 projcache 标题时用短码兜底')
  assert.equal(madeOnRemote.json.link.remoteHint, 'new00001', '本端记的是对端回的新会话短码')
  const boundRemote = await call('POST', '/api/dsh-whaleharmony/link-create', { peer: 'dead', local: 'session-old', remote: 'r0000002' })
  assert.equal(boundRemote.status, 200)
  const sentBind = revived.links.at(-1)
  assert.equal(sentBind.action, 'bind')
  assert.equal(sentBind.session, 'r0000002')
  assert.equal(boundRemote.json.link.remoteHint, 'r0000002')
  ok('从页面建链接：new / bind 两种语义都到对端', JSON.stringify({ new: sentNew.action, bind: sentBind.session }))

  // 删链接：只删本端这一半
  const delId = madeOnRemote.json.link.id
  const del = await call('POST', '/api/dsh-whaleharmony/link-remove', { id: delId })
  assert.equal(del.status, 200)
  assert.equal(readLinks().some((l) => l.id === delId), false, '本端那行要没了')
  const delGone = await call('POST', '/api/dsh-whaleharmony/link-remove', { id: delId })
  assert.equal(delGone.status, 404)
  ok('删链接：本端删干净，重复删 404')

  // ---------------------------------------------------------------- 0.6.2 链接路由的两个真 bug
  // ① 以前全 id 与短码直接 ===，永远配不上 → 所有消息落到 rows[0]；
  // ② falling back to rows[0] stuffed unrelated messages into the first link.
  await toolDefs.get('peer_pin').execute({ sessionId: 'session-old' })
  sched.edits.length = 0
  sched.creates.length = 0
  sched.runs.length = 0

  // 给 nas 再加一条短码是 8 位的链接（真会话 id 是 session-<8hex>-…），
  // 用**全 id** 发过去，必须命中它而不是 rows[0]（rows[0] 是 session-a1）。
  liveSessions.push({ id: 'session-b1' })
  await toolDefs.get('peer_link').execute({ action: 'create', peer: 'peer-b', localSession: 'session-b1', remoteHint: 'aaaa2222' })
  const fullIdRes = await postMessage('全 id 来话', {
    from: 'peer-b',
    fromSession: 'session-aaaa2222-0000-0000-0000-000000000002',
  })
  await wait(400)
  const fullIdAudit = deliveryRows().find((r) => r.id === fullIdRes.id)
  assert.equal(fullIdAudit?.routeSource, 'link', '有链接就该走 link')
  assert.equal(fullIdAudit?.resolvedSession, 'session-b1', '全 id 必须能命中短码链接（不能落到 rows[0]=session-a1）')
  ok('全 id 来话命中短码链接', JSON.stringify({ got: fullIdAudit?.resolvedSession }))

  // 没有匹配的链接、也没有默认链接 → 落钉住，绝不拿 rows[0] 顶替
  sched.edits.length = 0
  sched.creates.length = 0
  sched.runs.length = 0
  const orphanRes = await postMessage('没链接的来话', {
    from: 'peer-b',
    fromSession: 'session-zzzzzzzz-0000-0000-0000-000000000009',
  })
  await wait(400)
  const orphanAudit = deliveryRows().find((r) => r.id === orphanRes.id)
  assert.equal(orphanAudit?.routeSource, 'default', '没有匹配链接时 routeSource=default')
  assert.equal(orphanAudit?.resolvedSession, 'session-old', '要落钉住的会话，不能落 rows[0]')
  ok('无匹配链接 → 落钉住（不吞进第一条链接）', JSON.stringify({ got: orphanAudit?.resolvedSession }))

  console.log(
    `\nALL PASS（${passed} 项：路由 / state / presets / workspaces / settings / hello / 老工具回归 / B 块钉住与换棒 / 忙线 / 归档目标不崩 / 与 handoff 耦合 / 链跳上限提示 / 会话级上限 / 图的活数据 / 对话流水 / 跨重启去重 / originId 防回环 / 发件箱重投 / settings 锁内合并 / 任务归属 / 0.6.0 接链与链接页）`,
  )
} finally {
  for (const d of disposers.reverse()) {
    try {
      await d()
    } catch {
      /* ignore */
    }
  }
  for (const s of [proxy, a.server, b.server, revived?.server]) {
    if (!s) continue
    try {
      await new Promise((r) => s.close(r))
    } catch {
      /* ignore */
    }
  }
  await wait(50)
  fs.rmSync(TMP, { recursive: true, force: true })
}
