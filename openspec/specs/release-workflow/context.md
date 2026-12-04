# Release workflow context

## 8.4.52 — new npm package name

The first unscoped CLI release uses `npm install -g gitguardex`. Existing
users should first run `npm uninstall -g @imdeadpool/guardex` to avoid conflicting
global commands. The old package remains available.

The initial publish creates the package so maintainers can enable GitHub
Actions Trusted Publishing before merging the rename. See
[CONTRIBUTING.md](../../../CONTRIBUTING.md) for the bootstrap procedure and
[spec.md](spec.md) for the release workflow contract.
