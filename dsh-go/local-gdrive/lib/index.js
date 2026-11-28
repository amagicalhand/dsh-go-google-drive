/**
 * local-gdrive：把 Google Drive 做成 dsh-go 手机原生面板。
 *
 * 面板 id "drive"（对话详情页「插件」页签 / 全部功能）：
 * - 未授权：显示配置目录、客户端文件在不在、授权入口；
 * - 已授权：账号、当前位置、文件/文件夹列表、面包屑式返回上级、
 *   搜索、最近修改、下一页，点文件用浏览器打开，插入文件夹链接到输入框。
 *
 * 网络请求都在后台跑，点按本身很快返回；列表通过面板 data 推送更新。
 * 不在视图或清单里放任何密钥。
 */
import {
  cachedEmail, clearToken, closeAuth, displayDir, fetchEmail, forgetAccessToken, GdError,
  getAccessToken, hasToken, listDrive, readClientSecret, startAuth,
} from './google.js'

export const name = 'local-gdrive'

const PANEL_ID = 'drive'
const STRIP_ID = 'drive-status'
const ROOT_ID = 'root'
const PAGE_SIZE = 30
const LIST_MAX = 50

const loc = { value: 'zh-CN' }
const t = (zh, en) => (String(loc.value).startsWith('en') ? en : zh)
const setLocale = (value) => {
  if (typeof value === 'string' && value !== '') loc.value = value
}

const state = {
  account: '',
  query: '',
  crumbs: [{ id: ROOT_ID, name: '' }],
  request: { kind: 'folder', query: '', pageToken: '' },
  items: [],
  nextPageToken: '',
  status: '',
  authNote: '',
  loading: false,
  loaded: false,
  loadedAt: 0,
}

let panelEmit = null
let stripEmit = null
let bridge = null
let loadGen = 0

// ── 小工具 ────────────────────────────────────────────────────────────────

