import * as electron from 'electron'
import { app, Tray, nativeImage, nativeTheme, Menu, screen, powerMonitor } from 'electron'
import type { KeyboardEvent, Rectangle, Point } from 'electron'
import path from 'path'
import { execSync } from 'child_process'
import { autoUpdater } from 'electron-updater'
import log from 'electron-log'

// Wayland doesn't honour X11 window-type hints (skipTaskbar, type:'toolbar').
// Running under XWayland restores that behaviour for tray popup windows.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform', 'x11')
}

// Memory trims: this is a 320x420 tray popup with simple CSS transitions —
// no canvas/WebGL/video — so the GPU helper process is pure overhead.
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=128')
app.commandLine.appendSwitch(
  'disable-features',
  'CalculateNativeWinOcclusion,Translate,MediaRouter',
)
import { createPopupWindow, showWindowNearTray } from './window'
import { registerIpcHandlers, runCheckUpdates, getLastCheckTime, hasAnyUpdates, getGithubId, setRemoteAllowlist } from './ipc-handlers'
import { startAccess } from './access'
import { createRemoteAllowlist } from './remoteAllowlist'
import { readConfig } from './config'
import { setAutoStart } from './autostart'
import { refreshOrphanedDesktopEntries } from './desktopEntry'
import { APP_META, isInstallable } from './apps'

const CHECK_INTERVAL_MS      = 30 * 60 * 1000  // 30 minutes
const TRAY_RECHECK_MS        =  5 * 60 * 1000  //  5 minutes
const SELF_UPDATE_INTERVAL_MS = 60 * 60 * 1000  //  1 hour
import type { BrowserWindow } from 'electron'

let tray: Tray | null = null
let win: BrowserWindow | null = null

function isWindowsTaskbarDark(): boolean {
  try {
    const out = execSync(
      'reg query "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize" /v SystemUsesLightTheme',
      { encoding: 'utf8', windowsHide: true, timeout: 2000 },
    )
    const match = out.match(/SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-fA-F]+)/)
    return match ? parseInt(match[1], 16) === 0 : nativeTheme.shouldUseDarkColors
  } catch {
    return nativeTheme.shouldUseDarkColors
  }
}

function getIconPath(badge = false): string {
  let variant: string
  if (process.platform === 'linux') {
    variant = 'white'
  } else if (process.platform === 'win32') {
    variant = isWindowsTaskbarDark() ? 'white' : 'black'
  } else {
    variant = nativeTheme.shouldUseDarkColors ? 'white' : 'black'
  }
  const name = variant === 'white' ? 'White' : 'Black'
  const suffix = badge ? '-badge' : ''
  return path.join(__dirname, `../public/AxiOM-tb-${name}${suffix}.png`)
}

function getAppIcon(badge = false) {
  const raw = nativeImage.createFromPath(getIconPath(badge))
  if (process.platform === 'win32') {
    const sizes = [16, 32, 48, 64, 128, 256]
    const multi = nativeImage.createEmpty()
    for (const s of sizes) {
      multi.addRepresentation({ width: s, height: s, buffer: raw.resize({ width: s, height: s }).toPNG(), scaleFactor: 1.0 })
    }
    return multi
  }
  return raw
}

function updateTrayIcon() {
  const badge = readConfig().trayBadge && hasAnyUpdates()
  tray?.setImage(getAppIcon(badge).resize({ width: 16, height: 16 }))
}

// Only one AxiOM at a time: a second launch hands off to the running
// instance (which opens its popup) and exits before creating a tray icon.
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win && tray) {
      if (win.isVisible()) win.focus()
      else void showWindowNearTray(win, screen.getCursorScreenPoint(), tray.getBounds())
      return
    }
    // Blocked/early-startup state: surface whatever window exists.
    const existing = electron.BrowserWindow.getAllWindows()[0]
    if (existing) {
      if (existing.isMinimized()) existing.restore()
      existing.show()
      existing.focus()
    }
  })
}

app.on('window-all-closed', () => {
  // Intentionally do nothing — keep the app running as a tray app
})

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return
  // Access check first: when blocked, only the block screen exists. No popup,
  // tray, IPC handlers (install/launch/uninstall) or update checks are created.
  let access: Awaited<ReturnType<typeof startAccess>> | null = null
  try {
    access = await startAccess({ electron, getGithubId })
  } catch {
    // Fail open: a bug in the check must not take the app down.
    console.warn('access check unavailable')
  }
  if (access?.blocked) return

  if (process.platform === 'linux') {
    refreshOrphanedDesktopEntries(
      Object.values(APP_META).filter(isInstallable).map((m) => ({ id: m.id, name: m.name })),
    )
  }
  tray = new Tray(getAppIcon().resize({ width: 16, height: 16 }))
  tray.setToolTip('AxiOM')

  win = createPopupWindow()
  registerIpcHandlers(win, updateTrayIcon, () => void access?.gate.recheck())
  if (access && !access.blocked) {
    const remote = createRemoteAllowlist(access.config)
    setRemoteAllowlist(remote, win, { onChange: updateTrayIcon })
    void remote.setGithubId(getGithubId())
  }

  const toggleWindow = (position: Point, bounds?: Rectangle) => {
    if (!win) return
    if (win.isVisible()) {
      win.hide()
    } else {
      void showWindowNearTray(win, position, bounds)
      if (Date.now() - getLastCheckTime() > TRAY_RECHECK_MS) {
        runCheckUpdates(win)
      }
    }
  }

  tray.on('click', (_event: KeyboardEvent, bounds: Rectangle, position: Point) => {
    // Linux reports every click at (0, 0), which would always pick the monitor
    // at the origin; the cursor is the better hint there.
    toggleWindow(process.platform === 'linux' ? screen.getCursorScreenPoint() : position, bounds)
  })

  tray.setContextMenu(Menu.buildFromTemplate([
    {
      label: 'Open AxiOM', click: () => {
        const cursor = screen.getCursorScreenPoint()
        toggleWindow(cursor, tray!.getBounds())
      },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]))

  void access?.gate.recheck() // not awaited: never delays startup

  const cfg = readConfig()
  setAutoStart(cfg.autoStart)

  win.webContents.once('did-finish-load', () => {
    runCheckUpdates(win!).then(updateTrayIcon)
  })

  setInterval(() => { if (win) runCheckUpdates(win).then(updateTrayIcon) }, CHECK_INTERVAL_MS)

  // The 30-minute interval doesn't fire while the machine sleeps, so a
  // suspend spanning a release (e.g. an arcdps drop on patch day) leaves the
  // badge stale until the next tick. Recheck on wake instead of waiting.
  powerMonitor.on('resume', () => {
    if (win && Date.now() - getLastCheckTime() > TRAY_RECHECK_MS) {
      runCheckUpdates(win).then(updateTrayIcon)
    }
  })

  nativeTheme.on('updated', updateTrayIcon)

  if (app.isPackaged) {
    log.transports.console.level = false
    autoUpdater.logger = log
    // Use checkForUpdates (not checkForUpdatesAndNotify) so we don't fire a
    // system notification — the titlebar indicator in AppList handles UX.
    autoUpdater.checkForUpdates()
    setInterval(() => { autoUpdater.checkForUpdates() }, SELF_UPDATE_INTERVAL_MS)
  }
})

app.on('before-quit', () => {
  tray?.destroy()
})
