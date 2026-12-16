# Herdr App mods

`spaces-load` adds activity and load information to the space list. The `main-load` layout uses Herdr App’s bundled tabs bar with the Files and Changes panels.

Install `mods/spaces-load` into the Herdr App `mods/` directory under `~/.config/herdr-app` (or `HERDR_APP_HOME`). Place `layouts/main-load.json` in its `layouts/` directory and select **main-load** in Herdr App. This is a separate layout; it does not replace an existing `main` layout. On NixOS, Home Manager links these paths to the deployed checkout and moves conflicting files aside as `.before-nix`.

The other Herdr App mods are its own bundled defaults. The Claude Code plugin is in `../claude-sidecar`, and the Pi entrypoints remain in the root package.

`jsconfig.json` provides editor completions. JavaScript diagnostics are opt-in with `// @ts-check`. Herdr generates `gpui-kit.d.ts` for its installed runtime when the mod runs. Keep those declarations out of Git.
