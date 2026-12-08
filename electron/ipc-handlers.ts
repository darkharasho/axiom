import { ipcMain, shell, app, Notification, dialog, clipboard, net } from 'electron'
import { autoUpdater } from 'electron-updater'
import log from 'electron-log'
import type { BrowserWindow } from 'electron'
import type { AppId, InstallableAppId, AppState, ArcdpsState, ReleaseInfo } from './shared/types'
import { APP_META, isInstallable, isAppVisible, visibleAppStates, type AppMeta, type InstallableAppMeta } from './apps'
import type { RemoteAllowlist } from './remoteAllowlist'
import { readConfig, patchConfig, setInstalledVersion, setAppAutoUpdate } from './config'
import { pickAutoUpdates, isAutoUpdateOn } from './autoUpdate'
import { checkLatestRelease, fetchLatestRelease, rateLimitMessage } from './github'
import { resolvePrivateRelease, AuthFailureLatch, signInAgainMessage } from './privateRelease'
import { assetDownloadHeaders } from './tokenScope'
import { beginDeviceAuth, pollForToken, fetchGithubLogin, fetchGithubUser, GITHUB_DEVICE_CLIENT_ID, SCOPE_BASIC, scopeList } from './githubAuth'
import { IdentityStore, electronCipher } from './secrets'
import { isPrivateUnlocked, needsPrivateUnlock, deviceFlowScope, resolveAuthOutcome, takePending, hasVisiblePrivateApp, type DeviceFlowMode } from './privateTools'
import { detectInstalled } from './detect'
import { resolveInstalledVersion } from './installedVersion'
import { WriteLog, isAppBusy, mergeRefreshedPlugins, singleFlight } from './inFlight'
import { appImageMatchesAsset } from './identifyAppImage'
import { INSTALLED_VERSION_UNKNOWN, arcdpsPluginHasUpdate, appHasUpdate } from './shared/types'
import {
  isGearLeverInstalled,
  installGearLever,
  openInGearLever,
} from './gearlever'
import { installWindows, installLinux, updateLinux, uninstallWindows, uninstallLinux, downloadFile, HttpStatusError, type DownloadOpts } from './installer'
import { setAutoStart, getAutoStart, refreshAutoStartExec } from './autostart'
import { isProcessRunning } from './process-check'
import { runsWithGame, setUpAfterLinuxInstall } from './runsWithGame'
import { findInstalledAppImage } from './desktopEntry'
import * as fsSync from 'fs'
import * as osSync from 'os'
import * as pathSync from 'path'
import {
  resolveGw2Path,
  defaultAxiamConfigPath,
  defaultGw2Candidates,
  buildArcdpsState,
  installPluginFile,
  pickInstallLocation,
  resolveInstallDir,
  checkArcdpsCoreUpdate,
  detectInstalledPlugins,
  setPluginDisabled,
} from './arcdps'
import { getPluginMeta } from './arcdpsRegistry'

function writeAxiomVersionFile(configDir: string | undefined, version: string | null): void {
  if (process.platform !== 'linux' || !configDir || !version) return
  try {
    const dir = pathSync.join(osSync.homedir(), '.config', configDir)
    fsSync.mkdirSync(dir, { recursive: true })
    fsSync.writeFileSync(pathSync.join(dir, 'axiom-version'), version, 'utf-8')
  } catch { /* ignore */ }
}

let appStates: Record<AppId, AppState> = buildInitialStates()
let lastCheckTime = 0
let arcdpsState: ArcdpsState = { gw2Path: null, gw2PathSource: 'none', overrideError: null, plugins: [] }

// Ordering between user-initiated writes and the slow read-then-write of an
// update check. See electron/inFlight.ts.
const appWrites = new WriteLog()
const arcdpsWrites = new WriteLog()

let identityStore: IdentityStore | null = null
let githubToken: string | null = null
let githubLogin: string | null = null
let githubId: number | null = null
let githubScopes: string[] = []
// Scopes requested per pending device code, so auth-complete knows whether the
// flow asked for repo.
const pendingScopes = new Map<string, string[]>()
// No retry after a private 401/404 until the token changes (privateRelease.ts).
const privateAuthLatch = new AuthFailureLatch()
// Asset file names for downloads whose url (the asset API url) carries none.
const assetNames: Partial<Record<InstallableAppId, string>> = {}
let unlocked = false
// Testers added in AxiAdmin (hashed ids in an axi-config flag); null until main wires it.
let remote: RemoteAllowlist | null = null

function visible(meta: AppMeta): boolean {
  return isAppVisible(meta, githubLogin, remote?.allows(meta.id) ?? false)
}

function visibleStates(): AppState[] {
  return visibleAppStates(Object.values(appStates), githubLogin, id => remote?.allows(id) ?? false)
}

function githubStatus(): import('./shared/types').GithubAuthState {
  return {
    signedIn: githubToken != null,
    login: githubLogin,
    unlocked,
    canUnlockPrivate: githubToken != null && needsPrivateUnlock(githubLogin, githubScopes),
  }
}

function pushGithubStatus(win: BrowserWindow): void {
  win.webContents.send('github:status-updated', githubStatus())
}

async function getIdentityStore(): Promise<IdentityStore> {
  if (!identityStore) {
    const cipher = await electronCipher()
    identityStore = new IdentityStore(pathSync.join(app.getPath('userData'), 'github-identity.json'), cipher)
  }
  return identityStore
}

/** Numeric GitHub user id for the Axi access check; null when signed out or not yet known. */
export function getGithubId(): number | null { return githubId }

function applyIdentity(token: string | null, login: string | null, id: number | null = null, scopes: string[] = []): void {
  githubToken = token
  githubLogin = login
  githubId = id
  githubScopes = scopes
  unlocked = isPrivateUnlocked(login)
  void remote?.setGithubId(id)
}

export function getLastCheckTime(): number { return lastCheckTime }

export function hasAnyUpdates(): boolean {
  const appsHave = Object.entries(appStates).some(([id, s]) => {
    const meta = APP_META[id as AppId]
    if (!visible(meta)) return false
    return appHasUpdate(s.installedVersion, s.latestVersion)
  })
  const arcdpsHave = arcdpsState.plugins.some(arcdpsPluginHasUpdate)
  return appsHave || arcdpsHave
}

