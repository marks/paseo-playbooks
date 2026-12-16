# Multi-host Playbooks view through workspace metadata

## Status

Accepted

## Context

Paseo connects to several daemons, but a plugin screen is bound to one host: its plugin RPCs and
subscriptions reach only the daemon selected in Paseo's host picker. Playbook runs and gates are
plugin-owned state stored on each daemon, so the Runs view cannot see another host's runs or gates
through Paseo's plugin RPCs.

Paseo's native APIs already expose other configured hosts (`useHosts`, `getPaseoClient`) and
plugin-owned metadata on workspaces (`setMetadata`, read from workspace snapshots). No upstream
Paseo change was wanted for this feature.

## Decision

Ship the cross-host view **read-only first**, through a publish/read bridge carried by Paseo
workspace metadata:

- Each daemon's plugin server publishes a compact snapshot of its hot Playbooks state — non-done
  runs, pending launches, and their open gates — under the workspace metadata key
  `playbooks.host-overview`. It publishes on run changes (debounced) and on a slow timer for launch
  changes, and clears keys for workspaces with nothing left. Done runs, analytics, profiles and the
  other tabs stay local.
- The Playbooks screen adds a device-scoped host multi-select (defaulting to every configured host)
  and reads peers' workspace snapshots through native `getPaseoClient(serverId)` workspace lists.
  Runs and launches are tagged with their host, keyed by host, show their host when several hosts
  are in view, and keep a host's last known state marked offline when it disconnects. Opening a
  workspace or manager passes the host's `serverId` to Paseo navigation.
- Mutations stay on the host that owns the run. Another host's runs and gates are shown but their
  decisions and actions are not offered: gate decide/defer/return, archive, mark seen,
  priority/exemption and launch dismiss are hidden for remote items, and the gate rows point at the
  owning host's workspace instead. There is no command inbox.
- The bridge is versioned (`v: 1`); snapshots with an unknown version or shape are ignored, and a
  host without the bridge (or an older plugin) simply contributes no remote state.

## Consequences

- No Paseo API change is needed, Paseo's own host picker stays single-host, and the read-only path
  has no cross-host mutation surface to abuse: workspace metadata can only leak the hot summary, not
  trigger run actions.
- Every participating host must run a plugin version with the bridge. Snapshot payloads live in
  workspace metadata, so only hot state is published and should stay compact. For now a snapshot is
  the full run summary (step/block structure included) so remote rows render like local ones; if
  payload size becomes a problem, the detail can move to an on-demand read instead.
- A pending launch with no workspace and no run on its host has no metadata anchor to ride on, so it
  is not published (rare: launches normally reserve or create a workspace).
- Cross-host decisions require opening the owning host's workspace; the unified view is for
  visibility and triage, not for acting in place.
- The sidebar "Needs you" badge stays active-host-only for now: it has no screen context to share
  the host selection, so it can disagree with the merged count on the screen.
- Remote done history, starting runs on another host, and the analytics/quota/profiles tabs across
  hosts remain out of scope.
