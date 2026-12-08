import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { AppRow } from '../components/AppRow'
import type { AppState } from '@shared/types'

const baseState: AppState = {
  id: 'axibridge',
  installedVersion: '2.5.11',
  latestVersion: '2.5.11',
  downloadUrl: null,
  status: 'idle',
}

describe('AppRow', () => {
  it('shows Launch button when installed and up to date', () => {
    render(<AppRow state={baseState} onAction={vi.fn()} onInfo={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByRole('button', { name: /launch/i })).toBeInTheDocument()
  })

  // AxiDPS runs while Guild Wars 2 runs; the game starts it, so there is nothing to launch.
  it('shows no Launch button for an app that runs with the game', () => {
    const state: AppState = { ...baseState, id: 'axidps', installedVersion: '0.2.0-rc.6', latestVersion: '0.2.0-rc.6' }
    render(<AppRow state={state} onAction={vi.fn()} onInfo={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /launch/i })).not.toBeInTheDocument()
    expect(screen.getByText('v0.2.0-rc.6 · starts with GW2')).toBeInTheDocument()
  })

  it('shows no Focus button for an app that runs with the game while it runs', () => {
    const state: AppState = { ...baseState, id: 'axidps', installedVersion: '0.2.0-rc.6', latestVersion: '0.2.0-rc.6', isRunning: true }
    render(<AppRow state={state} onAction={vi.fn()} onInfo={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /focus/i })).not.toBeInTheDocument()
    expect(screen.getByText('v0.2.0-rc.6 · running')).toBeInTheDocument()
  })

  it('shows Update button when newer version available', () => {
    const state = { ...baseState, latestVersion: '2.6.0', downloadUrl: 'https://example.com/app.AppImage' }
    render(<AppRow state={state} onAction={vi.fn()} onInfo={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByRole('button', { name: /update/i })).toBeInTheDocument()
  })

  it('shows Install button when not installed', () => {
    const state = { ...baseState, installedVersion: null, downloadUrl: 'https://example.com/app.AppImage' }
    render(<AppRow state={state} onAction={vi.fn()} onInfo={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByRole('button', { name: /install/i })).toBeInTheDocument()
  })

  it('calls onAction with launch when Launch is clicked', () => {
    const onAction = vi.fn()
    render(<AppRow state={baseState} onAction={onAction} onInfo={vi.fn()} onRetry={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /launch/i }))
    expect(onAction).toHaveBeenCalledWith('launch', 'axibridge')
  })

  it('shows Invite button for axitools', () => {
    const state: AppState = { id: 'axitools', installedVersion: null, latestVersion: null, downloadUrl: null, status: 'idle' }
    render(<AppRow state={state} onAction={vi.fn()} onInfo={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByRole('button', { name: /invite/i })).toBeInTheDocument()
  })

  it('shows Launch (not Install) when installed with an unknown version', () => {
    const state: AppState = { ...baseState, installedVersion: 'installed', latestVersion: '0.3.1', downloadUrl: 'https://example.com/app.AppImage' }
    render(<AppRow state={state} onAction={vi.fn()} onInfo={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByRole('button', { name: /launch/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /install/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /update/i })).not.toBeInTheDocument()
  })

  it('shows "Installed" status (not "vinstalled") for an unknown installed version', () => {
    const state: AppState = { ...baseState, installedVersion: 'installed', latestVersion: '0.3.1' }
    render(<AppRow state={state} onAction={vi.fn()} onInfo={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText('Installed')).toBeInTheDocument()
    expect(screen.queryByText(/vinstalled/i)).not.toBeInTheDocument()
  })

  it('shows progress bar when downloading', () => {
    const state = {
      ...baseState,
      status: 'downloading' as const,
      downloadProgress: { percent: 45, bytesReceived: 45000000, totalBytes: 100000000 },
    }
    render(<AppRow state={state} onAction={vi.fn()} onInfo={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText(/45\.0.*100\.0/)).toBeInTheDocument()
  })

  it('shows retry button when status is error', () => {
    const state: AppState = { ...baseState, status: 'error' }
    render(<AppRow state={state} onAction={vi.fn()} onInfo={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument()
  })

  it('calls onRetry with appId when retry button clicked', () => {
    const onRetry = vi.fn()
    const state: AppState = { ...baseState, status: 'error' }
    render(<AppRow state={state} onAction={vi.fn()} onInfo={vi.fn()} onRetry={onRetry} />)
    fireEvent.click(screen.getByRole('button', { name: /retry/i }))
    expect(onRetry).toHaveBeenCalledWith('axibridge')
  })

  it('shows a notice in place of the status, without a Retry button', () => {
    const state: AppState = { ...baseState, id: 'axiadmin', status: 'error', installedVersion: '0.1.0', latestVersion: null, notice: 'Sign in again to update AxiAdmin' }
    render(<AppRow state={state} onAction={vi.fn()} onInfo={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText('Sign in again to update AxiAdmin')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument()
  })

  it('offers an Auto-update toggle in the menu that reflects the opt-in', () => {
    const onAction = vi.fn()
    render(<AppRow state={{ ...baseState, autoUpdate: true }} onAction={onAction} onInfo={vi.fn()} onRetry={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /more options/i }))
    const item = screen.getByRole('menuitemcheckbox', { name: /auto-update/i })
    expect(item).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(item)
    expect(onAction).toHaveBeenCalledWith('toggle-auto-update', 'axibridge')
  })

  it('says an auto-update is waiting for a running app to close', () => {
    const state: AppState = { ...baseState, latestVersion: '2.6.0', downloadUrl: 'https://example.com/a', autoUpdate: true, isRunning: true }
    render(<AppRow state={state} onAction={vi.fn()} onInfo={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText('v2.6.0 · updates when closed')).toBeInTheDocument()
  })

  it('locks the Auto-update item while it is on for all apps', () => {
    const onAction = vi.fn()
    render(<AppRow state={{ ...baseState, autoUpdate: true, autoUpdateAll: true }} onAction={onAction} onInfo={vi.fn()} onRetry={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /more options/i }))
    const item = screen.getByRole('menuitemcheckbox', { name: /auto-update/i })
    expect(item).toHaveAttribute('aria-checked', 'true')
    expect(item).toBeDisabled()
    fireEvent.click(item)
    expect(onAction).not.toHaveBeenCalled()
  })

  it('checks just this app for updates from the menu', () => {
    const onAction = vi.fn()
    render(<AppRow state={baseState} onAction={onAction} onInfo={vi.fn()} onRetry={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /more options/i }))
    fireEvent.click(screen.getByRole('button', { name: /check for updates/i }))
    expect(onAction).toHaveBeenCalledWith('check-update', 'axibridge')
    expect(screen.queryByRole('button', { name: /check for updates/i })).not.toBeInTheDocument()
  })
})