function pushArcdps(win: BrowserWindow): void {
  win.webContents.send('arcdps:state-updated', arcdpsState)
}

function setArcdpsPlugin(win: BrowserWindow, id: string, patch: Partial<ArcdpsState['plugins'][number]>): void {
  arcdpsWrites.record(id)
  arcdpsState = {
    ...arcdpsState,
    plugins: arcdpsState.plugins.map(p => p.id === id ? { ...p, ...patch } : p),
  }
  pushArcdps(win)
}

async function refreshArcdps(win: BrowserWindow): Promise<void> {
  // Snapshot before the first read: everything below (config, disk scan, the
  // GitHub round-trips) describes the world as of this moment.
  const token = arcdpsWrites.begin()
  const cfg = readConfig()
  const resolved = resolveGw2Path({
    override: cfg.arcdps.gw2PathOverride,
    axiamConfigPath: defaultAxiamConfigPath(),
    candidates: defaultGw2Candidates(),
  })
  const rebuilt = await buildArcdpsState({
    gw2Path: resolved.path,
    gw2PathSource: resolved.source,
    overrideError: resolved.overrideError,
    recordedInstalls: cfg.arcdps.plugins,
    fetchRelease: (repo, pattern) => fetchLatestRelease(repo, pattern, {
      includePrerelease: cfg.allowPrereleasePlugins,
      token: githubToken,
    }),
    fetchCoreMd5: async (dll) => {
      // Use Electron's net.fetch (Chromium stack) rather than undici: it honors
      // the system proxy and OS trust store, and soft-fails cert revocation like
      // Chrome does. deltaconnected.com sits behind Cloudflare, and undici was
      // hard-failing the TLS handshake on machines that can't reach the cert's
      // OCSP/CRL endpoint (e.g. a Pi-hole in the DNS path) — where a browser
      // connects fine.
      const r = await checkArcdpsCoreUpdate(dll, (url, init) => net.fetch(url, init))
      // Failure leaves upToDate unknown and the update dot dark, so record WHY
      // (network vs local, plus the underlying detail) to make it diagnosable.
      if (!r.ok) log.warn(`[arcdps] core md5 check failed (${r.reason}) for ${dll}: ${r.detail}`)
      return r
    },
  })
  // Seconds have passed. Anything the user installed in the meantime is newer
  // than this scan, even if it already finished — don't write it back to the
  // pre-install state the scan saw.
  arcdpsState = mergeRefreshedPlugins(arcdpsState, rebuilt, arcdpsWrites.touchedSince(token))
  log.info(`[arcdps] refreshed gw2=${resolved.path ?? 'none'} (${resolved.source}) ` +
    arcdpsState.plugins.map(p => `${p.id}=${p.localBuild ? 'local' : p.upToDate === null ? '?' : p.upToDate ? 'ok' : 'UPDATE'}${p.disabled ? '(disabled)' : ''}`).join(' '))
  pushArcdps(win)
}

// One update check at a time: callers that ask while one runs share it.
let checkWin: BrowserWindow | null = null
const checkUpdates = singleFlight(() => doCheckUpdates(checkWin!))

export function runCheckUpdates(win: BrowserWindow): Promise<void> {
  checkWin = win
  return checkUpdates()
}

/**
 * Check one app's latest release and write it back. Skips an app that's
 * mid-install: overwriting its status with 'checking'/'idle' hides the progress
 * bar and re-shows the Update button. `before` is the app's state before this
 * check, used to keep the last good result when GitHub rate-limits us.
 */
async function checkOneApp(
  win: BrowserWindow,
  appId: AppId,
  meta: InstallableAppMeta,
  before: AppState | undefined,
  allowPrereleaseApps: boolean,
): Promise<void> {
  if (isAppBusy(appStates[appId].status)) return
  const token = appWrites.begin()
  setState(win, appId, { status: 'checking' }, true)
  const platform = process.platform === 'win32' ? 'win' : 'linux'
  const pattern = meta.assetPattern[platform]
  let release: ReleaseInfo | null
  let notice: string | undefined
  if (meta.private) {
    const checked = await resolvePrivateRelease({
      appId, name: meta.name, repo: meta.repo, assetPattern: pattern,
      token: githubToken, scopes: githubScopes, latch: privateAuthLatch,
    })
    release = checked.release
    notice = checked.notice
  } else {
    const checked = await checkLatestRelease(meta.repo, pattern, { includePrerelease: allowPrereleaseApps || meta.prerelease === true, token: githubToken })
    if (checked.kind === 'rate-limited') {
      // A refused check learned nothing: keep the update the last good check
      // found, and say why this one came back empty-handed.
      release = before?.latestVersion && before.downloadUrl ? { version: before.latestVersion, downloadUrl: before.downloadUrl } : null
      notice = rateLimitMessage(checked.resetAt, githubToken != null)
    } else {
      release = checked.kind === 'ok' ? checked.release : null
    }
  }
  const detected = await detectInstalled(meta.name, meta.configDir)
  // The fetches above took seconds. If the user hit Install or Update in that
  // window this whole result is stale — bail before it can write the version
  // it saw back over the one the install just recorded.
  if (appWrites.touchedSince(token)(appId)) return
  // Kept in step with the downloadUrl set below: a check with no matching
  // release must not leave an older asset name for install to pick up.
  if (release?.assetName) assetNames[appId as InstallableAppId] = release.assetName
  else delete assetNames[appId as InstallableAppId]
  const cfg = readConfig()
  const stored = cfg.apps[appId as InstallableAppId]?.installedVersion ?? null

  // A generically-named AppImage (e.g. a manual `axivale.appimage`) yields the
  // unknown-version sentinel. If that exact file is the current release asset,
  // pin the installed version to the release and persist it so later checks are
  // instant and the app tracks updates like every other one.
  let installedVersion = resolveInstalledVersion(detected.version, stored)
  if (
    detected.version === INSTALLED_VERSION_UNKNOWN &&
    detected.appImagePath &&
    release &&
    appImageMatchesAsset(detected.appImagePath, release.assetSize, release.assetDigest)
  ) {
    installedVersion = release.version
    setInstalledVersion(appId as InstallableAppId, release.version)
    writeAxiomVersionFile(meta.configDir, release.version)
  } else if (detected.version !== INSTALLED_VERSION_UNKNOWN) {
    setInstalledVersion(appId as InstallableAppId, installedVersion)
  }
  setState(win, appId, {
    status: 'idle',
    installedVersion,
    latestVersion: release?.version ?? null,
    downloadUrl: release?.downloadUrl ?? null,
    notice,
  }, true)
}

