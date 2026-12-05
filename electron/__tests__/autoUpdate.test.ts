import { describe, it, expect } from 'vitest'
import type { AppState } from '../shared/types'
import { pickAutoUpdates, isAutoUpdateOn } from '../autoUpdate'
import { DEFAULT_CONFIG } from '../shared/types'

function st(patch: Partial<AppState> & { id: AppState['id'] }): AppState {
  return {
    installedVersion: '1.0.0',
    latestVersion: '1.1.0',
    downloadUrl: 'https://example.com/a',
    status: 'idle',
    ...patch,
  }
}

const on = () => true

describe('pickAutoUpdates', () => {
  it('picks an opted-in app with an update', () => {
    expect(pickAutoUpdates([st({ id: 'axibridge' })], on)).toEqual(['axibridge'])
  })

  it('skips apps that are not opted in', () => {
    expect(pickAutoUpdates([st({ id: 'axibridge' })], () => false)).toEqual([])
  })

  it('skips apps without an update or with an unknown installed version', () => {
    expect(pickAutoUpdates([
      st({ id: 'axibridge', latestVersion: '1.0.0' }),
      st({ id: 'axiforge', installedVersion: 'installed' }),
      st({ id: 'axipulse', installedVersion: null }),
      st({ id: 'axiam', downloadUrl: null }),
    ], on)).toEqual([])
  })

  // Replacing a running app pulls files out from under it; wait for it to close.
  it('skips running apps', () => {
    expect(pickAutoUpdates([st({ id: 'axibridge', isRunning: true })], on)).toEqual([])
  })

  it('skips busy, errored and noticed apps', () => {
    expect(pickAutoUpdates([
      st({ id: 'axibridge', status: 'downloading' }),
      st({ id: 'axiforge', status: 'installing' }),
      st({ id: 'axipulse', status: 'error' }),
      st({ id: 'axiadmin', notice: 'Sign in again to update AxiAdmin' }),
    ], on)).toEqual([])
  })

  it('never picks axitools', () => {
    expect(pickAutoUpdates([st({ id: 'axitools' })], on)).toEqual([])
  })
})

describe('isAutoUpdateOn', () => {
  it('follows the app\'s own opt-in when "all apps" is off', () => {
    const cfg = structuredClone(DEFAULT_CONFIG)
    cfg.apps.axibridge.autoUpdate = true
    expect(isAutoUpdateOn(cfg, 'axibridge')).toBe(true)
    expect(isAutoUpdateOn(cfg, 'axiforge')).toBe(false)
  })

  it('turns every app on when "all apps" is on, whatever its own choice', () => {
    const cfg = { ...structuredClone(DEFAULT_CONFIG), autoUpdateAll: true }
    cfg.apps.axiforge.autoUpdate = false
    expect(isAutoUpdateOn(cfg, 'axibridge')).toBe(true)
    expect(isAutoUpdateOn(cfg, 'axiforge')).toBe(true)
  })
})
