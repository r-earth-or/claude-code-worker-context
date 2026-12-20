# Security Policy

## Supported Versions

`@cross-device-superagent/claude-code-worker-context` is currently in early **alpha**. Security fixes are applied to the latest commit on `main` and the latest `0.1.x` release.

| Version | Supported |
| --- | --- |
| `0.1.x` / `main` | Yes |
| Older snapshots | No |

## Reporting a Vulnerability

Please report security vulnerabilities **privately** via GitHub Private Vulnerability Reporting under the **Security** tab of `r-earth-or/claude-code-worker-context` (**Report a vulnerability**). Do not open public issues for security bugs.

For vulnerabilities affecting the center, Worker runtime, or cross-repo trust model, see the main policy in [`r-earth-or/cross-device-superagent` SECURITY.md](https://github.com/r-earth-or/cross-device-superagent/blob/main/SECURITY.md).

## Security Notes

- **Privileges**: This plugin runs inside the Superagent Worker process with full Worker privileges.
- **Permissions**: Delegated turns inherit the device's local Claude Code permission configuration with `auto` as the floor (stronger local modes such as `bypassPermissions` are preserved). Tool approvals, user questions, and plan approvals are routed through `askCenter` when available.
- **Credential isolation**: All `SUPERAGENT_*` environment variables are stripped before spawning Claude Code subprocesses.
- **Supply chain**: Official releases are published exclusively via GitHub Actions using `npm publish --provenance` (`publishConfig.provenance: true`). Workers refuse to install official plugin versions without matching npm provenance.