/**
 * Check a single app, from its row's menu. A full check already running covers
 * this app, so join it rather than fetching the same release twice.
 */
export async function runCheckAppUpdate(win: BrowserWindow, appId: InstallableAppId): Promise<void> {
  const full = checkUpdates.running()
  if (full) return full
  const meta = APP_META[appId]
  if (!meta || !isInstallable(meta) || !visible(meta)) return
  await checkOneApp(win, appId, meta, { ...appStates[appId] }, readConfig().allowPrereleaseApps)
  // An opted-in app installs the update this check just found.
  void runAutoUpdates(win)
}

async function doCheckUpdates(win: BrowserWindow): Promise<void> {
  const before = { ...appStates }
  // arcdps first: its core check is a single cheap md5 fetch, while the app
  // loop below is seven sequential GitHub round-trips. Checking arcdps last
  // meant the update dot could lag the window by many seconds at startup —
  // long enough to read "no updates" and move on.
  await refreshArcdps(win)
  const allowPrereleaseApps = readConfig().allowPrereleaseApps
  for (const [id, meta] of Object.entries(APP_META)) {
    const appId = id as AppId
    if (!isInstallable(meta)) continue
    if (!visible(meta)) continue
    await checkOneApp(win, appId, meta, before[appId], allowPrereleaseApps)
  }
  lastCheckTime = Date.now()

  // Send notifications for newly discovered updates
  const cfg = readConfig()
  if (cfg.notifyOnUpdates && Notification.isSupported()) {
    for (const [id] of Object.entries(APP_META)) {
      const appId = id as AppId
      const prev = before[appId]
      const curr = appStates[appId]
      const hadUpdate = appHasUpdate(prev?.installedVersion, prev?.latestVersion)
      const hasUpdate = appHasUpdate(curr?.installedVersion, curr?.latestVersion)
      // An opted-in app is about to update itself; doAutoUpdates announces that.
      const auto = id !== 'axitools' && isAutoUpdateOn(cfg, appId as InstallableAppId)
      if (!hadUpdate && hasUpdate && !auto) {
        new Notification({
          title: 'AxiOM — Update Available',
          body: `${curr.id} ${curr.latestVersion} is available`,
        }).show()
      }
    }
  }

  // Not awaited: installs take minutes, and the check's callers only want the
  // versions. Each finished install redraws the tray dot itself.
  void runAutoUpdates(win)
}

function buildInitialStates(): Record<AppId, AppState> {
  const cfg = readConfig()
  const states: Partial<Record<AppId, AppState>> = {}
  for (const [id, meta] of Object.entries(APP_META)) {
    const appId = id as AppId
    const installedVersion = isInstallable(meta)
      ? (cfg.apps[appId as InstallableAppId]?.installedVersion ?? null)
      : null
    states[appId] = {
      id: appId,
      installedVersion,
      latestVersion: null,
      downloadUrl: null,
      status: 'idle',
      autoUpdate: isInstallable(meta) ? isAutoUpdateOn(cfg, appId as InstallableAppId) : undefined,
      autoUpdateAll: isInstallable(meta) ? cfg.autoUpdateAll : undefined,
    }
  }
  return states as Record<AppId, AppState>
}

/**
 * After an app appears, make sure it gets a version: wait for a check already
 * running (it may reach the app, now visible, on its own), then check again only
 * for an app that still has none. Sign-in starts a check and makes the app
 * appear at the same moment; this keeps that to one check.
 */
export async function checkAppearedAfter(
  ids: AppId[],
  running: () => Promise<void> | null,
  latest: (id: AppId) => string | null,
  check: () => Promise<void>,
): Promise<void> {
  const r = running()
  if (r) await r.catch(() => { /* its failure is its own; decide below */ })
  if (ids.some(id => latest(id) === null)) await check()
}

/**
 * Follow the remote allowlist: re-send the visible apps whenever it changes (and
 * tell `onChange`, which redraws the tray dot), and check a newly visible app
 * for updates so it doesn't sit there without a version.
 */
export function setRemoteAllowlist(
  r: RemoteAllowlist | null,
  win: BrowserWindow,
  opts: { checkAppeared?: (ids: AppId[]) => void; onChange?: () => void } = {},
): void {
  remote = r
  if (!r) return
  const onChange = opts.onChange ?? (() => {})
  const checkAppeared = opts.checkAppeared ?? (ids => void checkAppearedAfter(
    ids, () => checkUpdates.running(), id => appStates[id]?.latestVersion ?? null, () => runCheckUpdates(win),
  ).then(onChange).catch(() => { /* next scheduled check retries */ }))
  let shown = new Set(visibleStates().map(s => s.id))
  r.onChange(() => {
    const now = visibleStates()
    const appeared = now.filter(s => !shown.has(s.id) && s.latestVersion === null).map(s => s.id)
    shown = new Set(now.map(s => s.id))
    pushStates(win)
    onChange()
    if (appeared.length) checkAppeared(appeared)
  })
}

function pushStates(win: BrowserWindow): void {
  win.webContents.send('axiom:states-updated', visibleStates())
}

// `fromCheck` marks a write as belonging to a background update check rather
// than to something the user asked for, so it doesn't count as a write the
// check itself has to yield to.
function setState(win: BrowserWindow, appId: AppId, patch: Partial<AppState>, fromCheck = false): void {
  if (!fromCheck) appWrites.record(appId)
  appStates[appId] = { ...appStates[appId], ...patch }
  pushStates(win)
}

/**
 * Install or update one app: the Update button and unattended updates both land
 * here. Resolves once the app is idle again; check its state for the outcome.
 */
