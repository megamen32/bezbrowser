# Public releases and automatic updates

The public repository is `https://github.com/megamen32/bezbrowser`. Update clients do not need a GitHub token. The stable channel is the release asset:

`https://github.com/megamen32/bezbrowser/releases/latest/download/stable.json`

The manifest binds a stable version, the exact source commit, the public source digest, and the archive's HTTPS URL, SHA256 and byte count. Archives use the existing public file allowlist. Installation credentials, browser bootstrap files, local state and dependencies are excluded. Runtime credentials remain in each protected installation; public downloads do not grant MCP or browser access.

## Publishing

After the candidate passes tests and live acceptance, integrate through the normal pull request. Confirm that package and extension versions agree, then push the matching `vX.Y.Z` tag on main. The release workflow checks out that exact tag, runs the test suite, builds the deterministic ZIP and manifest, uploads all assets to a draft release, and only then publishes it as latest. It uses a standard GitHub-hosted Ubuntu runner and the short-lived workflow token only for publication.

The same workflow can be started manually for an existing stable tag on main. All stable publications share one concurrency group. Before promotion, the publisher requires a successful GitHub release listing and a version newer than every published stable release; a delayed older run cannot move the stable channel backwards. It also refuses to overwrite an existing release. If publication is interrupted, inspect the existing draft and uploaded assets before continuing; do not blindly rerun an uncertain publication. Never replace a published version with different bytes. Publish a new version instead.

## Verification

Read `stable.json` and download its archive without an Authorization header. Verify the byte count and SHA256, then verify the extracted public source digest before installation. Use the supported installer with its target identity, current-release comparison, active-operation gates and rollback receipt. A local file version or a successful daemon health check does not establish that Chrome loaded the new extension. Completion requires the connected worker's executing version and a real supported command on that same connection.

The source publisher is `scripts/release-manifest.mjs`. It refuses a mismatched tag, unsafe repository path, mutable archive name, invalid source commit, modified archive or receipt without credential exclusion.
