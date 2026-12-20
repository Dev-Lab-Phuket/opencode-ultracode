# Installation

Ultracode runs only on macOS on Apple Silicon. Linux and Windows are not supported. You need OpenCode `>=2.3.0 <3.0.0` and Bun 1.4.3 or newer. To build from source, you also need Git and Apple Clang 21 or newer. ASan and UBSan diagnostic builds need the matching Apple sanitizer runtime.

## Build and package

For a prebuilt package, download the versioned `.tgz` asset from [GitHub Releases](https://github.com/Dev-Lab-Phuket/opencode-ultracode/releases) and continue to [Install a packed artifact](#install-a-packed-artifact). GitHub's automatic source archives omit the compiled runtime.

To build the package yourself:

```sh
git clone https://github.com/Dev-Lab-Phuket/opencode-ultracode.git
cd opencode-ultracode
bun install --frozen-lockfile
bun run build
bun scripts/release.ts
bun pm pack --filename opencode-ultracode.tgz
```

Build before packing. The build verifies the pinned QuickJS-NG commit and archive integrity. Release verification creates the engine source archive and checks worker/shim manifests. The package includes source, reference documentation, examples, native binaries/manifests, licenses and engine source. It excludes the dependency checkout and Git metadata. Dependencies are installed separately, not vendored.

A `BINARY_PROVENANCE` error names mismatched fields. Rebuild from trusted sources; never edit a manifest to bless altered bytes. Packing creates an archive, not an OpenCode registration.

## Install a packed artifact

Extract the archive into a fresh directory you control. Run these commands inside the extracted `package` directory:

```sh
cp vendor/dependencies.lock bun.lock
bun install --frozen-lockfile
bun run verify:install
```

Registry or cache access may be needed. Verification never modifies OpenCode configuration. Register the package directory in your server plugin configuration:

```json
{"plugins":[{"package":"/path/to/opencode-ultracode/package","options":{"dataDirectory":"/path/to/ultracode-data"}}]}
```

OpenCode loads the server plugin and terminal sidebar from the same entry. See the [README quickstart](../README.md#install) for where to register the plugin. Use `/reload` if needed when no important workflows are running.

Changing the plugin entry in the OpenCode configuration reloads the plugin, so any running workflows go through restart recovery. Install or upgrade while no workflows are running to avoid this.

The package entry point, `server.ts`, loads the bundle at `dist/server/server.js`. Bundling keeps OpenCode from watching every source module separately. The build and `prepack` regenerate the bundle. The package keeps `src` for provenance checks and native rebuilds.

The packaged skill registers automatically when supported; no manual skill copy is required. Missing required APIs fail explicitly; optional omissions warn. Co-installed plugins need no trust allowlist. Omitted role models use the initiating session model. Launch is automatic unless native launch permissions ask or deny. See [configuration](configuration.md) and [compatibility](compatibility.md).

## Rebuild and provenance

Installation uses relocated prebuilt bytes and does not compile or fetch engine source. `bun run rebuild:native` checks the source archive SHA-256 and extracts into fresh exclusive staging. Sanitizer selftests precede fsynced binary/manifest publication. Failure before publication preserves the old pair; interruption between renames is hash-refused. Byte-for-byte reproducibility is not claimed because toolchain and debug paths can vary.

## Removal

Stop runs and close the host before removing the exact plugin registrations and installation directory. Unknown effects require reconciliation before repeating overlapping work. Keep workspace files and journal data by default, and back up journals for recovery. There is no uninstall hook or recursive workspace cleanup. Remove only directories you explicitly intend to discard.