async function installApp(win: BrowserWindow, appId: InstallableAppId): Promise<void> {
  const meta = APP_META[appId]
  if (!isInstallable(meta)) return
  if (!visible(meta)) return
  const { downloadUrl } = appStates[appId]
  if (!downloadUrl) return
  if (isAppBusy(appStates[appId].status)) return

  const isUpdate = !!appStates[appId].installedVersion

  // Private entries download through the asset API with the user's token;
  // public downloads stay anonymous (assetDownloadHeaders returns undefined).
  // Token captured once: the install awaits for a long time, and the live
  // value may be a different (or no) sign-in by the time it fails.
  const installToken = githubToken
  const headers = assetDownloadHeaders(downloadUrl, installToken)
  if (meta.private && !headers) {
    setState(win, appId, { notice: signInAgainMessage(meta.name) })
    return
  }
  // A private asset's API url ends in a numeric id, so the real filename must
  // come from the release check; never fall back to the url basename.
  if (meta.private && !assetNames[appId]) {
    setState(win, appId, { notice: `Couldn't find the ${meta.name} download. Check for updates and try again.` })
    return
  }
  const dl: DownloadOpts = { headers, filename: meta.private ? assetNames[appId] : undefined }

  if (process.platform === 'linux' && !isUpdate && !isGearLeverInstalled()) {
    setState(win, appId, { gearLeverMissing: true })
    return
  }

  setState(win, appId, { status: 'downloading', downloadProgress: { percent: 0, bytesReceived: 0, totalBytes: 0 } })
  try {
    if (process.platform === 'win32') {
      await installWindows(
        downloadUrl,
        (p) => setState(win, appId, { downloadProgress: p }),
        () => setState(win, appId, { status: 'installing', downloadProgress: undefined }),
        dl,
      )
      const newVersion = appStates[appId].latestVersion
      setInstalledVersion(appId, newVersion)
      writeAxiomVersionFile(meta.configDir, newVersion)
      setState(win, appId, { status: 'idle', installedVersion: newVersion, notice: undefined })
    } else {
      setState(win, appId, { status: 'installing' })
      if (isUpdate) {
        await updateLinux(meta.name, appId, downloadUrl, (p) => setState(win, appId, { downloadProgress: p }), dl)
      } else {
        const appImagePath = await installLinux(downloadUrl, (p) => setState(win, appId, { downloadProgress: p }), dl)
        openInGearLever(appImagePath)
      }
      if (runsWithGame(appId)) setUpAfterLinuxInstall(findInstalledAppImage(meta.name))
      const newVersion = appStates[appId].latestVersion
      setInstalledVersion(appId, newVersion)
      writeAxiomVersionFile(meta.configDir, newVersion)
      setState(win, appId, { status: 'idle', installedVersion: newVersion, downloadProgress: undefined, notice: undefined })
    }
    onAppsChanged?.()
  } catch (err) {
    // Only the first hop (the api.github.com asset request) says anything
    // about our token; a failure at the storage host does not.
    if (meta.private && err instanceof HttpStatusError && err.hop === 0 && (err.status === 401 || err.status === 404)) {
      if (installToken) privateAuthLatch.trip(appId, installToken)
      setState(win, appId, { status: 'idle', downloadProgress: undefined, downloadUrl: null, notice: signInAgainMessage(meta.name) })
      return
    }
    setState(win, appId, { status: 'error', errorMessage: String(err) })
  }
}

let autoUpdateWin: BrowserWindow | null = null
const autoUpdates = singleFlight(() => doAutoUpdates(autoUpdateWin!))

/** Install every opted-in app's waiting update, one at a time. Safe to call often. */
export function runAutoUpdates(win: BrowserWindow): Promise<void> {
  autoUpdateWin = win
  return autoUpdates()
}

async function doAutoUpdates(win: BrowserWindow): Promise<void> {
  const cfg = readConfig()
  const ids = pickAutoUpdates(visibleStates(), id => isAutoUpdateOn(cfg, id))
  for (const appId of ids) {
    const meta = APP_META[appId]
    if (!isInstallable(meta)) continue
    // The poll's isRunning can lag a launch by a few seconds; ask again right
    // before replacing files. A running app is retried when it closes.
    if (await isProcessRunning(meta.name, { exact: meta.native })) continue
    const target = appStates[appId].latestVersion
    log.info(`[auto-update] ${appId} ${appStates[appId].installedVersion} -> ${target}`)
    await installApp(win, appId)
    const after = appStates[appId]
    const ok = after.status === 'idle' && after.installedVersion === target
    log.info(`[auto-update] ${appId} ${ok ? 'updated' : `failed: ${after.errorMessage ?? after.notice ?? 'unknown'}`}`)
    if (ok && readConfig().notifyOnUpdates && Notification.isSupported()) {
      new Notification({ title: 'AxiOM — App Updated', body: `${meta.name} updated to ${target}` }).show()
    }
  }
}

// Redraws the tray dot after an install; set by registerIpcHandlers.
let onAppsChanged: (() => void) | undefined

