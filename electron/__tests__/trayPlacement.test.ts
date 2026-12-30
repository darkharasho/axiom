import { describe, it, expect } from 'vitest'
import { anchorFromWorkArea, popupPosition } from '../trayPlacement'

const popup = { width: 360, height: 480 }
const screen = { x: 0, y: 0, width: 3440, height: 1440 }

describe('popupPosition', () => {
  it('opens under a top panel, centred on the tray', () => {
    expect(popupPosition({ bounds: screen, edge: 'top', inset: 40, along: 2600 }, popup)).toEqual({ x: 2420, y: 48 })
  })

  it('opens above a bottom panel', () => {
    expect(popupPosition({ bounds: screen, edge: 'bottom', inset: 60, along: 2600 }, popup)).toEqual({ x: 2420, y: 892 })
  })

  it('opens beside left and right panels', () => {
    expect(popupPosition({ bounds: screen, edge: 'left', inset: 50, along: 700 }, popup)).toEqual({ x: 58, y: 460 })
    expect(popupPosition({ bounds: screen, edge: 'right', inset: 50, along: 700 }, popup)).toEqual({ x: 3022, y: 460 })
  })

  it('keeps the popup on screen when the tray is at the very end of the panel', () => {
    expect(popupPosition({ bounds: screen, edge: 'top', inset: 40, along: 3430 }, popup).x).toBe(3072)
    expect(popupPosition({ bounds: screen, edge: 'top', inset: 40, along: 5 }, popup).x).toBe(8)
  })

  it('uses the end of the panel when the tray position is unknown', () => {
    expect(popupPosition({ bounds: screen, edge: 'top', inset: 40, along: null }, popup)).toEqual({ x: 3072, y: 48 })
    expect(popupPosition({ bounds: screen, edge: 'left', inset: 50, along: null }, popup)).toEqual({ x: 58, y: 952 })
  })

  it('offsets by the monitor origin', () => {
    const second = { ...screen, x: 3440, y: 200 }
    expect(popupPosition({ bounds: second, edge: 'top', inset: 40, along: 2600 }, popup)).toEqual({ x: 5860, y: 248 })
  })
})

describe('anchorFromWorkArea', () => {
  const anchor = (workArea: typeof screen) => {
    const { edge, inset } = anchorFromWorkArea({ bounds: screen, workArea })
    return { edge, inset }
  }

  it('finds the edge the panel reserves', () => {
    expect(anchor({ x: 0, y: 40, width: 3440, height: 1400 })).toEqual({ edge: 'top', inset: 40 })
    expect(anchor({ x: 0, y: 0, width: 3440, height: 1396 })).toEqual({ edge: 'bottom', inset: 44 })
    expect(anchor({ x: 50, y: 0, width: 3390, height: 1440 })).toEqual({ edge: 'left', inset: 50 })
    expect(anchor({ x: 0, y: 0, width: 3390, height: 1440 })).toEqual({ edge: 'right', inset: 50 })
  })

  it('prefers a top bar over a dock on another edge', () => {
    expect(anchor({ x: 70, y: 32, width: 3370, height: 1328 })).toEqual({ edge: 'top', inset: 32 })
  })

  it('falls back to the bottom when nothing is reserved', () => {
    expect(anchor(screen)).toEqual({ edge: 'bottom', inset: 0 })
  })
})
