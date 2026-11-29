import { describe, it, expect, afterEach } from 'vitest'
import { APP_META, isInstallable, isAppVisible, visibleAppStates } from '../apps'

describe('axivale registry entry', () => {
  it('is installable and generally available (not private)', () => {
    const m = APP_META.axivale
    expect(isInstallable(m)).toBe(true)
    expect('allowlist' in m && m.allowlist).toBeFalsy()
  })

  it('asset patterns match real release names', () => {
    const m = APP_META.axivale
    if (!isInstallable(m)) throw new Error('expected installable')
    expect(m.assetPattern.win.test('AxiVale Setup 0.3.1.exe')).toBe(true)
    expect(m.assetPattern.linux.test('AxiVale-0.3.1.AppImage')).toBe(true)
  })
})

describe('axiroster registry entry', () => {
  it('is installable and generally available (not private)', () => {
    const m = APP_META.axiroster
    expect(isInstallable(m)).toBe(true)
    expect('allowlist' in m && m.allowlist).toBeFalsy()
  })

  it('asset patterns match real release names', () => {
    const m = APP_META.axiroster
    if (!isInstallable(m)) throw new Error('expected installable')
    // artifactName is "AxiRoster-${version}-${os}-${arch}.${ext}" for every target.
    expect(m.assetPattern.win.test('AxiRoster-1.0.0-win-x64.exe')).toBe(true)
    expect(m.assetPattern.linux.test('AxiRoster-1.0.0-linux-x64.AppImage')).toBe(true)
  })
})

describe('isAppVisible', () => {
  // No public app is gated today, so a gated, non-private fixture stands in for one.
  const gatedApp = { ...APP_META.axivale, allowlist: ['darkharasho', 'gw2dui'] } as typeof APP_META.axivale
  const realAxivale = APP_META.axivale
  afterEach(() => { APP_META.axivale = realAxivale })

  it('shows a gated app when the remote allowlist allows the user', () => { expect(isAppVisible(gatedApp, 'someone', true)).toBe(true) })
  it('hides a gated app when the remote allowlist does not allow the user', () => { expect(isAppVisible(gatedApp, 'someone')).toBe(false) })
  it('never shows a private app through the remote allowlist', () => { expect(isAppVisible(APP_META.axiadmin, 'someone', true)).toBe(false) })
  it('visibleAppStates passes the remote answer per app', () => {
    // visibleAppStates looks apps up in APP_META, so gate the entry there for this test.
    APP_META.axivale = gatedApp
    expect(visibleAppStates([{ id: 'axivale' as const }], 'someone', id => id === 'axivale')).toEqual([{ id: 'axivale' }])
    expect(visibleAppStates([{ id: 'axivale' as const }], 'someone')).toEqual([])
  })
  it('hides a gated app from a login not on its allowlist', () => { expect(isAppVisible(gatedApp, 'randomuser')).toBe(false) })
  it('hides a gated app when signed out (null)', () => { expect(isAppVisible(gatedApp, null)).toBe(false) })
  it('shows a gated app to an allowlisted login', () => { expect(isAppVisible(gatedApp, 'gw2dui')).toBe(true) })
  it('always shows a public (no-allowlist) app, even signed out', () => { expect(isAppVisible(APP_META.axivale, null)).toBe(true) })

  it('shows axistream to everyone, including signed out', () => {
    // AxiStream was gated to an allowlist while it was pre-1.0. It went
    // generally available in AxiStream 1.0; the gating mechanism above stays,
    // it just has no entries using it today.
    expect(isAppVisible(APP_META.axistream, 'gw2dui')).toBe(true)
    expect(isAppVisible(APP_META.axistream, 'randomuser')).toBe(true)
    expect(isAppVisible(APP_META.axistream, null)).toBe(true)
  })

  it('shows axidps to everyone, including signed out', () => {
    // AxiDPS was gated to an allowlist while it shipped rc builds. It went
    // generally available in AxiDPS 1.0.
    expect(isAppVisible(APP_META.axidps, 'darkharasho')).toBe(true)
    expect(isAppVisible(APP_META.axidps, 'randomuser')).toBe(true)
    expect(isAppVisible(APP_META.axidps, null)).toBe(true)
  })

  it('gates only axiadmin', () => {
    const gated = Object.values(APP_META).filter(m => 'allowlist' in m && m.allowlist != null)
    expect(gated.map(m => m.id)).toEqual(['axiadmin'])
  })
})