export function registerIpcHandlers(win: BrowserWindow, onCheckComplete?: () => void, onIdentityChanged?: () => void): void {
  onAppsChanged = onCheckComplete
  void (async () => {
    try {
      const store = await getIdentityStore()
      const saved = store.load()
      if (saved) {
        // Files written before the unlock flow carry no scopes; they were read:user.
        const scopes = saved.scopes ?? scopeList(SCOPE_BASIC)
        applyIdentity(saved.token, saved.login, saved.id ?? null, scopes)
        pushGithubStatus(win)
        pushStates(win)
        onIdentityChanged?.()
        // Fetch AxiAdmin's (and every visible app's) release now rather than
        // waiting for the next scheduled check.
        // Only a login that sees a private app needs this extra check; for
        // everyone else main.ts's did-finish-load check is the only one.
        if (hasVisiblePrivateApp(saved.login)) {
          void runCheckUpdates(win).then(() => onCheckComplete?.()).catch(() => { /* next scheduled check retries */ })
        }
        if (saved.id == null) {
          // Signed in before the access check existed: backfill the numeric id
          // once. Fails open; the next launch retries.
          try {
            const user = await fetchGithubUser(saved.token)
            if (githubToken === saved.token) { // not signed out / replaced meanwhile
              store.save({ token: saved.token, login: saved.login, id: user.id, scopes })
              applyIdentity(saved.token, saved.login, user.id, scopes)
              onIdentityChanged?.()
            }
          } catch { /* offline or rejected token: leave the id unset */ }
        }
      }
    } catch { /* no stored identity / safeStorage unavailable */ }
  })()

  ipcMain.handle('github:status', () => githubStatus())

  ipcMain.handle('github:auth-begin', async (_e, rawMode?: unknown) => {
    const mode: DeviceFlowMode = rawMode === 'unlock' ? 'unlock' : 'sign-in'
    // Throws for 'unlock' unless the signed-in login is on a private entry's
    // allowlist, so no other account is ever asked for the repo scope.
    const scope = deviceFlowScope(mode, githubLogin, githubScopes)
    const begin = await beginDeviceAuth(GITHUB_DEVICE_CLIENT_ID, fetch, scope)
    pendingScopes.set(begin.deviceCode, scopeList(scope))
    try {
      await shell.openExternal(begin.verificationUri)
    } catch (err) {
      pendingScopes.delete(begin.deviceCode)
      throw err
    }
    return {
      userCode: begin.userCode,
      verificationUri: begin.verificationUri,
      deviceCode: begin.deviceCode,
      interval: begin.interval,
      expiresIn: begin.expiresIn,
    }
  })

  ipcMain.handle('github:auth-complete', async (_e, deviceCode: string, interval: number, expiresIn: number) => {
    try {
      // Consume the entry first so no error path leaks it; unknown or already
      // used codes are refused before polling.
      const requested = takePending(pendingScopes, deviceCode)
      if (requested == null) return { ok: false, error: 'This GitHub sign-in is no longer valid. Start again.' }
      const token = await pollForToken(GITHUB_DEVICE_CLIENT_ID, deviceCode, {
        intervalSeconds: interval, expiresInSeconds: expiresIn,
      })
      let user: Awaited<ReturnType<typeof fetchGithubUser>> | null = null
      let fallbackLogin: string | undefined
      try {
        user = await fetchGithubUser(token)
      } catch {
        // An unlock gets no fallback; a plain sign-in falls back to the login-only lookup.
        if (!requested.includes('repo')) fallbackLogin = await fetchGithubLogin(token)
      }
      const outcome = resolveAuthOutcome({ requested, user, fallbackLogin })
      if (!outcome.ok) return { ok: false, error: outcome.error }
      const { login, id, scopes } = outcome
      const store = await getIdentityStore()
      // An unlock's repo-scoped token replaces the stored read:user one.
      store.save({ token, login, ...(id != null ? { id } : {}), scopes })
      applyIdentity(token, login, id, scopes)
      pushGithubStatus(win)
      onIdentityChanged?.()
      await runCheckUpdates(win) // populate axivale immediately if now unlocked
      onCheckComplete?.()
      return { ok: true, login }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('github:sign-out', async () => {
    const store = await getIdentityStore()
    store.clear()
    applyIdentity(null, null)
    privateAuthLatch.clear()
    for (const k of Object.keys(assetNames)) delete assetNames[k as InstallableAppId]
    // Drop any private app from the visible state so it disappears immediately.
    for (const [id, meta] of Object.entries(APP_META)) {
      if (!visible(meta)) {
        setState(win, id as AppId, { installedVersion: null, latestVersion: null, downloadUrl: null, status: 'idle', notice: undefined })
      }
    }
    pushGithubStatus(win)
    onCheckComplete?.()
    return githubStatus()
  })

  ipcMain.handle('axiom:get-states', () => visibleStates())

  ipcMain.handle('axiom:get-config', () => readConfig())
  ipcMain.handle('axiom:set-config', (_e, patch: Partial<ReturnType<typeof readConfig>>) => {
    patchConfig(patch)
    if ('trayBadge' in patch) onCheckComplete?.()
    if ('autoUpdateAll' in patch) {
      const cfg = readConfig()
      for (const [id, meta] of Object.entries(APP_META)) {
        if (!isInstallable(meta)) continue
        const appId = id as InstallableAppId
        setState(win, appId, { autoUpdate: isAutoUpdateOn(cfg, appId), autoUpdateAll: cfg.autoUpdateAll })
      }
      // Switching it on installs any update already waiting.
      if (cfg.autoUpdateAll) void runAutoUpdates(win)
    }
    return readConfig()
  })

  ipcMain.handle('axiom:get-auto-start', () => getAutoStart())
  ipcMain.handle('axiom:set-auto-start', (_e, enabled: boolean) => {
    setAutoStart(enabled)
    patchConfig({ autoStart: enabled })
  })

  ipcMain.handle('axiom:check-updates', async () => {
    await runCheckUpdates(win)
    onCheckComplete?.()
  })

  ipcMain.handle('axiom:check-app-update', async (_e, appId: InstallableAppId) => {
    await runCheckAppUpdate(win, appId)
    onCheckComplete?.()
  })

  ipcMain.handle('arcdps:get-state', () => arcdpsState)

  ipcMain.handle('arcdps:check-updates', async () => {
    await refreshArcdps(win)
    onCheckComplete?.()
  })

  ipcMain.handle('arcdps:set-gw2-path', async (_e, p: string | null) => {
    const cfg = readConfig()
    patchConfig({ arcdps: { ...cfg.arcdps, gw2PathOverride: p } })
    await refreshArcdps(win)
  })

  ipcMain.handle('arcdps:pick-gw2-folder', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Select Guild Wars 2 install folder',
      properties: ['openDirectory'],
      defaultPath: arcdpsState.gw2Path ?? undefined,
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  ipcMain.handle('arcdps:install', async (_e, id: string) => {
    const meta = getPluginMeta(id)
    if (!meta) return
    const current = arcdpsState
    if (!current.gw2Path) return
    const plugin = current.plugins.find(p => p.id === id)
    if (!plugin?.downloadUrl) return
    if (plugin.status === 'downloading' || plugin.status === 'installing') return

    if (await isProcessRunning('Gw2-64')) {
      setArcdpsPlugin(win, id, { status: 'error', errorMessage: 'Close Guild Wars 2 before updating arcdps plugins.' })
      return
    }

    // Install where the plugin is already detected; otherwise the preferred
    // default for this GW2 install (addons/ only when Nexus is present).
    const location = pickInstallLocation(meta.locations, current.gw2Path, plugin.installedDir)
    const installDirAbs = resolveInstallDir(current.gw2Path, location.dir)
    // Overwrite the exact file we detected (its real name may differ from the
    // location's canonical installFilename — e.g. Unofficial Extras ships as
    // arcdps_unofficial_extras.dll but installs canonically as Unofficial_Extras.dll).
    // Writing the canonical name beside the detected one stranded the old copy,
    // so detection kept finding a stale DLL and re-reported "update available".
    const targetName = (plugin.installed && plugin.installedFilename) || location.installFilename
    const targetPath = pathSync.join(installDirAbs, targetName)

    setArcdpsPlugin(win, id, {
      status: 'downloading',
      errorMessage: undefined,
      downloadProgress: { percent: 0, bytesReceived: 0, totalBytes: 0 },
    })
    try {
      await installPluginFile({
        targetPath,
        downloadUrl: plugin.downloadUrl,
        download: (url, dest) => downloadFile(url, dest, (p) => setArcdpsPlugin(win, id, { downloadProgress: p })),
      })
      // Collapse redundant copies of this same plugin left in the folder under a
      // different accepted name (e.g. an old arcdps_unofficial_extras.dll beside
      // the file we just wrote). Otherwise detection can keep picking the stale
      // one. Scoped to this location's own dllPattern, so only same-plugin copies
      // are touched — best-effort.
      let siblings: string[] = []
      try { siblings = fsSync.readdirSync(installDirAbs) } catch { /* dir just written, but be safe */ }
      for (const file of siblings) {
        if (file === targetName) continue
        if (!location.dllPattern.test(file)) continue
        try { fsSync.rmSync(pathSync.join(installDirAbs, file)) } catch { /* best-effort */ }
      }
      const cfg = readConfig()
      const newTag = plugin.latestTag
      patchConfig({
        arcdps: {
          ...cfg.arcdps,
          plugins: {
            ...cfg.arcdps.plugins,
            [id]: { installedTag: newTag, installedAt: new Date().toISOString() },
          },
        },
      })
      setArcdpsPlugin(win, id, {
        status: 'idle',
        installed: true,
        installedDir: location.dir,
        installedFilename: targetName,
        installedTag: newTag,
        installedAt: new Date().toISOString(),
        upToDate: true,
        localBuild: false,
        downloadProgress: undefined,
      })
      onCheckComplete?.()
    } catch (err) {
      setArcdpsPlugin(win, id, { status: 'error', errorMessage: String(err), downloadProgress: undefined })
    }
  })

  ipcMain.handle('arcdps:set-disabled', async (_e, id: string, disabled: boolean) => {
    const current = arcdpsState
    if (!current.gw2Path) return
    const plugin = current.plugins.find(p => p.id === id)
    if (!plugin?.installed) return
    if (plugin.status === 'downloading' || plugin.status === 'installing') return

    if (await isProcessRunning('Gw2-64')) {
      setArcdpsPlugin(win, id, { status: 'error', errorMessage: 'Close Guild Wars 2 before enabling or disabling arcdps plugins.' })
      return
    }

    // Re-detect so we act on the real file on disk (path, current suffix)
    // rather than trusting possibly-stale state.
    const det = detectInstalledPlugins(current.gw2Path).find(d => d.id === id)
    if (!det) {
      setArcdpsPlugin(win, id, { status: 'error', errorMessage: 'Plugin file not found on disk.' })
      return
    }
    try {
      setPluginDisabled(det, disabled)
      setArcdpsPlugin(win, id, { status: 'idle', errorMessage: undefined })
      await refreshArcdps(win)
      onCheckComplete?.()
    } catch (err) {
      setArcdpsPlugin(win, id, { status: 'error', errorMessage: String(err) })
    }
  })

  ipcMain.handle('axiom:install', (_e, appId: InstallableAppId) => installApp(win, appId))

  ipcMain.handle('axiom:set-auto-update', (_e, appId: InstallableAppId, enabled: boolean) => {
    if (!isInstallable(APP_META[appId])) return
    setAppAutoUpdate(appId, enabled)
    setState(win, appId, { autoUpdate: isAutoUpdateOn(readConfig(), appId) })
    // Opting in while an update is already waiting installs it now, not in 30 minutes.
    if (enabled) void runAutoUpdates(win)
  })

  const AXITOOLS_INVITE_URL = 'https://discord.com/oauth2/authorize?client_id=1433732142629912626&permissions=8&integration_type=0&scope=bot'

  ipcMain.handle('axiom:launch', async (_e, appId: AppId) => {
    if (appId === 'axitools') {
      shell.openExternal(AXITOOLS_INVITE_URL)
      return
    }
    activateHyperMode()
    const meta = APP_META[appId]
    if (!isInstallable(meta)) return
    setState(win, appId, { status: 'launching' })
    setTimeout(() => setState(win, appId, { status: 'idle' }), 3000)
    if (process.platform === 'linux') {
      const { spawn } = await import('child_process')
      const os = await import('os')
      const pathMod = await import('path')
      // Prefer gtk-launch with GearLever's .desktop file — it applies the correct
      // Exec flags (DESKTOPINTEGRATION=1, --no-sandbox) that Electron AppImages need
      const desktopFile = pathMod.join(os.homedir(), '.local', 'share', 'applications', `${appId}.desktop`)
      const fs = await import('fs')
      if (fs.existsSync(desktopFile)) {
        // Use systemd-run to launch in a fresh user scope, escaping AxiOM's cgroup.
        // This matches how DE app launchers work and avoids GPU sandbox failures in
        // newer Electron versions (37+) when launched from a terminal cgroup.
        spawn('systemd-run', ['--user', '--scope', '--', 'env', '-u', 'VITE_DEV_SERVER_URL', 'gtk-launch', appId], { detached: true, stdio: 'ignore' }).unref()
        return
      }
      // Fallback: spawn AppImage directly
      const searchDirs = [
        pathMod.join(os.homedir(), 'AppImages'),
        pathMod.join(os.homedir(), 'Applications'),
        pathMod.join(os.homedir(), 'Downloads'),
        pathMod.join(os.homedir(), '.local', 'bin'),
        os.homedir(),
      ]
      for (const dir of searchDirs) {
        try {
          const files = fs.readdirSync(dir)
          const appImage = files.find(f => f.toLowerCase().endsWith('.appimage') && f.toLowerCase().includes(meta.name.toLowerCase()))
          if (appImage) {
            spawn(pathMod.join(dir, appImage), [], { detached: true, stdio: 'ignore' }).unref()
            break
          }
        } catch { /* ignore */ }
      }
    } else {
      const { execSync, spawn } = await import('child_process')
      try {
        if (await isProcessRunning(meta.name, { exact: meta.native })) {
          console.log(`[launch] ${meta.name}: running — trying to focus an existing window`)
          // Emit FOCUSED only when we actually find+raise a real window. A headless
          // instance has no MainWindowHandle, so nothing matches and we fall through
          // to a normal launch — its single-instance lock then opens a window.
          const focusPs = `
$sig = '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);'
$api = Add-Type -MemberDefinition $sig -Name WinApi -Namespace Native -PassThru
$proc = Get-Process -Name '${meta.name}' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($proc) {
  $h = $proc.MainWindowHandle
  if ($api::IsIconic($h)) { [void]$api::ShowWindowAsync($h, 9) }
  [void]$api::SetForegroundWindow($h)
  Write-Output 'FOCUSED'
}`.replace(/\r?\n/g, '; ')
          let focused = false
          try {
            const out = execSync(`powershell -NoProfile -NonInteractive -Command "${focusPs.replace(/"/g, '\\"')}"`, { timeout: 5000 }).toString()
            focused = out.includes('FOCUSED')
          } catch (err) {
            console.error(`[launch] ${meta.name}: focus failed:`, err)
          }
          if (focused) return
          console.log(`[launch] ${meta.name}: no focusable window (headless?) — launching one`)
          // fall through to resolve the install path and spawn a windowed instance
        }
        console.log(`[launch] ${meta.name}: querying registry`)
        const ps = `(Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*${meta.name}*' } | Select-Object -First 1 DisplayName, DisplayVersion, InstallLocation, DisplayIcon, UninstallString | ConvertTo-Json -Compress)`
        const raw = execSync(`powershell -NoProfile -NonInteractive -Command "${ps}"`, { encoding: 'utf8', timeout: 15000 }).trim()
        console.log(`[launch] ${meta.name}: registry result:`, raw || '(empty)')
        if (!raw) return
        const entry = JSON.parse(raw)
        const loc = entry.InstallLocation?.trim()
        const icon = entry.DisplayIcon?.split(',')[0]?.trim()
        console.log(`[launch] ${meta.name}: InstallLocation=${loc} DisplayIcon=${icon}`)
        const { readdirSync, existsSync, statSync } = await import('fs')
        const pathMod = await import('path')
        let target: string | undefined
        if (icon && existsSync(icon) && icon.toLowerCase().endsWith('.exe')) {
          target = icon
        } else if (loc && existsSync(loc) && statSync(loc).isDirectory()) {
          const exes = readdirSync(loc).filter(f => f.endsWith('.exe') && !/uninstall/i.test(f))
          const preferred = exes.find(f => f.toLowerCase() === `${meta.name.toLowerCase()}.exe`) ?? exes[0]
          if (preferred) target = pathMod.join(loc, preferred)
        }
        console.log(`[launch] ${meta.name}: target=${target}`)
        if (!target) return
        const cwd = pathMod.dirname(target)
        const childEnv = { ...process.env }
        delete childEnv.VITE_DEV_SERVER_URL
        delete childEnv.ELECTRON_RUN_AS_NODE
        delete childEnv.ELECTRON_NO_ATTACH_CONSOLE
        delete childEnv.NODE_OPTIONS
        const child = spawn(target, [], { detached: true, stdio: 'ignore', cwd, env: childEnv, windowsHide: false })
        child.on('error', (err) => console.error(`[launch] ${meta.name}: spawn error:`, err))
        child.unref()
      } catch (e) {
        console.error(`[launch] ${meta.name}: failed:`, e)
      }
    }
  })

  ipcMain.handle('axiom:uninstall', async (_e, appId: InstallableAppId) => {
    const meta = APP_META[appId]
    if (!isInstallable(meta)) return
    setState(win, appId, { status: 'deleting' })
    try {
      if (process.platform === 'win32') {
        await uninstallWindows(meta.name)
      } else {
        const fs = await import('fs')
        const os = await import('os')
        const pathMod = await import('path')
        const { execFile } = await import('child_process')
        const { promisify } = await import('util')
        const execFileAsync = promisify(execFile)
        const searchDirs = [
          pathMod.join(os.homedir(), 'AppImages'),
          pathMod.join(os.homedir(), 'Applications'),
          pathMod.join(os.homedir(), 'Downloads'),
          pathMod.join(os.homedir(), '.local', 'bin'),
          os.homedir(),
        ]
        for (const dir of searchDirs) {
          try {
            const files = fs.readdirSync(dir)
            const appImage = files.find(f => f.toLowerCase().endsWith('.appimage') && f.toLowerCase().includes(meta.name.toLowerCase()))
            if (appImage) {
              // AxiDPS restores arcdps as d3d11.dll and stops its launcher on --uninstall.
              if (appId === 'axidps') {
                try { await execFileAsync(pathMod.join(dir, appImage), ['--uninstall'], { timeout: 30_000 }) }
                catch (e) { console.error('[uninstall] axidps --uninstall failed:', e) }
              }
              uninstallLinux(pathMod.join(dir, appImage)); break
            }
          } catch { /* ignore */ }
        }
      }
      setInstalledVersion(appId, null)
      if (process.platform === 'linux' && meta.configDir) {
        try {
          fsSync.unlinkSync(pathSync.join(osSync.homedir(), '.config', meta.configDir, 'axiom-version'))
        } catch { /* ignore */ }
      }
      setState(win, appId, { status: 'idle', installedVersion: null })
    } catch (err) {
      setState(win, appId, { status: 'error', errorMessage: String(err) })
    }
  })

  ipcMain.handle('axiom:install-gear-lever', async (_e, appId: InstallableAppId) => {
    setState(win, appId, { status: 'installing', gearLeverMissing: false })
    try {
      await installGearLever((chunk) => win.webContents.send('axiom:gear-lever-progress', chunk))
      setState(win, appId, { status: 'idle', gearLeverMissing: false })
    } catch (err) {
      setState(win, appId, { status: 'error', errorMessage: String(err) })
    }
  })

  ipcMain.handle('axiom:open-gear-lever-flathub', () => {
    shell.openExternal('https://flathub.org/apps/it.mijorus.gearlever')
  })

  ipcMain.handle('axiom:open-external', (_e, url: string) => {
    shell.openExternal(url)
  })

  ipcMain.handle('axiom:copy-text', (_e, text: string) => {
    clipboard.writeText(text)
  })

  type SelfUpdateStatus = 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'ready' | 'error'
  type SelfUpdatePayload = { status: SelfUpdateStatus; version?: string; error?: string }
  // Keep the latest status so a freshly-mounted renderer can pull it. The
  // startup check emits available/ready within ~1s of launch — before React has
  // subscribed — and electron-updater won't re-emit update-downloaded once the
  // update is cached, so a purely event-driven UI would miss the badge until a
  // manual check. Cache + replay closes that gap.
  let lastSelfUpdate: SelfUpdatePayload = { status: 'idle' }
  const pushSelfUpdate = (status: SelfUpdateStatus, extra?: { version?: string; error?: string }) => {
    lastSelfUpdate = { status, ...extra }
    win.webContents.send('axiom:self-update-status', lastSelfUpdate)
  }

  autoUpdater.on('checking-for-update',  ()     => pushSelfUpdate('checking'))
  autoUpdater.on('update-available',     (info) => pushSelfUpdate('available',     { version: info.version }))
  autoUpdater.on('update-not-available', ()     => pushSelfUpdate('not-available'))
  autoUpdater.on('download-progress',    ()     => pushSelfUpdate('downloading'))
  autoUpdater.on('update-downloaded',    (info) => pushSelfUpdate('ready',         { version: info.version }))
  autoUpdater.on('error',                (err)  => pushSelfUpdate('error',         { error: err.message }))
  // The AppImage self-updater moves us to a new versioned path and deletes the
  // old one. Repoint the Linux autostart entry so the app still launches on the
  // next boot instead of pointing at the deleted AppImage.
  autoUpdater.on('appimage-filename-updated', (newPath: string) => refreshAutoStartExec(newPath))

  const FAKE_UPDATE = !!process.env.AXIOM_FAKE_UPDATE
  const FAKE_VERSION = '9.9.9'
  const runFakeSelfUpdate = () => {
    pushSelfUpdate('checking')
    setTimeout(() => pushSelfUpdate('available', { version: FAKE_VERSION }), 1000)
    setTimeout(() => pushSelfUpdate('downloading'), 2000)
    setTimeout(() => pushSelfUpdate('ready', { version: FAKE_VERSION }), 4000)
  }
  if (FAKE_UPDATE) {
    console.log('[fake-update] AXIOM_FAKE_UPDATE=1 — will simulate self-update sequence')
    win.webContents.once('did-finish-load', runFakeSelfUpdate)
  }

  ipcMain.handle('axiom:get-self-update-status', () => lastSelfUpdate)

  ipcMain.handle('axiom:check-self-update', () => {
    if (FAKE_UPDATE) { runFakeSelfUpdate(); return }
    if (app.isPackaged) {
      autoUpdater.checkForUpdates()
    } else {
      pushSelfUpdate('not-available')
    }
  })

  ipcMain.handle('axiom:install-self-update', () => {
    if (FAKE_UPDATE) {
      console.log('[fake-update] would quitAndInstall; resetting to idle')
      pushSelfUpdate('idle')
      return
    }
    autoUpdater.quitAndInstall()
  })

  ipcMain.handle('axiom:browse-files', async (_e, appId: InstallableAppId) => {
    const meta = APP_META[appId]
    if (!isInstallable(meta)) return
    if (process.platform === 'linux') {
      const fs = await import('fs')
      const os = await import('os')
      const pathMod = await import('path')
      const searchDirs = [
        pathMod.join(os.homedir(), 'AppImages'),
        pathMod.join(os.homedir(), 'Applications'),
        pathMod.join(os.homedir(), 'Downloads'),
        pathMod.join(os.homedir(), '.local', 'bin'),
        os.homedir(),
      ]
      for (const dir of searchDirs) {
        try {
          const files = fs.readdirSync(dir)
          const appImage = files.find(f => f.toLowerCase().endsWith('.appimage') && f.toLowerCase().includes(meta.name.toLowerCase()))
          if (appImage) { shell.showItemInFolder(pathMod.join(dir, appImage)); return }
        } catch { /* ignore */ }
      }
    } else {
      const { execSync } = await import('child_process')
      try {
        const ps = `(Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*${meta.name}*' } | Select-Object -First 1).InstallLocation`
        const loc = execSync(`powershell -Command "${ps}"`, { encoding: 'utf8', timeout: 5000 }).trim()
        if (loc) shell.openPath(loc)
      } catch { /* ignore */ }
    }
  })

  ipcMain.handle('axiom:get-version', () => app.getVersion())

  ipcMain.on('axiom:quit', () => {
    app.quit()
  })

  const POLL_NORMAL_MS = 3000
  const POLL_HYPER_MS = 500
  const HYPER_DURATION_MS = 10000

  let hyperModeUntil = 0
  let pollTimer: ReturnType<typeof setTimeout> | null = null

  function activateHyperMode() {
    hyperModeUntil = Date.now() + HYPER_DURATION_MS
  }

  async function pollRunningStates() {
    const entries = Object.entries(APP_META).filter(([id, meta]) => {
      const appId = id as AppId
      return isInstallable(meta) && appStates[appId].installedVersion
    })
    await Promise.all(entries.map(async ([id, meta]) => {
      const appId = id as AppId
      const running = await isProcessRunning(meta.name, { exact: isInstallable(meta) && meta.native })
      if (running !== appStates[appId].isRunning) {
        const closed = appStates[appId].isRunning === true && !running
        setState(win, appId, { isRunning: running })
        activateHyperMode()
        // An update held back while the app ran can go in now.
        if (closed && appStates[appId].autoUpdate) void runAutoUpdates(win)
      }
    }))
  }

  function scheduleNextPoll() {
    const delay = Date.now() < hyperModeUntil ? POLL_HYPER_MS : POLL_NORMAL_MS
    pollTimer = setTimeout(async () => {
      await pollRunningStates()
      scheduleNextPoll()
    }, delay)
  }

  pollRunningStates()
  scheduleNextPoll()
  win.on('closed', () => { if (pollTimer) clearTimeout(pollTimer) })
}
