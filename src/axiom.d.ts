/// <reference types="vite/client" />
import type { AppState, AppId, InstallableAppId, Config, ArcdpsState, GithubAuthState } from '../electron/shared/types'

declare global {
  interface Window {
    axiom: {
      getStates: () => Promise<AppState[]>
      getConfig: () => Promise<Config>
      setConfig: (patch: Partial<Config>) => Promise<Config>
      getAutoStart: () => Promise<boolean>
      setAutoStart: (enabled: boolean) => Promise<void>
      checkUpdates: () => Promise<void>
      checkAppUpdate: (appId: InstallableAppId) => Promise<void>
      install: (appId: InstallableAppId) => Promise<void>
      setAutoUpdate: (appId: InstallableAppId, enabled: boolean) => Promise<void>
      launch: (appId: AppId) => Promise<void>
      uninstall: (appId: InstallableAppId) => Promise<void>
      browseFiles: (appId: InstallableAppId) => Promise<void>
      installGearLever: (appId: InstallableAppId) => Promise<void>
      openGearLeverFlathub: () => Promise<void>
      getVersion: () => Promise<string>
      openExternal: (url: string) => Promise<void>
      copyText: (text: string) => Promise<void>
      getSelfUpdateStatus: () => Promise<{ status: string; version?: string; error?: string }>
      checkSelfUpdate: () => Promise<void>
      installSelfUpdate: () => Promise<void>
      onSelfUpdateStatus: (cb: (data: { status: string; version?: string; error?: string }) => void) => () => void
      quit: () => void
      onStatesUpdated: (cb: (states: AppState[]) => void) => () => void
      onRequestCheckUpdates: (cb: () => void) => () => void
      onGearLeverProgress: (cb: (chunk: string) => void) => () => void
      getArcdpsState: () => Promise<ArcdpsState>
      checkArcdpsUpdates: () => Promise<void>
      installArcdpsPlugin: (id: string) => Promise<void>
      setArcdpsPluginDisabled: (id: string, disabled: boolean) => Promise<void>
      setGw2Path: (p: string | null) => Promise<void>
      pickGw2Folder: () => Promise<string | null>
      onArcdpsStateUpdated: (cb: (state: ArcdpsState) => void) => () => void
      githubGetStatus: () => Promise<GithubAuthState>
      githubAuthBegin: (mode?: 'sign-in' | 'unlock') => Promise<{ userCode: string; verificationUri: string; deviceCode: string; interval: number; expiresIn: number }>
      githubAuthComplete: (deviceCode: string, interval: number, expiresIn: number) => Promise<{ ok: boolean; login?: string; error?: string }>
      githubSignOut: () => Promise<GithubAuthState>
      onGithubStatusUpdated: (cb: (state: GithubAuthState) => void) => () => void
    }
  }
}

export {}
