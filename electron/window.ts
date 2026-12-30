import { BrowserWindow, screen, nativeImage } from 'electron'
import path from 'path'
import { findPlasmaTray } from './plasmaTray'
import { anchorFromWorkArea, popupPosition } from './trayPlacement'

const WINDOW_WIDTH = 360

export function createPopupWindow(): BrowserWindow {
  const icon = nativeImage.createFromPath(path.join(__dirname, '../public/AxiOM-tb-White.png'))

  const win = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: 480,
    show: false,
    frame: false,
    icon,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // A frameless window's corner is rounded in CSS, and CSS can only cut a
    // hole: what shows through it is whatever the window itself was created
    // over. An opaque window paints a square there, so the radius reads as no
    // radius at all - which is why this popover looked square on the flat and
    // glass surfaces, where --axi-radius is not 0. Transparent on Linux and
    // Windows, the pattern axiam already ships; macOS rounds and shadows a
    // frameless window itself, and transparency there would cost the native
    // shadow for nothing. The renderer's half is in src/styles/globals.css.
    ...(process.platform === 'darwin'
      ? { transparent: false }
      : { transparent: true, backgroundColor: '#00000000' }),
    ...(process.platform === 'linux' && { type: 'toolbar' }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true,
    },
  })

  const isDev = !!process.env.VITE_DEV_SERVER_URL
  if (isDev) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL!)
  } else {
    win.loadFile(path.join(__dirname, '../dist/index.html'))
  }

  win.setSkipTaskbar(true)

  win.on('blur', () => {
    if (!win.webContents.isDevToolsOpened()) win.hide()
  })

  return win
}

export async function showWindowNearTray(
  win: BrowserWindow,
  cursor: { x: number; y: number },
  trayBounds?: { x: number; y: number; width: number; height: number },
): Promise<void> {
  const { width: winW, height: winH } = win.getBounds()
  const display = screen.getDisplayNearestPoint(cursor)
  const workArea = display.workArea
  const MARGIN = 8

  let x: number
  let y: number

  if (process.platform === 'win32' && trayBounds && trayBounds.width > 0) {
    // Centre the window horizontally on the tray icon
    x = Math.round(trayBounds.x + trayBounds.width / 2 - winW / 2)

    // Detect which edge the taskbar is on and place the window on the inside
    const taskbarAtBottom = trayBounds.y > workArea.y + workArea.height / 2
    if (taskbarAtBottom) {
      y = workArea.y + workArea.height - winH - MARGIN
    } else {
      y = workArea.y + MARGIN
    }

    // Clamp so the window stays within the work area
    x = Math.max(workArea.x + MARGIN, Math.min(x, workArea.x + workArea.width - winW - MARGIN))
  } else {
    const tray = process.platform === 'linux'
      ? await findPlasmaTray(screen.getAllDisplays().map((d) => d.bounds))
      : null
    if (win.isDestroyed()) return
    ;({ x, y } = popupPosition(tray ?? anchorFromWorkArea(display), { width: winW, height: winH }))
  }

  win.setPosition(x, y, false)
  win.show()
  win.focus()
}
