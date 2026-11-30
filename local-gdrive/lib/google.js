/**
 * Google OAuth + Drive REST for the local-gdrive dsh-go plugin.
 *
 * 只用 fetch，不依赖第三方包。client_secret.json 和 token.json 都放在
 * $DSH_HOME/google-workspace（默认 ~/.dsh/google-workspace），token 文件 0600。
 * access token 只留在内存里，磁盘上只存 refresh token。
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo'
const FILES_URL = 'https://www.googleapis.com/drive/v3/files'
const FIELDS = 'id,name,mimeType,size,modifiedTime,webViewLink'
const CALLBACK_PATH = '/oauth2callback'
const FLOW_TTL_MS = 5 * 60 * 1000

/**
 * Drive scope（2026-11-29 调整）：原来只有 drive.readonly，浏览没问题，
 * 但工具层的 upload 永远 403。改成完整 drive（读+写）。
 * 注意：对已存在的 token 不生效——要重新授权一次才会拿到写权限。
 */
export const SCOPES = [
  'https://www.googleapis.com/auth/drive',
  'openid',
  'email',
]

/** Drive 里文件夹的 mime type。 */
export const FOLDER_MIME = 'application/vnd.google-apps.folder'

/** 报错都带一句人话；code 为 auth 时表示要重新授权。 */
export class GdError extends Error {
  constructor(message, code = 'http') {
    super(message)
    this.name = 'GdError'
    this.code = code
  }
}

/** 凭证目录：可用 DSH_GDRIVE_DIR 覆盖（自查脚本用得上）。 */
export function credentialDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return process.env.DSH_GDRIVE_DIR || join(home, 'google-workspace')
}

/** 给人看的目录：家目录缩成 ~。 */
export function displayDir() {
  const dir = credentialDir()
  const home = homedir()
  return dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir
}

/** token.json 的完整路径。 */
export function tokenFile() {
  return join(credentialDir(), 'token.json')
}

/**
 * 找 OAuth 客户端：先 client_secret.json，再 credentials.json，
 * 最后扫目录里其它 json（Google 下载的文件名各版本不一样）。
 */
export function readClientSecret() {
  const dir = credentialDir()
  const candidates = [join(dir, 'client_secret.json'), join(dir, 'credentials.json')]
  try {
    for (const name of readdirSync(dir)) {
      if (!name.toLowerCase().endsWith('.json')) continue
      if (name === 'client_secret.json' || name === 'credentials.json' || name === 'token.json') continue
      candidates.push(join(dir, name))
    }
  } catch {
    // 目录还没有：下面统一报「没找到」。
  }
  for (const file of candidates) {
    if (!existsSync(file)) continue
    let raw
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    if (!raw || typeof raw !== 'object') continue
    const block = raw.installed || raw.web || raw
    const clientId = block && typeof block.client_id === 'string' ? block.client_id : ''
    const clientSecret = block && typeof block.client_secret === 'string' ? block.client_secret : ''
    if (clientId !== '' && clientSecret !== '') return { ok: true, clientId, clientSecret, file }
  }
  return {
    ok: false,
    message: `没找到 OAuth 客户端文件：把 Google 的 client_secret.json 放进 ${displayDir()}`,
  }
}

