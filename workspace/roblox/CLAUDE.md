# CLAUDE.md — Roblox Domain Standards

Adds the Roblox stack. Applies to every Rojo project (a repo with `default.project.json`); the Godot rules in `games/CLAUDE.md` do not apply.

## Stack (verified: 2026-12)

| Concern | Tool |
|---|---|
| Language | Luau, `--!strict` in every file |
| Files ↔ Studio | Rojo: `rojo build` makes a place file, `rojo serve` + the Studio plugin live-syncs |
| Tests | Lune runs `tests/*.spec.luau` outside Roblox (`lune run tests/run`) |
| Format, lint | StyLua, selene (`std = "roblox"`) |
| Tool versions | `rokit.toml` pins every tool; the cloud setup script installs from it |
| Task runner | Justfile: `just check` runs format check, lint, tests and build |

## Architecture

- **Game rules live in pure ModuleScripts under `src/shared`** that touch no Roblox service, because only those run under Lune. Economy, upgrade, rebirth and reward math, receipt bookkeeping and save-data migration all go there, each with a spec file.
- **Server scripts are thin glue** (services, remotes, leaderstats) and have no automated test: Lune has no Roblox engine and Luau has no coverage tool here. Say so in reviews and issues so it isn't mistaken for an oversight; the Studio playtest covers it.
- **The server owns all state.** Every RemoteEvent and RemoteFunction argument is validated on the server (type, range, rate). The client only asks; cash, items and purchases change only on the server.

## Money and data (wrong here costs real Robux or player saves)

- **`ProcessReceipt` is idempotent:** a `PurchaseId` already recorded returns `PurchaseGranted` with no second grant; otherwise grant and record it in one `UpdateAsync`, and return `PurchaseGranted` only after that write succeeds. Player not in the server, or any failure: `NotProcessedYet`, which Roblox calls again later. A grant before the write duplicates; a lost write loses the purchase.
- Game pass ownership is checked on the server (`UserOwnsGamePassAsync` at join, `PromptGamePassPurchaseFinished` for buys this session), never trusted from the client.
- Every DataStore and `MarketplaceService` call is wrapped in `pcall` with retry; save on `PlayerRemoving` and in `BindToClose`. `UpdateAsync` makes one read-modify-write atomic, but a server writing back its whole cached profile still overwrites another server's write, so hold a session lock in the profile while a server owns it.
- Game pass and developer product IDs live in one config module. The user creates them on the Creator Dashboard; an ID of `0` means not created yet, and the code must skip it, not crash.
- Paid random items (crates, eggs) are gated on `PolicyService:GetPolicyInfoForPlayerAsync().ArePaidRandomItemsRestricted` and show their odds, or the experience breaks Roblox policy.

## Needs the user

Studio runs only on the user's Windows machine: syncing with `rojo serve`, playtesting, publishing a place, turning on "Enable Studio Access to API Services" for DataStores, and creating game passes and products. Hand the user the branch and the exact steps; never claim a Studio pass from here.

## Definition of Done

- [ ] `just check` green (StyLua check, selene, Lune tests, `rojo build`)
- [ ] Every new pure module has a spec file covering each branch
- [ ] User playtest in Studio, which is the only gate for server glue
