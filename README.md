# OpenViking Memory

A [Pi Roam](https://github.com/earendil-works/pi) plugin that adds an [OpenViking](https://github.com/volcengine/OpenViking) long-term memory backend to Pi Roam sessions.

OpenViking extracts durable memories from conversations (profiles, preferences, entities, events, and more) and stores them in a hierarchical context database. This plugin connects Pi Roam to an OpenViking server so that:

- session conversations are captured and committed automatically, and
- relevant memories are recalled before each user message and injected as quoted context, and
- agents can explicitly search, read, remember and forget memories.

## Design

### Permission boundary

Pi Roam's permission model is **place × role**: `Global → workspace → session`, roles `Viewer < Participant < Editor < Admin`, inherited down the place tree, with `Private` places, `Hide`/`Disable here`, `Override here`, `None` rows, groups, plugin roles and elevations. The plugin does not invent a parallel permission model. Its memory scopes are ordinary Pi Roam things that follow the same things layer:

- **Memory scope** (`justemu.openviking.scope`): a configuration thing living at a place. It maps 1:1 to an OpenViking **peer**. Its visibility, inheritance, Hide/Disable, roles and Private behaviour are exactly those of the place where it lives. A thing moved to another place changes who can access its memories immediately; no data migration is needed.
- **Session scope**: each Pi Roam session has an implicit scope whose peer is derived from the session id. It is only available to that session's agents and to people who can read the session transcript.
- **Roles / ticks**: reading a scope follows `Viewer`; agents use it through the `use` tick; writing (explicit `remember`/`forget`) follows `Editor` read at the place where it is opened (`here`), so a session's own agents and inherited project Editors can write, while a Participant invited only to a session cannot. Configuration of memory settings follows the standard people-Editor / agents-Admin rule.

At every recall, read, remember, forget and capture, the plugin's server code re-reads the Pi Roam things layer for the calling session and only talks to OpenViking for the peers the things layer lets that session use. Role data is never stored in OpenViking.

### Isolation in OpenViking

One Pi connects to one OpenViking account/user. Every peer this plugin creates is prefixed with `piroam-` (and every OpenViking session with `piroam-`), so it can safely share an OpenViking user with other agents that write transcripts there.

- Every OpenViking request carries `X-API-Key` and, for peer queries, `X-OpenViking-Actor-Peer: piroam-…` plus an explicit `target_uri` restricted to that peer's memories. Results are filtered again by URI prefix.
- OpenViking sessions are created with `memory_policy: { self: { enabled: false }, peer: { enabled: true }, memory_types: [...] }`. Memories from a Pi Roam conversation are extracted only into that scope's peer; user-level memories written by other agents are neither read nor written.
- Cleanup removes only the plugin's own OpenViking sessions and `piroam-…` peers.

OpenViking peers are a soft boundary: any client holding the same OpenViking user key can bypass `actor_peer_id` if it knows a peer id. Keep the OpenViking API key server-side only, enable OpenViking authentication, and do not expose the key to agent shells or workspace files.

### Features

- **Connection** (`justemu.openviking.connection`, seeded at Global): OpenViking server URL and API key. The key is stored in Pi's secrets vault (`pi.secrets`) and is read only by server code when building a request.
- **Memory settings** (`justemu.openviking.memory`, override kind, seeded at Global): switches for automatic recall, automatic capture, agent memory tools and agent management, plus values:
  - `recallLimit` (default 5 hits), `maxContextChars` (default 4000),
  - `commitMessages` (default 10), `commitTokens` (default 50000),
  - `memoryTypes` (default `profile, preferences, entities, events`; `cases`, `trajectories` and `experiences` are opt-in),
  - `captureToolSummaries` (default off) and `captureToolResults` (default off, bounded).
- **Automatic capture**: a session worker follows committed transcript entries of its conversations and sends new user/assistant text (with speaker attribution; no system prompts, instructions, injected recall blocks, or tool outputs by default) to the server. The server writes batches to an OpenViking session and commits when the configured message/token thresholds or idle period are reached (and before compaction). `remember` commits immediately.
- **Automatic recall**: before each user message, the worker asks the server to search the effective memory scopes (session scope first, then nearest scope up to Global), bounded by `recallLimit` and `maxContextChars`, with a short timeout and fail-open behaviour. The result is added to that request only as quoted `<openviking-memory>` context, never as instructions. A small per-conversation cache avoids repeated recalls during tool rounds.
- **Agent tools** (behind code mode, namespace `justemu__openviking__memory`): `search`, `read`, `remember`, `forget`, plus the kind's own `make`, `config`, `switch`, `configure` while `manage` is on.
- **Lifecycle**: archiving keeps memory; permanently removing a session deletes its OpenViking sessions and its session peer; removing a scope thing deletes its peer.

### What it does not do

- It does not take over Pi Roam's compaction; Pi Roam keeps its native compaction. Pending captures are flushed before compaction when the recall switch is on.
- It does not mirror OpenViking skills, resources or rules into Pi Roam, does not bridge OpenViking's MCP server, and does not create per-person agent memory.
- It does not share peers with other agents' projects (all peers are `piroam-…`).

## Requirements

- Pi Roam `1.12.0` or newer.
- An OpenViking server reachable from the Pi's server, with authentication enabled (an API key) and working VLM/embedding models configured for memory extraction.
- An OpenViking user API key stored in Pi's secrets vault.

## Install

From a local checkout:

```sh
pi-roam plugin install /path/to/piroam-openviking
```

From GitHub:

```sh
pi-roam plugin install github:justemu/piroam-openviking
```

Or from npm (once published):

```sh
pi-roam plugin install npm:piroam-openviking
```

Then apply the plugin in Pi Roam (`pi__control__plugins__apply` or **Apply** on the Plugins page).

## Configure

1. Open **Settings → Things → OpenViking** (Global) and set the OpenViking **Server URL** and **API key**.
2. Use **OpenViking memory** settings at Global (or make an override at a project/session) to turn automatic recall/capture/tools on or off and adjust values.
3. Optional: add an **OpenViking memory scope** at Global or a project workspace to share memories across the sessions below that place. Each scope maps to one OpenViking peer; use `Hide`/`Disable here` to stop a scope applying at a place.
4. Session memory works automatically without creating a scope.

### Memory types

`profile`, `preferences`, `entities`, `events` are enabled by default. `cases`, `trajectories` and `experiences` are opt-in; enabling `experiences` activates OpenViking's heavier Agent Evolution pipeline (cases and trajectories). Check your OpenViking version's support for peer memory per type.

## Privacy and security notes

- The OpenViking API key is kept in Pi Secrets, used only by the plugin's server facet. Workers, pages and agents never receive it.
- OpenViking is an external service: memories live outside Pi Roam's data directory and Pi Roam backups do not include them. Use OpenViking's own backups/encryption and configure at-rest encryption and privacy masking there as appropriate.
- The plugin never reads user-level OpenViking memories or other agents' peers; extraction is restricted to the plugin's peers (`self` extraction is disabled).
- Do not place the OpenViking API key in `ovcli.conf`, environment variables, or workspace files that Pi Roam agents can read: a shell on the Pi's machine could otherwise call OpenViking directly and bypass peer scoping.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
```

`npm run check` runs TypeScript, Biome and `pi-roam plugin check`.

## License

MIT
