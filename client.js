/* dsh-whaleharmony client half (browser side, classic script, loaded by the DSH module loader).
 *
 * 两处落点：
 *   1. 设置 →「对等连接」：本端/对端状态 + 三个设置项 + 保存；
 *   2. 会话面板「环境」里一行摘要。
 *
 * 只跟同源的 /api/dsh-whaleharmony 说话（宿主在 index.js 里注册），不跨源、不引依赖。
 * 注意：这个文件不是 ESM，不能写 import/export；React 从页面模块表里 require。
 */
window.__ModuleLoader__.load({
  id: 'dsh-whaleharmony',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const API = '/api/dsh-whaleharmony'
    const POLL_MS = 10000

    const jget = async (p) => {
      const res = await fetch(API + p, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) throw new Error((data && data.error) || 'HTTP ' + res.status)
      return data
    }

    const jpost = async (p, body) => {
      const res = await fetch(API + p, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body || {}),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) throw new Error((data && data.error) || 'HTTP ' + res.status)
      return data
    }

    // 用 DSH 面板已有的 token；给不出的地方退回浏览器默认色，不另造主题。
    const CSS = `
      [data-peer-page]{display:flex;flex-direction:column;gap:14px;max-width:620px;padding:2px 2px 8px}
      [data-peer-card]{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:10px;
        background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}
      [data-peer-h]{font-size:11px;font-weight:600;letter-spacing:.04em;
        color:var(--dsw-alias-label-tertiary,#9aa0a6)}
      [data-peer-row]{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      [data-peer-name]{font-size:12px;color:var(--dsw-alias-label-primary,inherit)}
      [data-peer-machine]{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;
        word-break:break-all}
      [data-peer-label]{font-size:12px;color:var(--dsw-alias-label-secondary,#c9ccd1)}
      [data-peer-note]{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6)}
      [data-peer-badge]{font-size:11px;padding:1px 7px;border-radius:6px;
        background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.14));
        color:var(--dsw-alias-label-secondary,#c9ccd1)}
      [data-peer-field]{display:flex;flex-direction:column;gap:4px}
      [data-peer-select],[data-peer-input]{box-sizing:border-box;width:100%;padding:6px 8px;
        border-radius:8px;font:inherit;font-size:12px;
        border:1px solid var(--dsw-alias-bg-layer-3,rgba(255,255,255,.16));
        background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));color:inherit}
      [data-peer-btn]{padding:7px 12px;border-radius:8px;font:inherit;font-size:12px;cursor:pointer;
        border:1px solid var(--dsw-alias-bg-layer-3,rgba(255,255,255,.16));
        background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.14));color:inherit}
      [data-peer-btn][disabled]{opacity:.55;cursor:default}
      [data-peer-msg]{font-size:11px;padding:7px 9px;border-radius:8px;
        background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.12));
        color:var(--dsw-alias-label-tertiary,#9aa0a6)}
      [data-peer-net]{display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden;padding:10px 12px 12px}
      [data-peer-net-cols]{display:flex;gap:12px;height:100%;min-height:0}
      [data-peer-net-col]{display:flex;flex-direction:column;gap:8px;min-height:0;min-width:0}
      [data-peer-net-map]{flex:0 0 42%;overflow:auto;
        border-radius:12px;border:1px solid var(--dsw-alias-bg-layer-3,rgba(255,255,255,.08));
        background:var(--dsw-alias-bg-layer-1,rgba(10,12,18,.28));padding:8px}
      [data-peer-net-map] svg{display:block;width:100%;height:auto}
      [data-peer-panel]{display:flex;flex-direction:column;gap:6px;padding:2px 0 4px}
      [data-peer-panel] [data-peer-net-map]{flex:none;overflow:hidden;padding:6px}
      [data-peer-panel] [data-peer-net-map] svg{display:block;width:100%;height:auto}
      [data-peer-net-chat]{flex:1 1 auto;overflow:hidden;padding:2px 4px}
      [data-peer-net-side]{flex:0 0 292px;overflow:auto;padding-right:2px}
      [data-peer-net-lines]{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;
        gap:8px;padding:2px 4px 2px 2px}
      [data-peer-line]{display:flex;flex-direction:column;gap:3px;padding:7px 10px;border-radius:10px;
        background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));max-width:92%}
      [data-peer-line="user"]{align-self:flex-end;background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.18))}
      [data-peer-line="assistant"]{align-self:flex-start}
      [data-peer-line="reasoning"]{align-self:flex-start;background:transparent;padding:2px 4px 2px 10px;
        border-left:2px solid var(--dsw-alias-bg-layer-4,rgba(128,128,128,.35));max-width:96%}
      [data-peer-line="reasoning"] [data-peer-line-text]{font-size:11.5px;line-height:1.5;opacity:.62;font-style:italic}
      [data-peer-line="tool"]{align-self:flex-start;background:transparent;padding:1px 6px;opacity:.6}
      [data-peer-line-args]{font-family:ui-monospace,Consolas,monospace;font-size:10px;opacity:.75}
      [data-peer-line-who]{font-size:10px;color:var(--dsw-alias-label-tertiary,#9aa0a6)}
      [data-peer-line-text]{font-size:13px;line-height:1.55;white-space:pre-wrap;word-break:break-word}
      [data-peer-line-at]{font-size:9.5px;color:var(--dsw-alias-label-tertiary,#9aa0a6);opacity:.8}
      [data-peer-net-head]{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
      [data-peer-net-title]{font-size:13px;font-weight:600;letter-spacing:.01em}
      [data-peer-net-sky]{position:relative;border-radius:12px;overflow:hidden;
        background:radial-gradient(120% 90% at 18% 20%,rgba(96,120,180,.16),rgba(0,0,0,0) 60%),
                   radial-gradient(90% 80% at 82% 80%,rgba(120,96,170,.14),rgba(0,0,0,0) 62%),
                   var(--dsw-alias-bg-layer-1,rgba(10,12,18,.35));
        border:1px solid var(--dsw-alias-bg-layer-3,rgba(255,255,255,.08))}
      [data-peer-net-sky] svg{display:block;width:100%;height:auto}
      [data-peer-net-mini]{padding:3px 9px;font-size:11px}
      [data-peer-net-sky][data-peer-net-grabbing]{user-select:none}
      [data-peer-net-legend]{display:flex;gap:14px;flex-wrap:wrap;font-size:11px;
        color:var(--dsw-alias-label-tertiary,#9aa0a6)}
      [data-peer-net-chip]{display:inline-flex;align-items:center;gap:5px}
      [data-peer-net-dot]{width:7px;height:7px;border-radius:50%;background:currentColor;opacity:.75}
      [data-peer-net-hop]{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      [data-peer-net-num]{width:64px;padding:5px 8px;border-radius:8px;font:inherit;font-size:12px;
        border:1px solid var(--dsw-alias-bg-layer-3,rgba(255,255,255,.16));
        background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));color:inherit}
      [data-peer-link]{display:flex;flex-direction:column;gap:12px;height:100%;min-height:0;overflow:auto;
        padding:14px 16px 16px;max-width:900px}
      [data-peer-link-head]{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
      [data-peer-link-title]{font-size:14px;font-weight:600}
      [data-peer-link-cols]{display:flex;gap:12px;align-items:stretch;min-height:0}
      [data-peer-link-col]{flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:7px;padding:10px;border-radius:10px;
        background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));
        border:1px solid var(--dsw-alias-bg-layer-3,rgba(255,255,255,.08))}
      [data-peer-link-item]{display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:8px;cursor:pointer;
        border:1px solid transparent;background:var(--dsw-alias-bg-layer-1,rgba(10,12,18,.2));min-width:0}
      [data-peer-link-item="on"]{border-color:var(--dsw-alias-brand-default,#79c0ff);
        background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.16))}
      [data-peer-link-item="off"]{opacity:.55}
      [data-peer-link-item-text]{display:flex;flex-direction:column;gap:1px;min-width:0}
      [data-peer-link-item-title]{font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      [data-peer-link-item-sub]{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#9aa0a6);
        overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      [data-peer-link-row]{display:flex;align-items:center;gap:8px;padding:6px 9px;border-radius:8px;font-size:12px;
        background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}
      [data-peer-link-arrow]{opacity:.6}
      [data-peer-link-badge]{font-size:10.5px;padding:1px 6px;border-radius:6px;
        background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.14));
        color:var(--dsw-alias-label-secondary,#c9ccd1)}
      [data-chorus-page]{display:flex;flex-direction:column;gap:14px;height:100%;min-height:0;overflow:auto;padding:14px 16px 16px}
      [data-chorus-head],[data-chorus-actions]{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
      [data-chorus-title]{font-size:15px;font-weight:600}
      [data-chorus-grid]{display:grid;grid-template-columns:minmax(220px,.8fr) minmax(320px,1.2fr);gap:12px;min-height:0}
      [data-chorus-card]{display:flex;flex-direction:column;gap:9px;padding:12px;border-radius:10px;
        background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));
        border:1px solid var(--dsw-alias-bg-layer-3,rgba(255,255,255,.08))}
      [data-chorus-group],[data-chorus-member]{display:flex;align-items:center;justify-content:space-between;gap:8px;
        padding:8px 9px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,rgba(10,12,18,.2))}
      [data-chorus-group][data-selected]{outline:1px solid var(--dsw-alias-brand-default,#79c0ff)}
      [data-chorus-group-name]{font-size:12px;font-weight:600}
      [data-chorus-members]{display:flex;flex-direction:column;gap:6px;max-height:360px;overflow:auto}
      [data-chorus-member]{justify-content:flex-start;font-size:12px}
      [data-chorus-member] input{accent-color:var(--dsw-alias-brand-default,#79c0ff)}
      [data-chorus-status]{margin-left:auto;font-size:10px;color:var(--dsw-alias-label-tertiary,#9aa0a6)}
      [data-chorus-status="busy"]{color:var(--dsw-alias-brand-default,#79c0ff)}
      [data-chorus-status="offline"],[data-chorus-status="missing"]{color:#e08b79}
      @media(max-width:700px){[data-chorus-grid]{grid-template-columns:1fr}}
    `

    /** 空值统一写成「—」，面板里不留空白 */
    const text = (v) => (v == null || v === '' ? '—' : String(v))
    const pct = (v) => (typeof v === 'number' && Number.isFinite(v) ? v + '%' : '—')
    // 只留能认出是哪个会话的长度：session-00000001
    const shortSession = (v) => {
      if (!v) return '—'
      const s = String(v)
      const core = s.startsWith('session-') ? s.slice(8) : s
      return (s.startsWith('session-') ? 'session-' : '') + core.slice(0, 8)
    }
    const shortId = shortSession
    // 协议里的会话码是**裸的 8 位**（不带 session- 前缀），面板显示才带前缀
    const bareShort = (v) => {
      const s = String(v || '')
      return (s.startsWith('session-') ? s.slice(8) : s).slice(0, 8)
    }

    // 面板显示用的预设名：列表里给不出的（比如创造模式的 cordis）至少别只显示一个生 id。
    const PRESET_LABELS = { cordis: '创造模式', standard: '标准', 'dsh-maintain': 'DSH 维护' }

    /** 发起方/拉起方统一的一行：名称|版本|session|端口：xxx */
    const machineLine = (x) =>
      [
        text(x && x.name),
        'v' + text(x && x.version),
        shortSession(x && x.session),
        '端口：' + text(x && x.port),
      ].join('|')

    /** 每 10 秒拉一次 /state；卸载时清掉定时器（切走设置页不能在卸载的组件上 setState）。 */
    function useStatePoll() {
      const [st, setSt] = React.useState(null)
      const [err, setErr] = React.useState('')
      React.useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const d = await jget('/state')
            if (!alive) return
            setSt(d)
            setErr('')
          } catch (e) {
            if (alive) setErr(String((e && e.message) || e))
          }
        }
        tick()
        const t = setInterval(tick, POLL_MS)
        return () => {
          alive = false
          clearInterval(t)
        }
      }, [])
      return [st, err]
    }

    /** 设置 →「对等连接」整页 */
    function Panel() {
      const [st, stateErr] = useStatePoll()
      const [presets, setPresets] = React.useState([])
      const [workspaces, setWorkspaces] = React.useState([])
      const [form, setForm] = React.useState({
        spawnPreset: '',
        spawnReadBoot: true,
        defaultWorkspace: '',
      })
      const [ready, setReady] = React.useState(false)
      const [msg, setMsg] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      // 两个下拉的选项：进页面拉一次就够
      React.useEffect(() => {
        let alive = true
        ;(async () => {
          try {
            const p = await jget('/presets')
            if (alive) setPresets(Array.isArray(p && p.items) ? p.items : [])
          } catch {
            if (alive) setPresets([])
          }
          try {
            const w = await jget('/workspaces')
            if (alive) setWorkspaces(Array.isArray(w && w.items) ? w.items : [])
          } catch {
            if (alive) setWorkspaces([])
          }
        })()
        return () => {
          alive = false
        }
      }, [])

      // 表单初值只在第一次拿到 settings 时填一次；之后 10 秒的轮询不再覆盖用户改到一半的值
      React.useEffect(() => {
        if (ready || !st || !st.settings) return
        const s = st.settings
        setForm({
          spawnPreset: typeof s.spawnPreset === 'string' ? s.spawnPreset : '',
          spawnReadBoot: s.spawnReadBoot !== false,
          defaultWorkspace: typeof s.defaultWorkspace === 'string' ? s.defaultWorkspace : '',
        })
        setReady(true)
      }, [st, ready])

      const save = async () => {
        setBusy(true)
        setMsg('')
        try {
          const r = await jpost('/settings', {
            spawnPreset: form.spawnPreset,
            spawnReadBoot: !!form.spawnReadBoot,
            defaultWorkspace: String(form.defaultWorkspace || '').trim(),
          })
          if (r && r.settings) {
            setForm({
              spawnPreset: typeof r.settings.spawnPreset === 'string' ? r.settings.spawnPreset : '',
              spawnReadBoot: r.settings.spawnReadBoot !== false,
              defaultWorkspace:
                typeof r.settings.defaultWorkspace === 'string' ? r.settings.defaultWorkspace : '',
            })
          }
          setMsg('已保存，下一次拉起生效')
        } catch (e) {
          setMsg('保存失败：' + String((e && e.message) || e))
        } finally {
          setBusy(false)
        }
      }

      const self = (st && st.self) || null
      const peers = st && Array.isArray(st.peers) ? st.peers : []
      const handoff = st && st.lastHandoff ? st.lastHandoff : null

      const pinned = self && self.pinnedSession ? String(self.pinnedSession) : ''
      const pinnedPct = self && self.pinnedPressure ? self.pinnedPressure.percent : null
      const pinnedLabel = pinned ? shortSession(pinned) + ' · 压力 ' + pct(pinnedPct) : '未钉'

      let handoffLabel = '无'
      if (handoff && typeof handoff === 'object') {
        const parts = []
        if (handoff.at) parts.push(String(handoff.at))
        if (handoff.fromSession) parts.push('旧 ' + shortId(handoff.fromSession))
        if (handoff.toSession) parts.push('新 ' + shortId(handoff.toSession))
        if (handoff.peer) parts.push('对端 ' + String(handoff.peer) + (handoff.peerSession ? ' ' + shortId(handoff.peerSession) : ''))
        if (handoff.why) parts.push(String(handoff.why))
        handoffLabel = parts.length ? parts.join(' · ') : '有（没写细节）'
      }

      // 下拉选项：当前值不在列表里（预设被删/手填的路径）也要能显示出来，不能静默变成空
      const presetOptions = presets.slice()
      if (form.spawnPreset && !presetOptions.some((o) => o.id === form.spawnPreset)) {
        const known = PRESET_LABELS[form.spawnPreset]
        presetOptions.push({
          id: form.spawnPreset,
          label: known ? known + '（' + form.spawnPreset + '）' : form.spawnPreset + '（不在列表里）',
        })
      }
      const wsOptions = workspaces.slice()
      if (form.defaultWorkspace && !wsOptions.some((o) => o.path === form.defaultWorkspace)) {
        wsOptions.push({ path: form.defaultWorkspace, title: form.defaultWorkspace + '（手填）' })
      }

      return h(
        'div',
        { 'data-peer-page': '' },

        // ---- 状态
        h(
          'div',
          { 'data-peer-card': '' },
          h('div', { 'data-peer-h': '' }, '本端'),
          self
            ? h(
                'div',
                { 'data-peer-row': '' },
                h(
                  'span',
                  { 'data-peer-name': '', 'data-peer-machine': '' },
                  machineLine({
                    name: self.name,
                    port: self.port,
                    version: self.version,
                    started: self.started,
                    session: self.pinnedSession || '未钉',
                  }),
                ),
              )
            : h('div', { 'data-peer-note': '' }, stateErr ? '读不到状态：' + stateErr : '读取中…'),
          h('div', { 'data-peer-note': '' }, '钉住的会话：' + pinnedLabel),
          h('div', { 'data-peer-note': '' }, '最近一次交接：' + handoffLabel),
          stateErr && st
            ? h('div', { 'data-peer-msg': '' }, '状态刷新失败：' + stateErr + '（显示的是上一次的数据）')
            : null,
        ),

        // ---- 对端
        h(
          'div',
          { 'data-peer-card': '' },
          h('div', { 'data-peer-h': '' }, '对端'),
          peers.length
            ? peers.map((p) =>
                h(
                  'div',
                  { key: String(p.name) + '|' + String(p.url || ''), 'data-peer-row': '' },
                  h('span', { 'data-peer-badge': '' }, p.online ? '在线' : '离线'),
                  h(
                    'span',
                    { 'data-peer-name': '', 'data-peer-machine': '' },
                    machineLine({
                      name: p.remoteName || p.name,
                      port: p.remotePort || (p.url ? String(p.url).replace(/^https?:\/\//, '').split(':')[1] : ''),
                      version: p.remoteVersion,
                      started: p.remoteStarted,
                      session: p.remotePinned || '未钉',
                    }),
                  ),
                  p.online ? h('span', { 'data-peer-note': '' }, text(p.rttMs) + ' ms') : null,
                  h('span', { 'data-peer-note': '' }, '会话 ' + text(p.remoteSessions)),
                  p.error ? h('span', { 'data-peer-note': '', title: String(p.error) }, '· ' + p.error) : null,
                ),
              )
            : h('div', { 'data-peer-note': '' }, '还没有配置对端'),
        ),

        // ---- 设置
        h(
          'div',
          { 'data-peer-card': '' },
          h('div', { 'data-peer-h': '' }, '拉起新会话时用什么'),

          h(
            'label',
            { 'data-peer-field': '' },
            h('span', { 'data-peer-label': '' }, 'Agent 预设'),
            h(
              'select',
              {
                'data-peer-select': '',
                value: form.spawnPreset,
                onChange: (e) => setForm({ ...form, spawnPreset: e.target.value }),
              },
              [h('option', { key: '__current', value: '' }, '跟当前会话')].concat(
                presetOptions.map((o) => h('option', { key: o.id, value: o.id }, o.label)),
              ),
            ),
          ),

          h(
            'label',
            { 'data-peer-field': '' },
            h('span', { 'data-peer-label': '' }, '默认工作区'),
            h(
              'select',
              {
                'data-peer-select': '',
                value: form.defaultWorkspace,
                onChange: (e) => setForm({ ...form, defaultWorkspace: e.target.value }),
              },
              [h('option', { key: '__none', value: '' }, '（不指定，沿用当前配置）')].concat(
                wsOptions.map((o) => h('option', { key: o.path, value: o.path }, o.title)),
              ),
            ),
            h('input', {
              'data-peer-input': '',
              type: 'text',
              placeholder: '也可以直接填绝对路径',
              value: form.defaultWorkspace,
              onChange: (e) => setForm({ ...form, defaultWorkspace: e.target.value }),
            }),
            h('span', { 'data-peer-note': '' }, '留空 = 不指定；只能选存在的目录，否则保存会被拒。'),
          ),

          h(
            'label',
            { 'data-peer-row': '' },
            h('input', {
              type: 'checkbox',
              checked: !!form.spawnReadBoot,
              onChange: (e) => setForm({ ...form, spawnReadBoot: e.target.checked }),
            }),
            h('span', { 'data-peer-label': '' }, '拉起后先读 BOOT.md'),
            h('span', { 'data-peer-note': '' }, '（默认开；关掉就是 DSH 默认助手）'),
          ),

          h(
            'div',
            { 'data-peer-row': '' },
            h(
              'button',
              { 'data-peer-btn': '', disabled: busy || !ready, onClick: save },
              busy ? '保存中…' : '保存',
            ),
          ),
          msg ? h('div', { 'data-peer-msg': '' }, msg) : null,
          h(
            'div',
            { 'data-peer-note': '' },
            '保存后写进 ~/.dsh/storages/dsh-peer/settings.json：这页和 peer_set_defaults 改的是同一份。',
          ),
        ),
      )
    }

    /** 会话面板「环境」里的一行：对等连接摘要 */
    function EnvironmentRow(props) {
      const [st, setSt] = React.useState(null)
      const sessionId = props && props.sessionId

      React.useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const d = await jget('/state')
            if (alive) setSt(d)
          } catch {
            /* 静默：这一行不该因为宿主没起来就报错，拿不到就显示「—」 */
          }
        }
        tick()
        const t = setInterval(tick, POLL_MS)
        return () => {
          alive = false
          clearInterval(t)
        }
      }, [sessionId])

      let summary = '—'
      if (st && st.self) {
        const rows = Array.isArray(st.peers) ? st.peers : []
        const online = rows.filter((p) => p && p.online)
        if (!rows.length) {
          summary = '对等连接：未配置对端'
        } else if (!online.length) {
          summary = '对等连接：离线'
        } else {
          const names = online.map((p) => p.remoteName || p.name).filter(Boolean)
          const head = names[0] || '对端'
          summary =
            '对等连接：' +
            head +
            (names.length > 1 ? ' 等 ' + names.length + ' 端' : '') +
            ' 在线 · ' +
            text(st.self.port)
        }
      }

      return h(
        'div',
        { 'data-session-panel-row': '' },
        h(
          'span',
          { 'data-row-part': 'body' },
          h('span', { 'data-row-part': 'icon', 'aria-hidden': 'true' }, '⇄'),
          h('span', { 'data-row-part': 'content' }, summary),
        ),
      )
    }

    // ------------------------------------------------------------------ P2P-Net（0.4.11）
    /**
     * 对话区上方的一个 View：把「正在生效的 peer 组」画成星图。
     *   大星芒 = 客户端（一台跑 DSH 的机器：本端 + 每个对端）
     *   小星芒 = 对话（被钉住、正在接 peer 消息的那个会话）
     * 当前会话在组里时，可以只给这一格改回跳上限（写 settings.hopLimits）。
     */
    function P2PNet(props) {
      const sessionId = props && props.sessionId ? String(props.sessionId) : ''
      const [st, setSt] = React.useState(null)
      const [err, setErr] = React.useState('')
      const [hop, setHop] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [tick, setTick] = React.useState(0)
      const [hover, setHover] = React.useState(null)

      React.useEffect(() => {
        let alive = true
        const pull = async () => {
          try {
            const d = await jget('/state')
            if (!alive) return
            setSt(d)
            setErr('')
          } catch (e) {
            if (alive) setErr(String((e && e.message) || e))
          }
        }
        pull()
        const t = setInterval(pull, 2500)
        return () => {
          alive = false
          clearInterval(t)
        }
      }, [])

      React.useEffect(() => {
        const t = setInterval(() => setTick((n) => n + 1), 60)
        return () => clearInterval(t)
      }, [])

      const self = (st && st.self) || null
      const peers = st && Array.isArray(st.peers) ? st.peers : []
      const limits = (st && st.hopLimits) || {}
      const limitKey = JSON.stringify(limits)
      const ownLimit = sessionId ? limits[sessionId] : undefined
      const defHop = self && Number(self.maxHop) ? Number(self.maxHop) : null
      const pinnedId = self && self.pinnedSession ? String(self.pinnedSession) : ''
      const busy = new Set((st && Array.isArray(st.busySessions) ? st.busySessions : []).map(String))
      const deliveries = st && Array.isArray(st.recentDeliveries) ? st.recentDeliveries : []

      React.useEffect(() => {
        setHop(ownLimit == null ? '' : String(ownLimit))
        setMsg('')
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [sessionId, limitKey])

      const inGroup = !!(sessionId && pinnedId && sessionId === pinnedId)

      const saveHop = async (value) => {
        if (!sessionId || !inGroup) return
        setSaving(true)
        setMsg('')
        try {
          const r = await jpost('/hop-limit', { sessionId, maxHop: value })
          setSt((prev) =>
            prev
              ? {
                  ...prev,
                  hopLimits: r.hopLimits || {},
                  self: prev.self ? { ...prev.self, hopLimit: r.effective } : prev.self,
                }
              : prev,
          )
          setHop(value == null ? '' : String(value))
          setMsg(value == null ? '已恢复默认（' + r.effective + ' 跳）' : '已保存：' + r.effective + ' 跳')
        } catch (e) {
          setMsg('保存失败：' + String((e && e.message) || e))
        } finally {
          setSaving(false)
        }
      }

      const submit = () => {
        const n = Number(String(hop).trim())
        if (!Number.isFinite(n) || Math.floor(n) !== n || n < 1 || n > 20) {
          setMsg('只能是 1–20 的整数')
          return
        }
        saveHop(n)
      }

      // ---- 窄栏里的平面图：VW 300，跟着面板宽度缩
      const VW = 300
      const VH = 92 + 76 * Math.max(1, peers.length)
      const DEPTH = { x: 6, y: -6 }
      const selfAt = { x: 46, y: 52 }

      const clients = []
      if (self) {
        clients.push({
          key: 'self',
          dialName: String(self.name || '本端'),
          isSelf: true,
          online: true,
          version: self.version,
          count: Math.max(1, Number(self.sessions) || 1),
          pinned: pinnedId || null,
        })
      }
      peers.forEach((p, i) => {
        clients.push({
          key: 'peer-' + i,
          dialName: String(p.name || p.remoteName || '对端'),
          label: String(p.remoteName || p.name || '对端'),
          isSelf: false,
          online: !!p.online,
          version: p.remoteVersion,
          count: Math.max(1, Number(p.remoteSessions) || 1),
          pinned: p.remotePinned ? String(p.remotePinned) : null,
        })
      })

      const placed = clients.map((c, i) => ({ c, at: c.isSelf ? selfAt : { x: selfAt.x, y: selfAt.y + 76 * i } }))
      const shapeOf = (c, at) => {
        const n = Math.max(1, Math.min(8, c.count))
        const R = n === 1 ? 0 : 7 + n * 2
        const pts = []
        for (let k = 0; k < n; k += 1) {
          const a = -Math.PI / 2 + (k * Math.PI * 2) / n
          pts.push({ x: at.x + Math.cos(a) * R, y: at.y + Math.sin(a) * R, k })
        }
        return { n, R, pts }
      }
      const shapes = placed.map((p) => ({ ...p, sh: shapeOf(p.c, p.at) }))
      const selfShape = shapes.find((s) => s.c.isSelf) || null

      const GROUP_COLORS = ['#79c0ff', '#c792ea', '#ffd479', '#7fd7b0', '#ff9aa2']
      const groups = shapes
        .filter((s) => !s.c.isSelf)
        .map((s, i) => ({
          key: 'g' + i,
          peerName: s.c.label,
          dialName: s.c.dialName,
          local: pinnedId || null,
          remote: s.c.pinned,
          online: s.c.online,
          color: GROUP_COLORS[i % GROUP_COLORS.length],
          sh: s.sh,
        }))

      const blink = 0.45 + 0.55 * Math.abs(Math.sin(tick * 0.11))
      const nowMs = Date.now()
      const marks = []
      const node = (x, y, r, attrs) => h('circle', { cx: x, cy: y, r, ...attrs })

      groups.forEach((g) => {
        if (!g.local || !g.remote) return
        const a = selfShape ? selfShape.sh.pts[0] : null
        const b = g.sh.pts[0]
        if (!a || !b) return
        marks.push(
          h('line', {
            key: g.key + '-line',
            x1: a.x,
            y1: a.y,
            x2: b.x,
            y2: b.y,
            stroke: g.color,
            strokeOpacity: g.online ? 0.55 : 0.22,
            strokeWidth: 1.5,
          }),
        )
        const hits = deliveries
          .filter((d) => d && (d.peer === g.dialName || d.peer === g.peerName))
          .map((d) => ({ d, age: nowMs - (Date.parse(d.at) || 0) }))
          .filter((x) => x.age >= 0)
          .sort((x, y) => x.age - y.age)
        const latest = hits[0]
        if (latest && latest.age < 1500) {
          const p = Math.min(1, latest.age / 1200)
          const x = a.x + (b.x - a.x) * p
          const y = a.y + (b.y - a.y) * p
          const dotColor = latest.d.ok === false ? '#ff8a8a' : g.color
          marks.push(
            node(x, y, 5.5, { key: g.key + '-glow', fill: dotColor, fillOpacity: 0.25 }),
            node(x, y, 2.4, { key: g.key + '-dot', fill: dotColor, fillOpacity: 0.95 }),
          )
        }
      })

      shapes.forEach((s) => {
        const c = s.c
        const tone = c.isSelf ? '#7fd7b0' : c.online ? '#9fd3ff' : '#8b93a1'
        const { n, pts } = s.sh
        const k = s.c.key
        const dx = DEPTH.x
        const dy = DEPTH.y

        if (n >= 3) {
          const back = pts.map((p, i) => (i ? 'L ' : 'M ') + (p.x + dx) + ' ' + (p.y + dy)).join(' ') + ' Z'
          const front = pts.map((p, i) => (i ? 'L ' : 'M ') + p.x + ' ' + p.y).join(' ') + ' Z'
          marks.push(
            h('path', { key: k + '-back', d: back, fill: tone, fillOpacity: 0.05, stroke: tone, strokeOpacity: 0.2, strokeWidth: 1 }),
            h('path', { key: k + '-front', d: front, fill: tone, fillOpacity: 0.07, stroke: tone, strokeOpacity: c.online ? 0.6 : 0.25, strokeWidth: 1.1 }),
          )
          const last = pts[pts.length - 1]
          marks.push(
            h('line', { key: k + '-d1', x1: pts[0].x, y1: pts[0].y, x2: pts[0].x + dx, y2: pts[0].y + dy, stroke: tone, strokeOpacity: 0.3, strokeWidth: 1 }),
            h('line', { key: k + '-d2', x1: last.x, y1: last.y, x2: last.x + dx, y2: last.y + dy, stroke: tone, strokeOpacity: 0.3, strokeWidth: 1 }),
          )
        } else if (n === 2) {
          marks.push(
            h('line', { key: k + '-seg', x1: pts[0].x, y1: pts[0].y, x2: pts[1].x, y2: pts[1].y, stroke: tone, strokeOpacity: 0.5, strokeWidth: 1.1 }),
          )
        }

        pts.forEach((p) => {
          const isGroupVertex = p.k === 0 && !!c.pinned
          const hot = hover === k + ':' + p.k
          const thinking = isGroupVertex && c.pinned ? busy.has(String(c.pinned)) : false
          const r = isGroupVertex ? 3.6 : 2.1
          marks.push(
            node(p.x, p.y, r, {
              key: k + '-v' + p.k,
              fill: tone,
              fillOpacity: isGroupVertex ? 0.95 * (thinking ? blink : 1) : 0.8,
              onPointerEnter: () => setHover(k + ':' + p.k),
              onPointerLeave: () => setHover((cur) => (cur === k + ':' + p.k ? null : cur)),
            }),
            node(p.x + dx, p.y + dy, Math.max(1, r * 0.7), { key: k + '-vb' + p.k, fill: tone, fillOpacity: 0.14 }),
          )
          if (isGroupVertex && thinking) {
            marks.push(
              node(p.x, p.y, r + 3.4, { key: k + '-pulse' + p.k, fill: 'none', stroke: tone, strokeWidth: 1.1, strokeOpacity: 0.7 * blink }),
            )
          }
          if (hot && isGroupVertex) {
            marks.push(
              h('text', { key: k + '-tip', x: p.x, y: p.y - r - 5, textAnchor: 'middle', fontSize: 9, fill: 'currentColor', fillOpacity: 0.85 }, shortSession(c.pinned || '')),
            )
          }
        })

        const textX = s.at.x + 84
        marks.push(
          h('line', {
            key: k + '-lead',
            x1: s.at.x + 38,
            y1: s.at.y,
            x2: s.at.x + 78,
            y2: s.at.y,
            stroke: 'currentColor',
            strokeOpacity: 0.28,
            strokeWidth: 1,
            strokeDasharray: '1 4',
            strokeLinecap: 'round',
          }),
          h('text', { key: k + '-name', x: textX, y: s.at.y - 2, fontSize: 11, fill: 'currentColor', fillOpacity: 0.9 }, c.isSelf ? c.dialName + '（本端）' : c.dialName),
          h(
            'text',
            { key: k + '-status', x: textX, y: s.at.y + 11, fontSize: 9, fill: 'currentColor', fillOpacity: 0.45 },
            (c.online ? '在线' : '离线') + ' · ' + n + ' 会话' + (c.version ? ' · v' + c.version : ''),
          ),
        )
      })

      const noGroup = !self || (!pinnedId && !peers.some((p) => p && p.remotePinned))
      const thinkingNow = busy.has(String(sessionId))

      return h(
        'div',
        { 'data-peer-panel': '' },
        h(
          'div',
          { 'data-peer-net-map': '' },
          h(
            'svg',
            { viewBox: '0 0 ' + VW + ' ' + VH, role: 'img', 'aria-label': 'peer 组' },
            marks,
          ),
        ),
        noGroup ? h('div', { 'data-peer-note': '' }, '现在还没有生效中的组。') : null,
        h(
          'div',
          { 'data-peer-note': '' },
          (sessionId ? shortSession(sessionId) : '—') +
            ' · 压力 ' +
            (self && self.pinnedPressure && self.pinnedPressure.percent != null ? self.pinnedPressure.percent + '%' : '—') +
            ' · ' +
            (thinkingNow ? '正在思考' : inGroup ? '在组里（空转）' : '不在组里'),
        ),
        inGroup
          ? h(
              'div',
              { 'data-peer-net-hop': '' },
              h('span', { 'data-peer-label': '' }, '回跳上限'),
              h('input', {
                'data-peer-net-num': '',
                type: 'number',
                min: 1,
                max: 20,
                value: hop,
                placeholder: defHop == null ? '2' : String(defHop),
                disabled: saving,
                onChange: (e) => setHop(e.target.value),
              }),
              h('button', { 'data-peer-btn': '', disabled: saving, onClick: submit }, saving ? '…' : '保存'),
              ownLimit == null ? null : h('button', { 'data-peer-btn': '', disabled: saving, onClick: () => saveHop(null) }, '默认'),
            )
          : h('div', { 'data-peer-note': '' }, '回跳上限只对本端钉住的那一格生效（现在是 ' + (pinnedId ? shortSession(pinnedId) : '未钉') + '）。'),
        msg ? h('div', { 'data-peer-msg': '' }, msg) : null,
        peers.length
          ? h(
              'div',
              { 'data-peer-rows': '' },
              peers.map((p, i) =>
                h(
                  'div',
                  { key: 'p' + i, 'data-peer-row': '' },
                  h('span', { 'data-peer-badge': '' }, p.online ? '在线' : '离线'),
                  h('span', { 'data-peer-label': '' }, String(p.remoteName || p.name || '对端')),
                  h('span', { 'data-peer-note': '' }, p.remoteVersion ? 'v' + p.remoteVersion : '—'),
                ),
              ),
            )
          : null,
        err ? h('div', { 'data-peer-note': '' }, '状态读不到：' + err) : null,
      )
    }
    // ------------------------------------------------------------------ 链接整页（0.6.0）
    /** 左侧入口的图标：两节扣在一起的链环。 */
    function LinkIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 16
      const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M6.4 9.6a2.6 2.6 0 0 0 3.7 0l1.9-1.9a2.6 2.6 0 1 0-3.7-3.7l-.9.9', ...stroke }),
        h('path', { d: 'M9.6 6.4a2.6 2.6 0 0 0-3.7 0L4 8.3a2.6 2.6 0 1 0 3.7 3.7l.9-.9', ...stroke }),
      )
    }

    function ChorusIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 16
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' },
        h('circle', { cx: 8, cy: 3, r: 1.6, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 }),
        h('circle', { cx: 3, cy: 12, r: 1.6, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 }),
        h('circle', { cx: 13, cy: 12, r: 1.6, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 }),
        h('path', { d: 'M7.2 4.5 3.8 10.5M8.8 4.5l3.4 6M4.7 12h6.6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 }),
      )
    }

    function ChorusPage() {
      const [data, setData] = React.useState(null)
      const [selectedId, setSelectedId] = React.useState('')
      const [groupId, setGroupId] = React.useState('')
      const [name, setName] = React.useState('')
      const [members, setMembers] = React.useState([])
      const [busy, setBusy] = React.useState(false)
      const [message, setMessage] = React.useState('')
      const [error, setError] = React.useState('')

      const load = React.useCallback(async () => {
        try {
          const next = await jget('/chorus')
          setData(next)
          setError('')
          return next
        } catch (e) {
          setError(String((e && e.message) || e))
          return null
        }
      }, [])

      React.useEffect(() => {
        void load()
        const timer = setInterval(() => void load(), POLL_MS)
        return () => clearInterval(timer)
      }, [load])

      const groups = data && Array.isArray(data.groups) ? data.groups : []
      const selectedGroup = groups.find((group) => group.id === selectedId) || null
      const options = [
        ...((data && data.local) || []).map((session) => ({ ...session, key: 'local::' + session.id, peer: '' })),
        ...((data && data.peers) || []).flatMap((peer) =>
          (peer.sessions || []).map((session) => ({
            ...session,
            kind: 'peer',
            peer: peer.name,
            key: 'peer:' + peer.name + ':' + session.id,
            status: session.busy ? 'busy' : 'idle',
            unavailable: !peer.directed,
          })),
        ),
      ]
      const choiceOptions = [
        ...options,
        ...(selectedGroup
          ? selectedGroup.members
              .filter((member) => !options.some((option) => option.key === `${member.kind}:${member.peer || ''}:${member.sessionId}`))
              .map((member) => ({
                ...member,
                id: member.sessionId,
                key: `${member.kind}:${member.peer || ''}:${member.sessionId}`,
                unavailable: false,
              }))
          : []),
      ]

      const openGroup = (group) => {
        setSelectedId(group ? group.id : '')
        setGroupId(group ? group.id : '')
        setName(group ? group.name : '')
        setMembers(
          group
            ? group.members.map((member) => `${member.kind}:${member.peer || ''}:${member.sessionId}`)
            : [],
        )
        setMessage('')
      }

      const toggleMember = (key) =>
        setMembers((current) => (current.includes(key) ? current.filter((value) => value !== key) : [...current, key]))

      const save = async () => {
        const chosen = members
          .map((key) => options.find((option) => `${option.kind}:${option.peer || ''}:${option.id}` === key) ||
            selectedGroup?.members.find((member) => `${member.kind}:${member.peer || ''}:${member.sessionId}` === key))
          .filter(Boolean)
        setBusy(true)
        setError('')
        setMessage('')
        try {
          const result = await jpost('/chorus/groups', {
            action: selectedId ? 'update' : 'create',
            ...(!selectedId && groupId.trim() ? { groupId: groupId.trim() } : {}),
            ...(selectedId ? { groupId: selectedId } : {}),
            name,
            members: chosen.map((member) => ({
              kind: member.kind,
              ...(member.kind === 'peer' ? { peer: member.peer } : {}),
              sessionId: member.sessionId || member.id,
            })),
          })
          setSelectedId(result.group.id)
          setGroupId(result.group.id)
          setMessage('Group saved.')
          await load()
        } catch (e) {
          setError(String((e && e.message) || e))
        } finally {
          setBusy(false)
        }
      }

      const remove = async () => {
        if (!selectedId) return
        setBusy(true)
        setError('')
        try {
          await jpost('/chorus/groups', { action: 'delete', groupId: selectedId })
          openGroup(null)
          setMessage('Group deleted.')
          await load()
        } catch (e) {
          setError(String((e && e.message) || e))
        } finally {
          setBusy(false)
        }
      }

      const statusLabel = (status) => ({ idle: 'Ready', busy: 'Working', offline: 'Offline', missing: 'Unavailable' }[status] || status)

      return h(
        'div',
        { 'data-chorus-page': '' },
        h(
          'div',
          { 'data-chorus-head': '' },
          h('span', { 'data-chorus-title': '' }, 'Chorus'),
          h('button', { 'data-peer-btn': '', disabled: busy, onClick: () => void load() }, 'Refresh'),
          h('span', { 'data-peer-note': '' }, 'Session groups and live status across this host and connected peers.'),
        ),
        error ? h('div', { 'data-peer-msg': '' }, error) : null,
        h(
          'div',
          { 'data-chorus-grid': '' },
          h(
            'section',
            { 'data-chorus-card': '' },
            h('span', { 'data-peer-h': '' }, `GROUPS (${groups.length})`),
            groups.length
              ? groups.map((group) =>
                  h(
                    'button',
                    {
                      key: group.id,
                      type: 'button',
                      'data-chorus-group': '',
                      'data-selected': selectedId === group.id ? '' : undefined,
                      onClick: () => openGroup(group),
                    },
                    h('span', { 'data-chorus-group-name': '' }, group.name),
                    h('span', { 'data-peer-note': '' }, `${group.members.length} sessions`),
                  ),
                )
              : h('div', { 'data-peer-note': '' }, 'No groups yet. Create one by selecting at least two sessions.'),
            h('button', { 'data-peer-btn': '', disabled: busy, onClick: () => openGroup(null) }, '＋ New group'),
            h('span', { 'data-peer-note': '' }, 'Group ID: ' + (selectedGroup ? selectedGroup.id : 'created when saved')),
          ),
          h(
            'section',
            { 'data-chorus-card': '' },
            h('span', { 'data-peer-h': '' }, selectedId ? 'EDIT GROUP' : 'CREATE GROUP'),
            h('input', {
              'data-peer-input': '',
              value: name,
              maxLength: 64,
              placeholder: 'Group name',
              disabled: busy,
              onChange: (event) => setName(event.target.value),
            }),
            h('input', {
              'data-peer-input': '',
              value: groupId,
              maxLength: 128,
              placeholder: selectedId ? 'Group ID' : 'Shared group ID (optional)',
              disabled: busy || Boolean(selectedId),
              onChange: (event) => setGroupId(event.target.value),
            }),
            h('span', { 'data-peer-h': '' }, 'CHOOSE MEMBERS'),
            h(
              'div',
              { 'data-chorus-members': '' },
              choiceOptions.map((option) => {
                const key = `${option.kind}:${option.peer || ''}:${option.id}`
                const label = option.kind === 'peer' ? `${option.peer} · ${option.title || option.short}` : option.title || option.short
                return h(
                  'label',
                  { key, 'data-chorus-member': '' },
                  h('input', {
                    type: 'checkbox',
                    checked: members.includes(key),
                    disabled: busy || option.unavailable,
                    onChange: () => toggleMember(key),
                  }),
                  h('span', null, label),
                  h('span', { 'data-chorus-status': option.status }, statusLabel(option.status)),
                )
              }),
            ),
            h(
              'div',
              { 'data-chorus-actions': '' },
              h('button', { 'data-peer-btn': '', disabled: busy || !name.trim() || members.length < 2, onClick: () => void save() }, busy ? 'Saving…' : 'Save group'),
              selectedId ? h('button', { 'data-peer-btn': '', disabled: busy, onClick: () => void remove() }, 'Delete') : null,
            ),
            h('span', { 'data-peer-note': '' }, 'Use peer_broadcast with this group ID from a member session to message every other member. Local sends require localEnabled: true.'),
            message ? h('div', { 'data-peer-msg': '' }, message) : null,
          ),
        ),
        groups.map((group) =>
          h(
            'section',
            { key: 'status-' + group.id, 'data-chorus-card': '' },
            h('span', { 'data-peer-h': '' }, `${group.name} · SESSION STATUS`),
            group.members.map((member) =>
              h(
                'div',
                { key: `${member.kind}:${member.peer || ''}:${member.sessionId}`, 'data-chorus-member': '' },
                h('span', null, `${member.kind === 'peer' ? member.peer + ' · ' : ''}${member.title}`),
                h('span', { 'data-chorus-status': member.status }, statusLabel(member.status)),
              ),
            ),
          ),
        ),
      )
    }

    /**
     * 左边本端会话、右边对端会话，两边各挑一个就连起来。
     * 右侧停在「新建一个」是默认语义：对面没为这一格建过会话，就在这里现建；
     * 选了某个已有会话就是绑过去（对端会校验它还活着、没归档）。
     */
    function LinksPage() {
      const [st, setSt] = React.useState(null)
      const [err, setErr] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [peer, setPeer] = React.useState('')
      const [local, setLocal] = React.useState('')
      const [remote, setRemote] = React.useState('new')

      const load = React.useCallback(async (peerName) => {
        setErr('')
        try {
          const d = await jget('/link-page' + (peerName ? '?peer=' + encodeURIComponent(peerName) : ''))
          setSt(d)
          if (!peerName && d && d.active) setPeer(String(d.active))
          return d
        } catch (e) {
          setErr(String((e && e.message) || e))
          return null
        }
      }, [])

      React.useEffect(() => {
        void load('')
      }, [load])

      const pickPeer = async (name) => {
        setPeer(name)
        setRemote('new')
        setMsg('')
        await load(name)
      }

      const create = async () => {
        if (!peer || !local) return
        setBusy(true)
        setMsg('')
        try {
          const r = await jpost('/link-create', { peer, local, remote })
          const lk = (r && r.link) || {}
          setMsg(
            '连上了：' +
              (lk.localTitle || shortSession(local)) +
              ' ⇄ ' +
              (lk.remoteHint || '?') +
              (remote === 'new' ? '（对端新建的会话）' : '（绑到已有会话）'),
          )
          setRemote('new')
          await load(peer)
        } catch (e) {
          setMsg('没连上：' + String((e && e.message) || e))
        } finally {
          setBusy(false)
        }
      }

      const remove = async (id) => {
        setBusy(true)
        setMsg('')
        try {
          await jpost('/link-remove', { id })
          setMsg('本端这一半删了（对端那半还在它自己的页上）。')
          await load(peer)
        } catch (e) {
          setMsg('删不掉：' + String((e && e.message) || e))
        } finally {
          setBusy(false)
        }
      }

      const data = st || null
      const peers = data && Array.isArray(data.peers) ? data.peers : []
      const mine = data && Array.isArray(data.sessions) ? data.sessions : []
      const links = data && Array.isArray(data.links) ? data.links : []
      const remoteState = (data && data.remote) || { ok: false, sessions: [], error: '' }
      const activePeer = peers.find((p) => p.name === peer) || null

      // 旧的「钉住」语义：没有链接时消息落它。页面上必须画出来，不然会写成「还没有链接」，
      // 实际却有一条默认收件在跑。
      const pins = {
        mine: (data && data.self && data.self.pinned) || '',
        theirs: (activePeer && activePeer.remotePinned) || '',
      }
      const pinCovered =
        !!pins.mine &&
        !!pins.theirs &&
        links.some((l) => String(l.local) === pins.mine && String(l.remoteHint || '') === bareShort(pins.theirs))
      const titleOfLocal = (id) => {
        const hit = mine.find((s) => String(s.id) === String(id))
        return hit ? hit.title || hit.short : shortSession(id)
      }

      /** 把「两端钉住的那一对」固化成链接表里的正式一行（之后走链接路由）。 */
      const solidify = async () => {
        const localId = pins.mine || local
        if (!peer || !localId || !pins.theirs) {
          setMsg('要两端都钉住、对端也支持接链，才能固化。')
          return
        }
        setBusy(true)
        setMsg('')
        try {
          const r = await jpost('/link-create', { peer, local: localId, remote: bareShort(pins.theirs) })
          const lk = (r && r.link) || {}
          setMsg(
            '固化了：' +
              (lk.localTitle || shortSession(localId)) +
              ' ⇄ ' +
              (lk.remoteHint || '?') +
              '（之后走链接路由，两端各自的页上都看得见）',
          )
          await load(peer)
        } catch (e) {
          setMsg('固化失败：' + String((e && e.message) || e))
        } finally {
          setBusy(false)
        }
      }

      /** 一行可选项：标题 + 副标题（短码/预设/状态）+ 右侧角标 */
      const row = (key, on, onClick, title, sub, extra) =>
        h(
          'div',
          {
            key,
            'data-peer-link-item': on ? 'on' : '',
            onClick,
            role: 'button',
            tabIndex: 0,
            onKeyDown: (e) => {
              if (e.key === 'Enter' || e.key === ' ') onClick()
            },
          },
          h(
            'div',
            { 'data-peer-link-item-text': '' },
            h('span', { 'data-peer-link-item-title': '' }, title),
            sub ? h('span', { 'data-peer-link-item-sub': '' }, sub) : null,
          ),
          extra || null,
        )

      const localSub = (s) =>
        [s.short, s.preset, s.busy ? '正在思考' : '', s.links && s.links.length ? '已挂 ' + s.links.length : '']
          .filter(Boolean)
          .join(' · ')

      return h(
        'div',
        { 'data-peer-link': '' },
        h(
          'div',
          { 'data-peer-link-head': '' },
          h('span', { 'data-peer-link-title': '' }, '链接'),
          peers.length > 1
            ? h(
                'select',
                { 'data-peer-select': '', value: peer, disabled: busy, onChange: (e) => void pickPeer(e.target.value) },
                peers.map((p) => h('option', { key: p.name, value: p.name }, p.name + (p.online ? '' : '（离线）'))),
              )
            : null,
          h('button', { 'data-peer-btn': '', disabled: busy, onClick: () => void load(peer) }, busy ? '…' : '刷新'),
          activePeer ? h('span', { 'data-peer-link-badge': '' }, activePeer.online ? '对端在线' : '对端离线') : null,
          data && data.self
            ? h('span', { 'data-peer-note': '' }, '本端 ' + data.self.name + ' · v' + data.self.version)
            : null,
        ),
        err ? h('div', { 'data-peer-note': '' }, '读不到：' + err) : null,
        h(
          'div',
          { 'data-peer-link-cols': '' },
          h(
            'div',
            { 'data-peer-link-col': '' },
            h('span', { 'data-peer-h': '' }, '本端会话（发起方）'),
            mine.length
              ? mine.map((s) =>
                  row(
                    'l' + s.id,
                    local === s.id,
                    () => setLocal(s.id),
                    s.title || s.short,
                    localSub(s),
                    s.links && s.links.length ? h('span', { 'data-peer-link-badge': '' }, '已挂') : null,
                  ),
                )
              : h('div', { 'data-peer-note': '' }, '没有活会话可挑。'),
          ),
          h(
            'div',
            { 'data-peer-link-col': '' },
            h('span', { 'data-peer-h': '' }, '对端会话'),
            remoteState.ok
              ? [
                  row('new', remote === 'new', () => setRemote('new'), '＋ 新建一个（专用于这条链接）', '对端当场建，名字跟着本端会话走'),
                  ...remoteState.sessions.map((s) =>
                    row(
                      'r' + s.short,
                      remote === s.short,
                      () => setRemote(s.short),
                      s.title || s.short,
                      [
                        s.short,
                        s.preset,
                        s.busy ? '正在思考' : '',
                        pins.theirs && bareShort(pins.theirs) === s.short ? '默认收件' : '',
                        s.links && s.links.length ? '已挂 ' + s.links.length : '',
                      ]
                        .filter(Boolean)
                        .join(' · '),
                      pins.theirs && bareShort(pins.theirs) === s.short
                        ? h('span', { 'data-peer-link-badge': '' }, '默认收件')
                        : s.links && s.links.length
                          ? h('span', { 'data-peer-link-badge': '' }, '已挂')
                          : null,
                    ),
                  ),
                ]
              : h('div', { 'data-peer-note': '' }, remoteState.error || '对端会话读不到。'),
          ),
        ),
        h(
          'div',
          { 'data-peer-row': '' },
          h(
            'button',
            { 'data-peer-btn': '', disabled: busy || !peer || !local, onClick: () => void create() },
            busy ? '…' : '建立链接',
          ),
          h('span', { 'data-peer-note': '' }, '左边选本端会话，右边选对端会话；右边不选 = 让对端新建。'),
        ),
        msg ? h('div', { 'data-peer-msg': '' }, msg) : null,
        h(
          'div',
          { 'data-peer-card': '' },
          h('span', { 'data-peer-h': '' }, '现有链接（' + links.length + '）'),
          links.length
            ? links.map((l) =>
                h(
                  'div',
                  { key: l.id, 'data-peer-link-row': '' },
                  h('span', { 'data-peer-link-item-title': '' }, l.localTitle || l.localShort || '?'),
                  h('span', { 'data-peer-link-arrow': '' }, '⇄'),
                  h(
                    'span',
                    { 'data-peer-link-item-sub': '' },
                    l.peer + ' / ' + (l.remoteHint || '?') + (l.localLive ? '' : '（本端会话已不在）'),
                  ),
                  h('button', { 'data-peer-btn': '', disabled: busy, onClick: () => void remove(l.id) }, '删除'),
                ),
              )
            : h('div', { 'data-peer-note': '' }, '还没有链接。'),
          (pins.mine || pins.theirs) && !pinCovered
            ? h(
                'div',
                { 'data-peer-link-row': '' },
                h('span', { 'data-peer-link-item-title': '' }, pins.mine ? titleOfLocal(pins.mine) : '（本端未钉）'),
                h('span', { 'data-peer-link-arrow': '' }, '⇄'),
                h(
                  'span',
                  { 'data-peer-link-item-sub': '' },
                  (activePeer ? activePeer.name : '对端') +
                    ' / ' +
                    (pins.theirs ? bareShort(pins.theirs) : '未钉') +
                    ' · 默认收件（钉住，不在链接表里）',
                ),
                h(
                  'button',
                  { 'data-peer-btn': '', disabled: busy || !pins.theirs || !activePeer || !activePeer.linkCreate, onClick: () => void solidify() },
                  '固化成链接',
                ),
              )
            : null,
        ),
        h(
          'div',
          { 'data-peer-note': '' },
          '「默认收件」是旧的钉住语义：没有链接时消息落那里。固化后走链接路由，两端各自的页上都看得见。',
        ),
        h(
          'div',
          { 'data-peer-note': '' },
          '删除只删本端这一半，对端那行要它自己在自己那页删。链接只认令牌——拿到令牌的人都能接线。',
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'dsh-whaleharmony')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'dsh-whaleharmony: panel styles')

        // 设置 →「对等连接」
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'dsh-whaleharmony', order: 40, label: '对等连接' },
            Panel,
          ),
        )

        // 会话面板「环境」里一行
        ctx.slots.inject('conversation.session.panel.environment.row', () =>
          ctx.slots.register(
            { name: 'conversation.session.panel.environment.row', id: 'dsh-whaleharmony', order: 10 },
            EnvironmentRow,
          ),
        )

        // 0.4.20：图搬进右侧会话面板（「环境 / 上下文 / 增量」旁边），不再独占一个对话页。
        // 这样左边是官方聊天本体（markdown / 工具卡 / 思考折叠都在），右边是真图，不用做假镜像。
        ctx.slots.inject('conversation.session.panel.section', () =>
          ctx.slots.register(
            { name: 'conversation.session.panel.section', id: 'dsh-whaleharmony-net', order: 30, label: 'P2P-Net' },
            P2PNet,
          ),
        )

        // 0.6.0：左侧「链接」整页。sidebar.panellist 出图标、main 按同一个 id 出页面，
        // 点图标由外壳调 layout.selectPanel('dsh-whaleharmony-links') —— 和 dsh-context 同一路。
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: 'dsh-whaleharmony-links' }, LinksPage),
        )
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: 'dsh-whaleharmony-links', order: 30, label: '链接' }, LinkIcon),
        )

        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: 'dsh-whaleharmony-chorus' }, ChorusPage),
        )
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: 'dsh-whaleharmony-chorus', order: 31, label: 'Chorus' }, ChorusIcon),
        )
      },
    }
  },
})
