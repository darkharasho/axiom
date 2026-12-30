export interface Rect { x: number; y: number; width: number; height: number }
export type Edge = 'top' | 'bottom' | 'left' | 'right'

/** Where the tray is, in Electron's coordinates. */
export interface TrayAnchor {
  /** The monitor the tray's panel is on. */
  bounds: Rect
  edge: Edge
  /** Space the panel takes up at that edge. */
  inset: number
  /** The tray's centre, measured along the panel from the monitor's origin.
   *  null when unknown: the popup then goes to the end trays usually sit at. */
  along: number | null
}

const MARGIN = 8

export function popupPosition(
  { bounds, edge, inset, along }: TrayAnchor,
  popup: { width: number; height: number },
): { x: number; y: number } {
  const maxX = bounds.width - popup.width - MARGIN
  const maxY = bounds.height - popup.height - MARGIN
  const alongPanel = (size: number, max: number) =>
    along === null ? max : Math.max(MARGIN, Math.min(along - size / 2, max))

  let x: number
  let y: number
  if (edge === 'top' || edge === 'bottom') {
    x = alongPanel(popup.width, maxX)
    y = edge === 'top' ? inset + MARGIN : maxY - inset
  } else {
    x = edge === 'left' ? inset + MARGIN : maxX - inset
    y = alongPanel(popup.height, maxY)
  }
  return { x: Math.round(bounds.x + x), y: Math.round(bounds.y + y) }
}

/** Space reserved at each edge of `bounds` by whatever `available` leaves out. */
export function insets(bounds: Rect, available: Rect): Record<Edge, number> {
  return {
    top: available.y - bounds.y,
    bottom: bounds.y + bounds.height - (available.y + available.height),
    left: available.x - bounds.x,
    right: bounds.x + bounds.width - (available.x + available.width),
  }
}

/** Best guess for desktops that don't say where the tray is. Top wins over the
 *  rest because a desktop with a top bar and a dock keeps its tray in the bar. */
export function anchorFromWorkArea({ bounds, workArea }: { bounds: Rect; workArea: Rect }): TrayAnchor {
  const reserved = insets(bounds, workArea)
  const edge = (['top', 'bottom', 'left', 'right'] as const).find((e) => reserved[e] > 0) ?? 'bottom'
  return { bounds, edge, inset: reserved[edge], along: null }
}