const clip = (text, max) => {
  const value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(1, max - 1))}…`
}

const pad = (n) => String(n).padStart(2, '0')

function formatSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB']
  let value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) value = 0
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  const shown = index === 0 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, '')
  return `${shown} ${units[index]}`
}

function kindLabel(file) {
  const mime = file.mimeType
  if (file.isFolder) return t('文件夹', 'Folder')
  if (mime === 'application/vnd.google-apps.document') return t('文档', 'Doc')
  if (mime === 'application/vnd.google-apps.spreadsheet') return t('表格', 'Sheet')
  if (mime === 'application/vnd.google-apps.presentation') return t('幻灯片', 'Slides')
  if (mime === 'application/vnd.google-apps.drawing') return t('绘图', 'Drawing')
  if (mime === 'application/pdf') return 'PDF'
  if (mime.indexOf('image/') === 0) return t('图片', 'Image')
  if (mime.indexOf('audio/') === 0) return t('音频', 'Audio')
  if (mime.indexOf('video/') === 0) return t('视频', 'Video')
  if (/zip|compressed/.test(mime)) return t('压缩包', 'Archive')
  if (mime.indexOf('text/') === 0) return t('文本', 'Text')
  return t('文件', 'File')
}

function iconOf(file) {
  const mime = file.mimeType
  if (file.isFolder) return 'folder'
  if (mime === 'application/vnd.google-apps.document') return 'document'
  if (mime === 'application/vnd.google-apps.spreadsheet') return 'table'
  if (mime === 'application/vnd.google-apps.presentation') return 'slides'
  if (mime === 'application/vnd.google-apps.drawing') return 'image'
  if (mime === 'application/pdf') return 'pdf'
  if (mime.indexOf('image/') === 0) return 'image'
  if (mime.indexOf('audio/') === 0) return 'audio'
  if (mime.indexOf('video/') === 0) return 'video-file'
  if (/zip|compressed/.test(mime)) return 'zip'
  if (mime.indexOf('text/') === 0) return 'article'
  return 'file'
}

function describe(file) {
  const parts = [kindLabel(file)]
  if (file.modifiedTime !== '') {
    const when = new Date(file.modifiedTime)
    if (!Number.isNaN(when.getTime())) {
      parts.push(`${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`)
    }
  }
  if (file.size > 0) parts.push(formatSize(file.size))
  return parts.join(' · ')
}

// ── 状态 → 面板数据 ───────────────────────────────────────────────────────

/** 有 token 就算已连接；只有明确断开后才会回到授权界面。 */
const isBrowsing = () => hasToken()

function rootName() {
  return t('我的云端硬盘', 'My Drive')
}

function crumbPath() {
  return state.crumbs.map((crumb) => (crumb.name !== '' ? crumb.name : rootName())).join(' / ')
}

function whereText() {
  if (state.request.kind === 'search') return `${t('搜索', 'Search')}：${clip(state.request.query, 24)}`
  if (state.request.kind === 'recent') return t('最近修改', 'Recently modified')
  return crumbPath()
}

function clientStateText() {
  return readClientSecret().ok ? t('找到了', 'Found') : t('没找到', 'Missing')
}

function authNoteText() {
  if (state.authNote !== '') return state.authNote
  if (!readClientSecret().ok) {
    return t(
      `把 client_secret.json 放进 ${displayDir()}，再回到这里点「开始授权」。`,
      `Put client_secret.json in ${displayDir()}, then come back and tap Authorize.`,
    )
  }
  return t(
    '点「开始授权」会在浏览器里打开 Google 的授权页；回来后点「重新检查」。',
    'Authorize opens Google consent in the browser; come back and tap Check again.',
  )
}

function itemModel(file) {
  const args = {
    id: clip(file.id, 80),
    name: clip(file.name, 40),
    folder: file.isFolder ? '1' : '0',
    url: clip(file.viewLink, 400),
  }
  return {
    title: clip(file.name, 40) || t('（未命名）', '(no name)'),
    subtitle: file.isFolder ? t('文件夹', 'Folder') : describe(file),
    icon: iconOf(file),
    action: { id: 'open', args },
  }
}

function snapshot() {
  return {
    account: state.account !== '' ? state.account : t('未登录', 'Not signed in'),
    where: whereText(),
    status: state.status,
    items: state.items.slice(0, LIST_MAX).map(itemModel),
    clientState: clientStateText(),
    tokenState: isBrowsing() ? t('已连接', 'Connected') : t('还没有授权', 'Not signed in'),
    authNote: authNoteText(),
    query: state.query,
  }
}

function stripData() {
  const online = isBrowsing()
  return {
    text: online ? t('Drive 已连接', 'Drive connected') : t('Drive 未连接', 'Drive not connected'),
    icon: 'cloud',
    tone: online ? 'good' : 'muted',
  }
}

function push() {
  if (typeof panelEmit === 'function') {
    try {
      panelEmit(snapshot())
    } catch {
      // 面板已经关了：下一次打开会重新推。
    }
  }
  if (typeof stripEmit === 'function') {
    try {
      stripEmit(stripData())
    } catch {
      // 同上。
    }
  }
}

function refreshPanel() {
  try {
    if (bridge && typeof bridge.refresh === 'function') bridge.refresh(PANEL_ID)
  } catch {
    // 老桥没有这个能力：数据推送仍然会更新列表。
  }
}

// ── 读 Drive ──────────────────────────────────────────────────────────────

function currentFolderId() {
  const last = state.crumbs[state.crumbs.length - 1]
  return last && typeof last.id === 'string' && last.id !== '' ? last.id : ROOT_ID
}

/** 按当前浏览位置发一次请求。 */
function listOnce(token) {
  return listDrive({
    accessToken: token,
    kind: state.request.kind,
    folderId: state.request.kind === 'folder' ? currentFolderId() : ROOT_ID,
    query: state.request.query,
    pageToken: state.request.pageToken,
    pageSize: PAGE_SIZE,
  })
}

async function load(options = {}) {
  const reset = options.reset === true
  const gen = ++loadGen
  state.loading = true
  state.status = t('正在读取…', 'Loading…')
  push()
  try {
    let token = await getAccessToken()
    if (gen !== loadGen) return
    if (state.account === '') {
      const email = cachedEmail() !== '' ? cachedEmail() : await fetchEmail(token)
      if (gen !== loadGen) return
      if (email !== '') state.account = email
    }
    let page
    try {
      page = await listOnce(token)
    } catch (error) {
      // access token 过期（401）：丢掉内存里的那个，换一个再试一次，
      // 不让用户为了一个刚过期十分钟的 token 重新走授权。
      if (error instanceof GdError && error.code === 'expired') {
        forgetAccessToken()
        token = await getAccessToken()
        if (gen !== loadGen) return
        page = await listOnce(token)
      } else {
        throw error
      }
    }
    if (gen !== loadGen) return
    state.items = reset ? page.files : state.items.concat(page.files)
    state.nextPageToken = page.nextPageToken
    state.loaded = true
    if (state.items.length === 0) {
      state.status = t('这里没有文件', 'Nothing here')
    } else {
      state.status = t(`共 ${state.items.length} 项`, `${state.items.length} item(s)`)
    }
  } catch (error) {
    if (gen !== loadGen) return
    // 只有我们自己翻好的话才给用户看；其它异常一律说人话。
    const message = error instanceof GdError && error.message !== ''
      ? error.message
      : t('读取失败，稍后再试', 'Could not read Drive')
    state.status = message
    state.authNote = message
    state.loaded = true
    refreshPanel()
  } finally {
    if (gen === loadGen) {
      state.loading = false
      state.loaded = true
      state.loadedAt = Date.now()
      push()
    }
  }
}

function startLoad(reset) {
  void load({ reset })
}

function resetToRoot() {
  state.crumbs = [{ id: ROOT_ID, name: '' }]
  state.request = { kind: 'folder', query: '', pageToken: '' }
  state.query = ''
}

// ── 视图 ──────────────────────────────────────────────────────────────────

/** v2 控件（真正的搜索输入框）只有较新的 App 认识。 */
function supportsInputs(caps) {
  const components = caps && Array.isArray(caps.components) ? caps.components : []
  return components.indexOf('textField') >= 0 && components.indexOf('form') >= 0
}

function searchBlock(caps) {
  if (!supportsInputs(caps)) {
    return {
      type: 'text',
      text: t('搜索需要更新一点的 App；现在可以先点「最近修改」', 'Search needs a newer app; try Recently modified'),
      tone: 'muted',
    }
  }
  return {
    type: 'form',
    submit: 'search',
    submitLabel: t('搜索', 'Search'),
    children: [
      {
        type: 'textField',
        label: t('搜索文件名', 'Search by name'),
        bind: 'data.query',
        placeholder: t('输入文件名的一部分', 'Part of a file name'),
        maxLength: 100,
        onChange: 'set-query',
      },
    ],
  }
}

function browseView(caps) {
  const version = supportsInputs(caps) ? 2 : 1
  return {
    v: version,
    type: 'stack',
    title: t('Google Drive', 'Google Drive'),
    children: [
      {
        type: 'keyValue',
        items: [
          [t('账号', 'Account'), { $: 'data.account' }],
          [t('位置', 'Location'), { $: 'data.where' }],
        ],
      },
      { type: 'text', text: { $: 'data.status' }, tone: 'muted' },
      searchBlock(caps),
      {
        type: 'actions',
        items: [
          { label: t('返回上级', 'Up'), action: 'up' },
          { label: t('刷新', 'Refresh'), action: 'reload', icon: 'refresh' },
          { label: t('最近修改', 'Recent'), action: 'recent', icon: 'clock' },
          { label: t('断开', 'Sign out'), action: 'logout', icon: 'power' },
        ],
      },
      { type: 'list', items: { $: 'data.items' } },
      {
        type: 'actions',
        items: [
          { label: t('下一页', 'More'), action: 'more', icon: 'more' },
          { label: t('插入文件夹链接', 'Insert folder link'), action: 'copy-link', icon: 'link' },
        ],
      },
    ],
  }
}

function authView(caps) {
  // 这里全是 v1 基础组件，不写 v:2：老 App 也能画，也不会触发 v2 配色校正提示。
  return {
    type: 'stack',
    title: t('Google Drive', 'Google Drive'),
    children: [
      {
        type: 'text',
        text: t(
          '还没连上 Drive。先放好 OAuth 客户端文件，再在手机浏览器里授权一次。',
          'Not connected. Put the OAuth client file in place, then authorize once in the browser.',
        ),
      },
      {
        type: 'keyValue',
        items: [
          [t('配置目录', 'Config folder'), displayDir()],
          [t('客户端文件', 'Client file'), { $: 'data.clientState' }],
          [t('授权状态', 'Sign-in'), { $: 'data.tokenState' }],
        ],
      },
      { type: 'callout', text: { $: 'data.authNote' } },
      {
        type: 'actions',
        items: [
          { label: t('开始授权', 'Authorize'), action: 'start-auth' },
          { label: t('重新检查', 'Check again'), action: 'check-auth', icon: 'refresh' },
        ],
      },
    ],
  }
}

function buildView(scope, caps) {
  setLocale(caps && caps.locale)
  return isBrowsing() ? browseView(caps) : authView(caps)
}

// ── 点按 ──────────────────────────────────────────────────────────────────

/** 表单/输入框送回来的值，形状各版本可能不同，挨个认。 */
function queryOf(event) {
  const value = event && event.value !== undefined ? event.value : undefined
  if (typeof value === 'string') return value.trim()
  if (!value || typeof value !== 'object') return ''
  const direct = [value.query, value['data.query'], value.value, value.text, value.input]
  for (const item of direct) {
    if (typeof item === 'string' && item.trim() !== '') return item.trim()
  }
  if (value.data && typeof value.data === 'object' && typeof value.data.query === 'string') {
    return value.data.query.trim()
  }
  const values = Object.values(value)
  for (const item of values) {
    if (typeof item === 'string' && item.trim() !== '') return item.trim()
  }
  return ''
}

function folderLink() {
  if (state.request.kind !== 'folder') return 'https://drive.google.com/drive/my-drive'
  const id = currentFolderId()
  if (id === ROOT_ID) return 'https://drive.google.com/drive/my-drive'
  return `https://drive.google.com/drive/folders/${id}`
}