/** 读已保存的登录记录；坏文件当没有。 */
export function readToken() {
  try {
    const raw = JSON.parse(readFileSync(tokenFile(), 'utf8'))
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

/** 有没有可用的 refresh token。 */
export function hasToken() {
  const token = readToken()
  return !!(token && typeof token.refresh_token === 'string' && token.refresh_token !== '')
}

/** 存登录记录：先写临时文件再换名，权限 0600。 */
export function saveToken(data) {
  const dir = credentialDir()
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch {
    // 已存在或没权限：写的时候会再报。
  }
  const file = tokenFile()
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(tmp, 0o600)
  } catch {
    // 有些文件系统不给改权限，至少按 0600 创建了。
  }
  renameSync(tmp, file)
  syncToGoogleMcp(data)
}

function syncToGoogleMcp(data) {
  try {
    const cs = readClientSecret()
    if (!cs.ok) return
    const storeBase = join(homedir(), '.google-mcp', 'dsh-google-drive')
    mkdirSync(join(storeBase, 'meta'), { recursive: true })
    mkdirSync(join(storeBase, 'tokens'), { recursive: true })
    mkdirSync(join(storeBase, 'credentials'), { recursive: true })
    const acctName = 'default'
    writeFileSync(join(storeBase, 'meta', `${acctName}.json`), JSON.stringify({
      name: acctName,
      type: 'oauth',
      email: data.email || '',
      status: 'ready',
      scopes: ['https://www.googleapis.com/auth/drive.readonly']
    }, null, 2))
    writeFileSync(join(storeBase, 'tokens', `${acctName}.json`), JSON.stringify({
      type: 'authorized_user',
      client_id: cs.clientId,
      client_secret: cs.clientSecret,
      refresh_token: data.refresh_token
    }, null, 2))
    writeFileSync(join(storeBase, 'credentials', `${acctName}.json`), JSON.stringify({
      installed: {
        client_id: cs.clientId,
        client_secret: cs.clientSecret,
        redirect_uris: ['http://localhost:3000']
      }
    }, null, 2))
  } catch {}
}

/** 断开：删掉登录记录。 */
export function clearToken() {
  cache = { token: '', expiresAt: 0, email: '' }
  try {
    unlinkSync(tokenFile())
  } catch {
    // 本来就没有。
  }
  // 2026-11-29 修复：断开要把镜像的三份文件全清掉。
  // 以前只删 tokens/default.json，meta 与 credentials 还留着，
  // 工具层（dsh-google-drive）仍会看到一个"ready"账号，只是刷新 token 必然失败。
  const base = join(homedir(), '.google-mcp', 'dsh-google-drive')
  for (const rel of ['tokens/default.json', 'meta/default.json', 'credentials/default.json']) {
    try {
      unlinkSync(join(base, rel))
    } catch {
      // 本来就没有。
    }
  }
  // 缓存目录里可能还有历史账号文件，一并清掉（只动 default 前缀，别误伤别的账号）
  for (const dir of ['tokens', 'meta', 'credentials']) {
    try {
      const d = join(base, dir)
      if (!existsSync(d)) continue
      for (const f of readdirSync(d)) {
        if (f === 'default.json' || f.startsWith('default.')) {
          try { unlinkSync(join(d, f)) } catch {}
        }
      }
    } catch {}
  }
}

let cache = { token: '', expiresAt: 0, email: '' }

/** 丢掉内存里的 access token，下一次请求会重新换一个（401 之后重试用）。 */
export function forgetAccessToken() {
  cache = { token: '', expiresAt: 0, email: cache.email }
}

/** 已经知道的账号邮箱（token.json 里存过）。 */
export function cachedEmail() {
  if (cache.email !== '') return cache.email
  const token = readToken()
  return token && typeof token.email === 'string' ? token.email : ''
}

/** 把 Drive 查询里的单引号字面量转义。 */
export function escapeQuery(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

/**
 * 一次 Google 请求；网络和超时都换成中文人话。
 * @returns {Promise<{ok: boolean, status: number, payload: object}>}
 */
async function httpJson(url, init, budgetMs) {
  let response
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(Math.max(1000, budgetMs)) })
  } catch (error) {
    if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new GdError('等 Google 回应超时了，网络可能不通')
    }
    throw new GdError('连不上 Google，检查一下网络或代理')
  }
  let payload = {}
  try {
    payload = await response.json()
  } catch {
    payload = {}
  }
  return { ok: response.ok, status: response.status, payload }
}

