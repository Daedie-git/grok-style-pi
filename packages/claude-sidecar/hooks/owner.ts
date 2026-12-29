type Env = { HOME?: string; USERPROFILE?: string; HERDR_ENV?: string; HERDR_SUBAGENTS_HOST?: string; HERDR_PANE_ID?: string; HC_TERMINAL_ID?: string }

// The launcher's state directory and owner name, or undefined outside a Herdr pane or Herdr app terminal.
export function identity(env: Env): { dir: string; owner: string; hcTerminal?: string } | undefined {
  // Claude on Windows often has no HOME; the launcher's Git Bash HOME is the user profile.
  const home = env.HOME || env.USERPROFILE
  // The launcher's choice of pane (herdr-runner/src/host.ts), so the two cannot name different owners. A hooks module
  // cannot import across that directory's link; tests/runner/features.spec.ts holds them together.
  const herdr = env.HERDR_ENV === '1', hc = !!env.HC_TERMINAL_ID, forced = env.HERDR_SUBAGENTS_HOST
  const host = forced === 'herdr' ? 'herdr' : forced === 'hc' ? (hc ? 'hc' : 'herdr') : herdr && (env.HERDR_PANE_ID || !hc) ? 'herdr' : hc ? 'hc' : 'herdr'
  const id = host === 'hc' ? env.HC_TERMINAL_ID : env.HERDR_PANE_ID
  if (!home || !id) return undefined
  const owner = `sc-${(host === 'hc' ? `hc-${id}` : id).toLowerCase().replace(/:/g, '-')}`
  return { dir: `${home}/.cache/claude-sidecar`, owner, ...(host === 'hc' ? { hcTerminal: id } : {}) }
}
