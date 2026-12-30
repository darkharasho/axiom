import { execFile } from 'child_process'
import { insets, type Edge, type Rect, type TrayAnchor } from './trayPlacement'

// Electron can't place a popup next to the tray on KDE Plasma by itself: a tray
// click carries no icon bounds or position, the cursor position is stale while
// the pointer is over a (Wayland) panel, and XWayland only reports reserved
// panel space for one monitor. Plasma and KWin know all of it, so ask them.

export type RunGdbus = (args: string[]) => Promise<string>

const runGdbus: RunGdbus = (args) =>
  new Promise((resolve, reject) => {
    execFile('gdbus', args, { timeout: 500 }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
  })

interface PlasmaPanel {
  screen: number
  edge: Edge
  thickness: number
  /** What the contents ask for; see panelLength(). */
  length: number
  lengthMode?: string
  minLength?: number
  maxLength?: number
  offset: number
  alignment: string
  /** The tray widget, relative to the panel. */
  tray: Rect | null
}

interface PlasmaLayout { screens: Rect[]; panels: PlasmaPanel[] }

// Runs inside plasmashell and only reads. Panels without a tray are left out.
const LAYOUT_SCRIPT = `
var rect = function (r) { return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null; };
var out = { screens: [], panels: [] };
for (var i = 0; i < screenCount; i++) out.screens.push(rect(screenGeometry(i)));
panels().forEach(function (p) {
  var tray = p.widgets().filter(function (w) { return w.type === "org.kde.plasma.systemtray"; })[0];
  if (tray) out.panels.push({
    screen: p.screen, edge: p.location, thickness: p.height, length: p.length,
    lengthMode: p.lengthMode, minLength: p.minimumLength, maxLength: p.maximumLength,
    offset: p.offset, alignment: p.alignment, tray: rect(tray.geometry)
  });
});
print(JSON.stringify(out));`

function call(dest: string, path: string, method: string, ...args: string[]): string[] {
  return ['call', '--session', '--dest', dest, '--object-path', path, '--method', method, ...args]
}

async function readLayout(run: RunGdbus): Promise<PlasmaLayout> {
  const out = await run(call(
    'org.kde.plasmashell', '/PlasmaShell', 'org.kde.PlasmaShell.evaluateScript', LAYOUT_SCRIPT,
  ))
  return JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))
}

/** The usable area of the monitor in use, or null if KWin/Plasma can't say. */
async function readActiveArea(run: RunGdbus): Promise<Rect | null> {
  try {
    const name = /'([^']+)'/.exec(await run(call('org.kde.KWin', '/KWin', 'org.kde.KWin.activeOutputName')))?.[1]
    if (!name) return null
    const out = await run(call(
      'org.kde.plasmashell', '/StrutManager', 'org.kde.PlasmaShell.StrutManager.availableScreenRect', name,
    ))
    const [x, y, width, height] = (out.match(/-?\d+/g) ?? []).map(Number)
    return width > 0 && height > 0 ? { x, y, width, height } : null
  } catch {
    return null
  }
}

const centre = (r: Rect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 })

function contains(r: Rect, p: { x: number; y: number }): boolean {
  return p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height
}

/** Each rect's centre as a fraction of the whole desktop, so monitors can be
 *  matched between coordinate systems that are scaled differently. */
function relativeCentres(rects: Rect[]): { x: number; y: number }[] {
  const x0 = Math.min(...rects.map((r) => r.x))
  const y0 = Math.min(...rects.map((r) => r.y))
  const width = Math.max(...rects.map((r) => r.x + r.width)) - x0
  const height = Math.max(...rects.map((r) => r.y + r.height)) - y0
  return rects.map(centre).map((c) => ({ x: (c.x - x0) / width, y: (c.y - y0) / height }))
}

function matchDisplay(screens: Rect[], index: number, displays: Rect[]): Rect {
  const target = relativeCentres(screens)[index]
  const distances = relativeCentres(displays).map((c) => Math.hypot(c.x - target.x, c.y - target.y))
  return displays[distances.indexOf(Math.min(...distances))]
}

/** How long the panel really is. The min/max of a "fit" panel are leftovers. */
function panelLength(p: PlasmaPanel, screenLength: number): number {
  if (p.lengthMode === 'fill') return screenLength
  const length = p.lengthMode === 'fit'
    ? p.length
    : Math.min(Math.max(p.length, p.minLength ?? 0), p.maxLength ?? Infinity)
  return Math.min(length, screenLength)
}

function trayAlong(panel: PlasmaPanel, screenLength: number, horizontal: boolean): number | null {
  if (!panel.tray?.width || !panel.tray.height) return null
  const free = screenLength - panelLength(panel, screenLength)
  const start =
    panel.alignment === 'center' ? free / 2 + panel.offset
    : panel.alignment === 'right' ? free - panel.offset
    : panel.offset
  const c = centre(panel.tray)
  return start + (horizontal ? c.x : c.y)
}

/** Finds the system tray on KDE Plasma. null on other desktops, or when
 *  Plasma doesn't answer. `displays` are Electron's monitor bounds. */
export async function findPlasmaTray(displays: Rect[], run: RunGdbus = runGdbus): Promise<TrayAnchor | null> {
  try {
    const [{ screens, panels }, active] = await Promise.all([readLayout(run), readActiveArea(run)])
    const activeScreen = active ? screens.findIndex((s) => contains(s, centre(active))) : -1
    const panel = panels.find((p) => p.screen === activeScreen) ?? panels[0]
    const screen = panel && screens[panel.screen]
    if (!screen) return null

    const { edge } = panel
    const horizontal = edge === 'top' || edge === 'bottom'
    // An auto-hiding panel reserves nothing but is on screen when clicked.
    const reserved = active && panel.screen === activeScreen ? insets(screen, active)[edge] : 0
    const inset = Math.max(reserved, panel.thickness)
    const along = trayAlong(panel, horizontal ? screen.width : screen.height, horizontal)

    const bounds = matchDisplay(screens, panel.screen, displays)
    const scaleX = bounds.width / screen.width
    const scaleY = bounds.height / screen.height
    return {
      bounds,
      edge,
      inset: inset * (horizontal ? scaleY : scaleX),
      along: along === null ? null : along * (horizontal ? scaleX : scaleY),
    }
  } catch {
    return null
  }
}
