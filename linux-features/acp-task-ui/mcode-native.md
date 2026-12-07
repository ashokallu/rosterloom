# MiniMax Code ACP

MiniMax Code is a separate ACP agent using the user's installed `mcode` CLI and `mcode acp`. Version differences are advisory. The host checks runtime readiness and the selected access mode before starting a session. Account credentials and provider availability are checked when the route is used.

For an installer-managed release, rerun the official shell installer to update the existing prefix. Verify the result with `mcode --version`. The tested CLI version is 0.8.5. [MiniMax Code installation guide](https://github.com/MiniMax-AI/minimax-code/blob/main/docs/installation.md)

See the [ACP feature guide](README.md) and [operating reference](operating-reference.md) for access modes and lifecycle behavior.
