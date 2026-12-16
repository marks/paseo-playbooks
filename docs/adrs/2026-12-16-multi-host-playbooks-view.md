# Multi-host Playbooks view through workspace metadata

## Status

Accepted

## Context

Paseo connects to several daemons, but a plugin screen is bound to one host: its plugin RPCs and
subscriptions reach only the daemon selected in Paseo's host picker. Playbook runs and gates are
plugin-owned state stored on each daemon, so the Runs view cannot see another host's runs or decide
its gates through Paseo's plugin RPCs.

Paseo's native APIs already expose other configured hosts (`useHosts`, `getPaseoClient`) and
plugin-owned metadata on workspaces (`setMetadata`, read from workspace snapshots). No upstream
Paseo change was wanted for this feature.

## Decision

Add a plugin-only host bridge carried by Paseo workspace metadata:

- Each daemon's plugin server publishes a compact snapshot of its hot Playbooks state — non-done
  runs, pending launches, and their open gates — under the workspace metadata key
  `playbooks.host-overview`. It publishes on run changes (debounced), on a slow timer for launch
  changes, and clears keys for workspaces with nothing left. Done runs, analytics, profiles and
  other tabs stay local.
- The Playbooks screen adds a device-scoped host multi-select (defaulting to every configured host)
  and reads peers' workspace snapshots through native `getPaseoClient(serverId)` workspace lists.
  Runs and launches are tagged with their host, keyed by host, show their host when several hosts
  are in view, and keep a host's last known state marked offline when it disconnects. Opening a
  workspace or manager passes the host's `serverId` to Paseo navigation.
- Actions on another host's run or gate go through per-operation workspace metadata keys
  (`playbooks.host-cmd.<id>`). The owning plugin server watches its workspace updates, validates the
  method against a whitelist of run/gate/launch actions and its RPC contract, executes the same
  local handler, then replaces the command with a result key (`playbooks.host-result.<id>`). The
  client polls for the result with idempotent operation ids and expiry. Admission polling and gate
  decisions use the same routing.
- The bridge is versioned (`v: 1`); snapshots and results with an unknown version or shape are
  ignored, and a host without the bridge (or older plugin) simply contributes no remote state.

## Consequences

- No Paseo API change is needed and Paseo's own host picker stays single-host; the multi-host
  selection is a Playbooks-screen filter.
- Every participating host must run a plugin version with the bridge. Snapshot payloads live in
  workspace metadata, so only hot state is published and should stay compact.
- Remote actions are eventually consistent: they show pending until the owner answers, fail on
  timeout or expiry, and require shared host permission to write workspace metadata (`entityMetadata`).
- Remote done history, starting runs on another host, and the analytics/quota/profiles tabs across
  hosts remain out of scope.