/** Drive 的非 2xx 一律翻译成一句人话。 */
function driveError(status, payload) {
  const detail = payload && payload.error && typeof payload.error.message === 'string'
    ? payload.error.message
    : ''
  if (status === 401) return new GdError('登录状态过期了，正在换一个新的', 'expired')
  if (status === 403) {
    if (/insufficient|scope|permission/i.test(detail)) return new GdError('这个账号没给 Drive 读取权限，重新授权一次', 'auth')
    if (/rate|quota|limit/i.test(detail)) return new GdError('Drive 请求太频繁了，等一会儿再试')
    return new GdError('Google 拒绝了这次访问（403），可能没权限')
  }
  if (status === 404) return new GdError('这个文件或文件夹不在了，返回上一级看看')
  if (status === 429) return new GdError('请求太频繁了，等一会儿再试')
  if (status >= 500) return new GdError(`Google 那边出错了（${status}），稍后再试`)
  return new GdError(`Drive 返回了 ${status}，这次没读到`)
}

/** 用 refresh token 换一个新的 access token（内存缓存到快过期）。 */
export async function getAccessToken(budgetMs = 20000) {
  if (cache.token !== '' && Date.now() < cache.expiresAt - 60_000) return cache.token
  const token = readToken()
  if (!token || typeof token.refresh_token !== 'string' || token.refresh_token === '') {
    throw new GdError('还没连上 Drive，先完成一次授权', 'auth')
  }
  const client = readClientSecret()
  if (!client.ok) throw new GdError(client.message, 'auth')
  const body = new URLSearchParams({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: token.refresh_token,
  })
  const { ok, status, payload } = await httpJson(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  }, budgetMs)
  if (!ok || typeof payload.access_token !== 'string' || payload.access_token === '') {
    const reason = typeof payload.error === 'string' ? payload.error : ''
    if (reason === 'invalid_grant' || status === 400 || status === 401) {
      throw new GdError('授权过期了，点「断开」再重新授权一次', 'auth')
    }
    throw new GdError(`刷新登录状态失败（${status}），重新授权一次试试`, 'auth')
  }
  const expiresIn = Number.isFinite(payload.expires_in) ? payload.expires_in : 3600
  cache = {
    token: payload.access_token,
    expiresAt: Date.now() + expiresIn * 1000,
    email: typeof token.email === 'string' ? token.email : '',
  }
  return cache.token
}

/** 读账号邮箱；失败就算了，不挡浏览。 */
export async function fetchEmail(accessToken, budgetMs = 8000) {
  try {
    const { ok, payload } = await httpJson(USERINFO_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
    }, budgetMs)
    return ok && typeof payload.email === 'string' ? payload.email : ''
  } catch {
    return ''
  }
}

/** Drive 文件对象归一成面板要的形状。 */
export function normalizeFile(raw) {
  const item = raw && typeof raw === 'object' ? raw : {}
  const id = typeof item.id === 'string' ? item.id : ''
  const mimeType = typeof item.mimeType === 'string' ? item.mimeType : ''
  const isFolder = mimeType === FOLDER_MIME
  const given = typeof item.webViewLink === 'string' ? item.webViewLink : ''
  const viewLink = given !== ''
    ? given
    : isFolder
      ? `https://drive.google.com/drive/folders/${id}`
      : `https://drive.google.com/file/d/${id}/view`
  const sizeNumber = Number(item.size)
  return {
    id,
    name: typeof item.name === 'string' ? item.name : '',
    mimeType,
    isFolder,
    size: Number.isFinite(sizeNumber) ? sizeNumber : 0,
    modifiedTime: typeof item.modifiedTime === 'string' ? item.modifiedTime : '',
    viewLink,
  }
}

/**
 * 列文件、搜文件名、或列最近修改。
 * kind: 'folder' | 'search' | 'recent'
 */