function afterAuth(detail) {
  state.account = detail && typeof detail.email === 'string' ? detail.email : ''
  state.authNote = ''
  state.status = t('已连上 Drive', 'Connected to Drive')
  state.loaded = false
  resetToRoot()
  push()
  refreshPanel()
  startLoad(true)
}

const actions = {
  'start-auth': async (scope, event) => {
    setLocale(event && event.locale)
    const client = readClientSecret()
    if (!client.ok) return { toast: clip(client.message, 38) }
    try {
      const flow = await startAuth(client, {
        onSuccess: (detail) => afterAuth(detail),
        onFailure: (message) => {
          state.authNote = message
          state.status = message
          push()
          refreshPanel()
        },
        onExpire: () => {
          state.authNote = t('授权等了 5 分钟没完成，重新点一次', 'Sign-in timed out; try again')
          push()
          refreshPanel()
        },
      })
      state.authNote = t('浏览器里点「允许」，完成后回到这里点「重新检查」', 'Tap Allow in the browser, then Check again')
      push()
      return { link: flow.url, toast: t('在浏览器里完成授权', 'Finish in the browser') }
    } catch (error) {
      const message = error instanceof GdError && error.message !== ''
        ? error.message
        : t('授权没起来，再试一次', 'Could not start sign-in')
      return { toast: clip(message, 38) }
    }
  },

  'check-auth': (scope, event) => {
    setLocale(event && event.locale)
    if (!isBrowsing()) {
      state.authNote = t('还没有授权记录，先点「开始授权」', 'No saved sign-in yet — tap Authorize first')
      push()
      return { refresh: true }
    }
    state.authNote = ''
    state.loaded = false
    resetToRoot()
    startLoad(true)
    return { refresh: true }
  },

  reload: () => {
    state.request = { ...state.request, pageToken: '' }
    startLoad(true)
    return undefined
  },

  up: (scope, event) => {
    setLocale(event && event.locale)
    if (state.request.kind !== 'folder' || state.crumbs.length <= 1) {
      resetToRoot()
      startLoad(true)
      return { toast: t('回到最上层了', 'Back at the top') }
    }
    state.crumbs.pop()
    state.request = { kind: 'folder', query: '', pageToken: '' }
    state.query = ''
    startLoad(true)
    return undefined
  },

  open: (scope, event) => {
    setLocale(event && event.locale)
    const raw = event && event.value && typeof event.value === 'object' ? event.value : {}
    // args 可能直接就是 value，也可能包一层 { id, args }；两种都认。
    const value = raw.args && typeof raw.args === 'object' ? raw.args : raw
    const id = typeof value.id === 'string' ? value.id : ''
    const url = typeof value.url === 'string' ? value.url : ''
    const label = typeof value.name === 'string' ? value.name : ''
    if (value.folder === '1' || value.folder === true) {
      if (id === '') return { toast: t('这个文件夹打不开', 'Cannot open this folder') }
      state.crumbs.push({ id, name: clip(label, 40) })
      state.request = { kind: 'folder', query: '', pageToken: '' }
      state.query = ''
      startLoad(true)
      return undefined
    }
    if (url.indexOf('https://') === 0) return { link: url }
    return { toast: t('这个文件没有可打开的链接', 'No link for this file') }
  },

  search: (scope, event) => {
    setLocale(event && event.locale)
    const typed = queryOf(event)
    const query = typed !== '' ? typed : state.query.trim()
    if (query === '') {
      return { toast: t('没拿到搜索词：改用输入框上方的「搜 Drive」', 'No query: use the search button above') }
    }
    state.query = query
    state.request = { kind: 'search', query, pageToken: '' }
    startLoad(true)
    return undefined
  },

  'set-query': (scope, event) => {
    const typed = queryOf(event)
    if (typed !== '') state.query = typed
    return undefined
  },

  recent: (scope, event) => {
    setLocale(event && event.locale)
    state.crumbs = [{ id: ROOT_ID, name: '' }]
    state.request = { kind: 'recent', query: '', pageToken: '' }
    state.query = ''
    startLoad(true)
    return undefined
  },

  more: () => {
    if (state.nextPageToken === '') return { toast: t('没有更多了', 'No more items') }
    state.request = { ...state.request, pageToken: state.nextPageToken }
    startLoad(false)
    return undefined
  },

  'copy-link': () => {
    const url = folderLink()
    return { insert: `${url}\n`, toast: t('文件夹链接已放进输入框', 'Folder link inserted') }
  },

  logout: () => {
    clearToken()
    closeAuth()
    state.account = ''
    state.items = []
    state.nextPageToken = ''
    state.loaded = false
    state.status = ''
    state.authNote = t('已经断开了，重新授权会再连上', 'Signed out')
    resetToRoot()
    push()
    return { refresh: true, toast: t('已断开 Drive', 'Disconnected') }
  },
}

