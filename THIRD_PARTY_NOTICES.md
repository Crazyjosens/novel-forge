# Third-party notices

## DeepSeek Harness (DSH)

This plugin runs inside DeepSeek Harness and uses its public plugin, RPC, and sidebar APIs.
No DSH source is vendored into this package.

## oh-story / @oh-story/dsh (pinned read-only assets)

- `vendor/oh-story/` is a read-only, version-pinned subset of `@oh-story/dsh@0.2.0`
  (bundled Oh Story 0.14.0, upstream commit `7806f35843c1bd083f0d3f5c138e097f3564e47a`).
- Source tarball SHA-256: `7f36898515cb4b430b3caa6e932174f16c8bd2ddc0b81ac2319c94f20de6eb4`.
- License: MIT. See `vendor/oh-story/LICENSE` and `vendor/oh-story/LICENSE.upstream`.
- Copyright: `worldwonderer` (`@oh-story/dsh`), `oh-story-claudecode` (`oh-story`).
- S0 only pins and records these assets; no S0 runtime code calls them, and no file
  in `vendor/` is generated from any legacy local project.

## Borrowed low-level patterns

`src/atomic-write.js` and `src/lock.js` adapt durable atomic-write and atomic-mkdir
lock patterns proven in earlier local plugin work. They were rewritten for this
plugin's own data root and error types; no legacy data, state, or commit history is
included.
