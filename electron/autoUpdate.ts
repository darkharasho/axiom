import type { AppState, Config, InstallableAppId } from './shared/types'
import { appHasUpdate } from './shared/types'
import { isAppBusy } from './inFlight'

/**
 * The apps to update unattended right now: opted in, with a known installed
 * version behind a downloadable release, and nothing in the way. A running app
 * is left alone (the installer would replace files under it) and picked up once
 * it closes; an errored or noticed app waits for the next check, so a failing
 * download isn't retried in a loop.
 */
export function pickAutoUpdates(
  states: AppState[],
  optedIn: (id: InstallableAppId) => boolean,
): InstallableAppId[] {
  return states
    .filter((s): s is AppState & { id: InstallableAppId } => s.id !== 'axitools')
    .filter(s =>
      optedIn(s.id) &&
      appHasUpdate(s.installedVersion, s.latestVersion) &&
      !!s.downloadUrl &&
      !s.isRunning &&
      !s.notice &&
      s.status !== 'error' &&
      !isAppBusy(s.status),
    )
    .map(s => s.id)
}

/** Whether an app updates unattended: switched on for all apps, or for this one. */
export function isAutoUpdateOn(cfg: Config, id: InstallableAppId): boolean {
  return cfg.autoUpdateAll === true || cfg.apps[id]?.autoUpdate === true
}
