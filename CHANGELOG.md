## [0.1.0]

### Added

- OpenViking long-term memory backend for Pi Roam (`justemu.openviking`).
- Connection, Memory and Scope kinds: URL/API key in Pi Secrets, per-place memory
  switches and values, and shared memory scopes mapped 1:1 to OpenViking peers.
- Automatic session capture (worker transcript watcher, server-side OpenViking
  batches/sessions with `peer_id` and `memory_policy`), automatic per-message
  recall injection before model requests, and explicit `search`, `read`,
  `remember`, `forget` agent tools.
- Cleanup of OpenViking sessions and the session peer on permanent session
  removal, and of a scope's peer on scope removal.
- English and German UI texts.