describe('axidps registry entry', () => {
  it('is installable and generally available (not private)', () => {
    const m = APP_META.axidps
    if (!isInstallable(m)) throw new Error('expected installable')
    expect(m.repo).toBe('darkharasho/axidps')
    expect(m.configDir).toBe('axidps')
    expect(m.allowlist).toBeUndefined()
    expect(m.private).toBeFalsy()
    expect(m.native).toBe(true)
  })

  it('tracks stable releases: prereleases only with the global setting', () => {
    const m = APP_META.axidps
    if (!isInstallable(m)) throw new Error('expected installable')
    expect(m.prerelease).toBeFalsy()
  })

  it('asset patterns match the release names', () => {
    const m = APP_META.axidps
    if (!isInstallable(m)) throw new Error('expected installable')
    expect(m.assetPattern.win.test('AxiDPS-Setup-0.4.0.exe')).toBe(true)
    expect(m.assetPattern.linux.test('AxiDPS-0.4.0-x86_64.AppImage')).toBe(true)
    expect(m.assetPattern.linux.test('AxiDPS-Setup-0.4.0.exe')).toBe(false)
    expect(m.assetPattern.win.test('axidps-0.2.0-rc.1-Setup.exe')).toBe(true)
    expect(m.assetPattern.linux.test('axidps-0.2.0-rc.1.AppImage')).toBe(true)
    expect(m.assetPattern.linux.test('dll-signed.dll')).toBe(false)
  })
})

describe('axiadmin registry entry', () => {
  it('is installable, private and gated to darkharasho', () => {
    const m = APP_META.axiadmin
    if (!isInstallable(m)) throw new Error('expected installable')
    expect(m.name).toBe('AxiAdmin')
    expect(m.repo).toBe('darkharasho/axiadmin')
    expect(m.configDir).toBe('axiadmin')
    expect(m.private).toBe(true)
    expect(m.allowlist).toEqual(['darkharasho'])
  })

  it('asset patterns match the release names', () => {
    const m = APP_META.axiadmin
    if (!isInstallable(m)) throw new Error('expected installable')
    expect(m.assetPattern.win.test('AxiAdmin-Setup-0.1.0.exe')).toBe(true)
    expect(m.assetPattern.linux.test('AxiAdmin-0.1.0.AppImage')).toBe(true)
    expect(m.assetPattern.linux.test('AxiAdmin-Setup-0.1.0.exe')).toBe(false)
  })

  it('is hidden unless the login is allowlisted', () => {
    expect(isAppVisible(APP_META.axiadmin, null)).toBe(false)
    expect(isAppVisible(APP_META.axiadmin, 'randomuser')).toBe(false)
    expect(isAppVisible(APP_META.axiadmin, 'darkharasho')).toBe(true)
  })
})

describe('visibleAppStates', () => {
  const states = (['axibridge', 'axiadmin', 'axitools'] as const).map(id => ({ id }))

  it('drops axiadmin when signed out', () => {
    expect(visibleAppStates(states, null).map(s => s.id)).toEqual(['axibridge', 'axitools'])
  })

  it('drops axiadmin for a login not on its allowlist', () => {
    expect(visibleAppStates(states, 'randomuser').map(s => s.id)).toEqual(['axibridge', 'axitools'])
  })

  it('keeps axiadmin for darkharasho', () => {
    expect(visibleAppStates(states, 'darkharasho').map(s => s.id)).toEqual(['axibridge', 'axiadmin', 'axitools'])
  })
})
