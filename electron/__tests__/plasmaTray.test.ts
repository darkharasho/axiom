import { describe, it, expect } from 'vitest'
import { findPlasmaTray, type RunGdbus } from '../plasmaTray'

const left = { x: 0, y: 0, width: 3440, height: 1440 }
const right = { x: 3440, y: 0, width: 3440, height: 1440 }

interface PanelOverrides { [key: string]: unknown }
const panel = (over: PanelOverrides = {}) => ({
  screen: 0, edge: 'top', thickness: 34, length: 3440, offset: 0, alignment: 'center',
  tray: { x: 2700, y: 4, width: 600, height: 28 }, ...over,
})

/** Answers the way gdbus prints: a GVariant tuple. */
function plasma(opts: { screens?: object[]; panels: object[]; active?: string; available?: number[] }): RunGdbus {
  return async (args) => {
    const method = args.join(' ')
    if (method.includes('evaluateScript')) {
      return `('${JSON.stringify({ screens: opts.screens ?? [left], panels: opts.panels })}',)\n`
    }
    if (method.includes('activeOutputName')) return `('${opts.active ?? 'DP-1'}',)\n`
    if (method.includes('availableScreenRect')) {
      return `((${(opts.available ?? [0, 40, 3440, 1400]).join(', ')}),)\n`
    }
    throw new Error('unexpected call')
  }
}

describe('findPlasmaTray', () => {
  it('locates the tray on a top panel', async () => {
    expect(await findPlasmaTray([left], plasma({ panels: [panel()] })))
      .toEqual({ bounds: left, edge: 'top', inset: 40, along: 3000 })
  })

  it('measures along the height for a vertical panel', async () => {
    const p = panel({ edge: 'left', length: 1440, tray: { x: 4, y: 1000, width: 28, height: 200 } })
    expect(await findPlasmaTray([left], plasma({ panels: [p], available: [50, 0, 3390, 1440] })))
      .toEqual({ bounds: left, edge: 'left', inset: 50, along: 1100 })
  })

  it('accounts for where a shorter panel starts', async () => {
    const at = async (alignment: string) => (await findPlasmaTray([left], plasma({
      panels: [panel({ length: 1000, offset: 20, alignment, tray: { x: 700, y: 4, width: 200, height: 28 } })],
    })))!.along
    expect(await at('left')).toBe(820)
    expect(await at('center')).toBe(2040)
    expect(await at('right')).toBe(3220)
  })

  // Plasma's `length` is only what the panel's contents ask for, not its size.
  it('works out the real length of fill and custom panels', async () => {
    const at = async (over: PanelOverrides) => (await findPlasmaTray([left], plasma({
      panels: [panel({ length: 444, tray: { x: 700, y: 4, width: 200, height: 28 }, ...over })],
    })))!.along
    expect(await at({ lengthMode: 'fill' })).toBe(800)
    expect(await at({ lengthMode: 'custom', minLength: 1000, maxLength: 1000 })).toBe(2020)
    expect(await at({ lengthMode: 'fit', minLength: 3440, maxLength: 3440 })).toBe(2298)
  })

  it('uses the panel on the active monitor', async () => {
    const found = await findPlasmaTray([right, left], plasma({
      screens: [left, right],
      panels: [panel(), panel({ screen: 1, edge: 'bottom' })],
      available: [3440, 0, 3440, 1380],
    }))
    expect(found).toEqual({ bounds: right, edge: 'bottom', inset: 60, along: 3000 })
  })

  it('goes to the only tray when the active monitor has none', async () => {
    const found = await findPlasmaTray([left, right], plasma({
      screens: [left, right], panels: [panel()], available: [3440, 0, 3440, 1440],
    }))
    expect(found).toMatchObject({ bounds: left, edge: 'top', inset: 34 })
  })

  it('clears an auto-hiding panel that reserves no space', async () => {
    expect(await findPlasmaTray([left], plasma({ panels: [panel()], available: [0, 0, 3440, 1440] })))
      .toMatchObject({ edge: 'top', inset: 34 })
  })

  it('converts to Electron coordinates when they are scaled differently', async () => {
    const scaled = { x: 0, y: 0, width: 1720, height: 720 }
    expect(await findPlasmaTray([scaled], plasma({ panels: [panel()] })))
      .toEqual({ bounds: scaled, edge: 'top', inset: 20, along: 1500 })
  })

  it('leaves the tray position unknown when Plasma omits its geometry', async () => {
    expect(await findPlasmaTray([left], plasma({ panels: [panel({ tray: null })] })))
      .toMatchObject({ edge: 'top', along: null })
  })

  it('treats a tray that is not laid out yet as unknown', async () => {
    const tray = { x: 0, y: 0, width: 0, height: 0 }
    expect(await findPlasmaTray([left], plasma({ panels: [panel({ tray })] })))
      .toMatchObject({ edge: 'top', along: null })
  })

  it('still works when the active monitor cannot be read', async () => {
    const ok = plasma({ panels: [panel()] })
    const run: RunGdbus = async (args) => {
      if (args.join(' ').includes('evaluateScript')) return ok(args)
      throw new Error('no such method')
    }
    expect(await findPlasmaTray([left], run)).toMatchObject({ edge: 'top', inset: 34, along: 3000 })
  })

  it('returns null without Plasma, without a tray, or on unreadable output', async () => {
    expect(await findPlasmaTray([left], async () => { throw new Error('ENOENT') })).toBeNull()
    expect(await findPlasmaTray([left], plasma({ panels: [] }))).toBeNull()
    expect(await findPlasmaTray([left], async () => 'garbage')).toBeNull()
  })
})
