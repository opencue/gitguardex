# OpenViking lane context

GitGuardex can look up relevant context when starting a lane and save a Markdown
summary when finishing one. Set up the endpoint and credentials in your local
Git config or environment. Local Git config is shared by all linked worktrees.
Replace the example account, resource root, and key file path with your own.

```bash
git config --local guardex.openviking.url http://127.0.0.1:1933
git config --local guardex.openviking.account example-dev
git config --local guardex.openviking.user agent
git config --local guardex.openviking.root viking://resources/example-dev
git config --local guardex.openviking.keyFile '~/.config/example-project/openviking.env'
git config --local guardex.openviking.keyVar OV_ROOT_API_KEY
```

`GUARDEX_OPENVIKING_URL`, `GUARDEX_OPENVIKING_ACCOUNT`, `GUARDEX_OPENVIKING_USER`,
`GUARDEX_OPENVIKING_ROOT`, `GUARDEX_OPENVIKING_KEY_FILE`, and
`GUARDEX_OPENVIKING_KEY_VAR` override the corresponding fields. Set
`OPENVIKING_API_KEY` to override the dotenv key file. Relative key paths resolve
from the main worktree. Keep the key file private and outside version control.
The integration requires a configured URL and key. Remote endpoints require HTTPS.

Authentication follows the server's mode. In OpenViking's default `api_key` mode,
leave `account` and `user` unset and use a tenant (user) key: only the bearer key is
sent. In `trusted` mode (a private gateway such as the example above), set both
`account` and `user`; they are sent as `X-OpenViking-Account` / `X-OpenViking-User`.
Setting only one of the two is rejected. To use an `api_key` endpoint without
editing the shared local config, set `GUARDEX_OPENVIKING_AUTH_MODE=api_key`
(or `guardex.openviking.authMode api_key`); the identity pair is then dropped.

`gx branch start` and `gx agents start` show up to five results from the configured
root. Finishes write to `<root>/lanes/<host>/<owner>/<repo>/<branch-slug>.md`
using the origin remote. Without a network origin, the path is
`<root>/lanes/local/<repo>-<8-hex-hash>/<branch-slug>.md`, with the hash derived
from the absolute common Git directory. A slash in the branch name becomes
`_2f_`, keeping the summary in one file.
`gx branch finish --no-context`, `gx finish --no-context`, and
`gx ship --no-context` skip the write. OpenViking errors produce a warning and
preserve the lane command's result. `gx doctor` reports the local configuration state.