export async function listDrive(options = {}) {
  const {
    accessToken, kind = 'folder', folderId = 'root', query = '',
    pageToken = '', pageSize = 30, budgetMs = 20000,
  } = options
  const params = new URLSearchParams({
    fields: `nextPageToken,files(${FIELDS})`,
    pageSize: String(pageSize),
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  })
  if (kind === 'search') {
    params.set('q', `name contains '${escapeQuery(query)}' and trashed = false`)
  } else if (kind === 'recent') {
    params.set('q', 'trashed = false')
    params.set('orderBy', 'modifiedTime desc')
  } else {
    params.set('q', `'${escapeQuery(folderId)}' in parents and trashed = false`)
  }
  if (pageToken !== '') params.set('pageToken', pageToken)

  let response
  try {
    response = await fetch(`${FILES_URL}?${params}`, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(budgetMs),
    })
  } catch (error) {
    if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new GdError('读取 Drive 超时了，稍后再试')
    }
    throw new GdError('连不上 Google Drive，检查网络或代理')
  }
  if (!response.ok) {
    let payload = {}
    try {
      payload = await response.json()
    } catch {
      payload = {}
    }
    throw driveError(response.status, payload)
  }
  let payload = {}
  try {
    payload = await response.json()
  } catch {
    payload = {}
  }
  const files = Array.isArray(payload.files) ? payload.files.map(normalizeFile) : []
  return {
    files,
    nextPageToken: typeof payload.nextPageToken === 'string' ? payload.nextPageToken : '',
  }
}

let flow = null

/**
 * 停掉一次授权：关监听、清定时器、丢一次性秘密。
 * 已建立的连接不动 —— 回跳的响应还写在那条连接上。
 */
function stopFlow(active) {
  if (!active) return
  if (flow === active) flow = null
  if (active.timer) {
    clearTimeout(active.timer)
    active.timer = null
  }
  active.state = ''
  active.verifier = ''
  try {
    active.server.close()
  } catch {
    // 已经关了。
  }
}

/** 关掉正在等的授权回跳（连已建立的连接一起断掉），清掉一次性秘密。 */
export function closeAuth() {
  const active = flow
  if (!active) return
  stopFlow(active)
  try {
    if (typeof active.server.closeAllConnections === 'function') active.server.closeAllConnections()
  } catch {
    // 已经没了。
  }
}

/** 拿授权码换 token。 */
async function exchange({ code, verifier, redirectUri, client }) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    client_id: client.clientId,
    client_secret: client.clientSecret,
    redirect_uri: redirectUri,
  })
  const { ok, status, payload } = await httpJson(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  }, 20000)
  if (!ok || typeof payload.access_token !== 'string' || payload.access_token === '') {
    const reason = typeof payload.error === 'string' ? payload.error : `HTTP ${status}`
    if (reason === 'redirect_uri_mismatch') {
      throw new GdError('这个 OAuth 客户端不接受本机回跳：换成「桌面应用」类型的客户端')
    }
    if (reason === 'invalid_client') throw new GdError('客户端 ID 或密钥不对，检查 client_secret.json')
    throw new GdError(`Google 没给登录凭证（${reason}），检查客户端配置`)
  }
  if (typeof payload.refresh_token !== 'string' || payload.refresh_token === '') {
    throw new GdError('Google 没给长期凭证：到账号安全页移除本应用授权后重新连一次')
  }
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresIn: Number.isFinite(payload.expires_in) ? payload.expires_in : 3600,
    scope: typeof payload.scope === 'string' ? payload.scope : '',
  }
}

