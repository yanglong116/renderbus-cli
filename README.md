# @renderbus/rft

Renderbus cloud rendering CLI + MCP server (rft), distributed through npm.

```bash
npx @renderbus/rft --version
npx @renderbus/rft auth login
npx @renderbus/rft daemon install --start
npx @renderbus/rft agent install --all --skills
```

## How it works

The package only contains the launcher. `postinstall` downloads
`renderfarmtool_26.1204.575_renderbus_<os>_<arch>.zip` from
`https://cdl.renderbus.com/client/cli/download/renderbus/v26.1204.575/`, verifies it against that directory's `SHA256SUMS`,
and unpacks the binary plus `plugins/` and `skills/` into `vendor/`.
The `rft` bin shim then executes it.

| Env | 作用 |
|---|---|
| `RFT_VERSION` | override the release version (default: package version) |
| `RFT_DOWNLOAD_BASE` | override the download root (intranet mirror / `file://` directory) |
| `RFT_SKIP_DOWNLOAD=1` | install the wrapper only (offline / CI) |
| `RFT_FORCE_DOWNLOAD=1` | re-download even if the same version is already installed |
| `RFT_STATS=0` | disable the install-statistics ping |

Published platforms for this version: win32-x64, darwin-x64, darwin-arm64, linux-x64.

Upgrade with `npm i -g @renderbus/rft@latest` (or `npx @renderbus/rft@latest`).
`rft update apply` replaces the installed binary in place and bypasses npm's
bookkeeping; prefer npm for upgrades.

## Links

- Download root: https://cdl.renderbus.com/client/cli/download
- Product site: https://www.renderbus.com
