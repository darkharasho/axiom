import { useState, useEffect, useCallback } from 'react'
import type { Config } from '@shared/types'

const EMPTY_CONFIG: Config = {
  autoStart: false,
  notifyOnUpdates: false,
  trayBadge: true,
  allowPrereleaseApps: false,
  allowPrereleasePlugins: false,
  autoUpdateAll: false,
  apps: {
    axibridge: { installedVersion: null, lastChecked: null },
    axiforge:  { installedVersion: null, lastChecked: null },
    axipulse:  { installedVersion: null, lastChecked: null },
    axiam:     { installedVersion: null, lastChecked: null },
    axivale:    { installedVersion: null, lastChecked: null },
    axiroster:  { installedVersion: null, lastChecked: null },
    axistream:  { installedVersion: null, lastChecked: null },
    axiadmin:   { installedVersion: null, lastChecked: null },
    axidps:     { installedVersion: null, lastChecked: null },
  },
  arcdps: {
    gw2PathOverride: null,
    plugins: {},
  },
}

// Module-level cache so re-mounting SettingsView doesn't flash back to defaults
let _cached: Config = EMPTY_CONFIG

export function useConfig() {
  const [config, setConfig] = useState<Config>(_cached)

  useEffect(() => {
    window.axiom.getConfig().then(cfg => {
      _cached = cfg
      setConfig(cfg)
    })
  }, [])

  const updateConfig = useCallback(async (patch: Partial<Config>) => {
    const updated = await window.axiom.setConfig(patch)
    _cached = updated
    setConfig(updated)
  }, [])

  return { config, updateConfig }
}