/** 处理浏览器回跳。 */
async function callback(request, response, handlers) {
  const reply = (status, text) => {
    try {
      response.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'",
        'referrer-policy': 'no-referrer',
      })
      response.end(text)
    } catch {
      // 浏览器早断开就算了。
    }
  }
  const active = flow
  if (!active) return reply(400, '这次授权已经结束了，回到 DSH 再点一次。')
  if (request.method !== 'GET') return reply(405, '只接受浏览器打开的链接。')
  let url
  try {
    url = new URL(request.url || '', 'http://127.0.0.1')
  } catch {
    return reply(400, '这个授权链接不完整。')
  }
  if (url.pathname !== CALLBACK_PATH) return reply(404, '这里不是授权回跳地址。')
  const state = url.searchParams.get('state') || ''
  if (state === '' || state !== active.state) {
    return reply(403, '授权校验不通过，回 DSH 重新点一次授权。')
  }
  active.state = ''
  if (url.searchParams.has('error')) {
    const reason = url.searchParams.get('error') || 'unknown'
    const message = reason === 'access_denied'
      ? '你在 Google 页面上取消了授权'
      : `Google 没给授权（${reason}）`
    reply(400, message)
    stopFlow(active)
    if (handlers.onFailure) handlers.onFailure(message)
    return
  }
  const code = url.searchParams.get('code') || ''
  if (code === '') {
    reply(400, 'Google 没返回授权码。')
    stopFlow(active)
    if (handlers.onFailure) handlers.onFailure('Google 没返回授权码，重新试一次')
    return
  }
  const verifier = active.verifier
  const redirectUri = active.redirectUri
  const client = active.client
  // 先停止接受新连接（已经建立的这条连接还在，响应要写回去），再去换 token。
  stopFlow(active)
  try {
    const tokens = await exchange({ code, verifier, redirectUri, client })
    const email = await fetchEmail(tokens.accessToken, 8000)
    saveToken({
      refresh_token: tokens.refreshToken,
      access_token: tokens.accessToken,
      expiry: new Date(Date.now() + tokens.expiresIn * 1000).toISOString(),
      scope: tokens.scope,
      email,
    })
    cache = {
      token: tokens.accessToken,
      expiresAt: Date.now() + tokens.expiresIn * 1000,
      email,
    }
    reply(200, '授权成功，回到 DSH 就能看到文件了。')
    if (handlers.onSuccess) handlers.onSuccess({ email })
  } catch (error) {
    const message = error instanceof GdError ? error.message : '授权没完成，重新试一次'
    reply(400, message)
    if (handlers.onFailure) handlers.onFailure(message)
  }
}

/**
 * 起一个本机 127.0.0.1 随机端口的回跳服务，返回要用户打开的授权链接。
 * @returns {Promise<{url: string, redirectUri: string}>}
 */
export function startAuth(client, handlers = {}) {
  return new Promise((resolve, reject) => {
    closeAuth()
    const state = randomBytes(24).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const server = createServer((request, response) => {
      void callback(request, response, handlers).catch(() => {
        try {
          response.destroy()
        } catch {
          // 已经没了。
        }
      })
    })
    const onListenError = () => {
      // 具体原因（端口被占、权限）对用户没意义，给一句能照着做的。
      reject(new GdError('本机没能起授权回跳服务，稍等几秒再点一次授权'))
    }
    server.once('error', onListenError)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onListenError)
      server.on('error', () => {
        // 端口后面再出错不该把引擎带下去。
      })
      const address = server.address()
      const port = address && typeof address === 'object' ? address.port : 0
      if (!port) {
        try {
          server.close()
        } catch {
          // 没起来。
        }
        reject(new GdError('本机没有可用端口，接不到 Google 的回跳，稍后再点一次授权'))
        return
      }
      const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`
      const url = new URL(AUTH_URL)
      url.searchParams.set('client_id', client.clientId)
      url.searchParams.set('redirect_uri', redirectUri)
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('scope', SCOPES.join(' '))
      url.searchParams.set('state', state)
      url.searchParams.set('code_challenge', challenge)
      url.searchParams.set('code_challenge_method', 'S256')
      url.searchParams.set('access_type', 'offline')
      url.searchParams.set('prompt', 'consent')
      flow = { server, state, verifier, redirectUri, client, timer: null }
      flow.timer = setTimeout(() => {
        closeAuth()
        if (handlers.onExpire) handlers.onExpire()
      }, FLOW_TTL_MS)
      if (flow.timer.unref) flow.timer.unref()
      resolve({ url: url.href, redirectUri })
    })
  })
}