// ── 注册 ──────────────────────────────────────────────────────────────────

export function apply(ctx) {
  // 只在装了 dsh-go 桥接的本机出现；写成 ['dshGo?'] 回调永远不会执行。
  ctx.inject(['dshGo'], (inner) => {
    const dshGo = inner.dshGo
    bridge = dshGo

    if (typeof inner.effect === 'function') {
      inner.effect(() => () => {
        closeAuth()
        panelEmit = null
        stripEmit = null
      })
    }

    // 输入框上方的胶囊：把输入框里的字当关键词搜 Drive（不发送消息）。
    dshGo.on('search-drive', (scope, event) => {
      setLocale(event && event.locale)
      if (!isBrowsing()) {
        return { open: `panel:${PANEL_ID}`, toast: t('先连上 Drive', 'Connect Drive first') }
      }
      const draft = scope && typeof scope.draft === 'string' ? scope.draft.trim() : ''
      if (draft === '') return { open: `panel:${PANEL_ID}` }
      const query = clip(draft, 100)
      state.query = query
      state.request = { kind: 'search', query, pageToken: '' }
      state.loaded = false
      startLoad(true)
      return { open: `panel:${PANEL_ID}`, toast: t(`搜「${clip(query, 16)}」`, `Searching "${clip(query, 16)}"`) }
    })

    // 状态条：一行「Drive 已连接 / 未连接」，点开面板。
    dshGo.strip(STRIP_ID, (scope, emit, caps) => {
      setLocale(caps && caps.locale)
      stripEmit = emit
      emit(stripData())
      return () => {
        if (stripEmit === emit) stripEmit = null
      }
    })

    dshGo.panel(PANEL_ID, {
      view: (scope, caps) => buildView(scope, caps),
      data: (scope, emit, caps) => {
        setLocale(caps && caps.locale)
        panelEmit = emit
        emit(snapshot())
        // 隔了一分钟以上再打开面板就重新读一次，别一直看的是旧列表。
        const stale = state.loaded && Date.now() - state.loadedAt > 60_000
        if (isBrowsing() && !state.loading && (!state.loaded || stale)) startLoad(true)
        return () => {
          if (panelEmit === emit) panelEmit = null
        }
      },
      actions,
    })
  })
}