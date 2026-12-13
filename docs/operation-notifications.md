# Operation notifications

Moriarty can notify on completed, failed, step-limit, approval-required, and paused operation events. Occurrence deduplication and event classification are shared across transports. Notifications are disabled by default. Configure transports independently; enable either or both.

## External executable

Set `moriarty.operationNotifications.enabled` to `true`, provide `moriarty.operationNotifications.executable`, optional `moriarty.operationNotifications.args`, and select events in `moriarty.operationNotifications.events`. External executables are disabled in untrusted workspaces; configure this transport only in trusted user settings. The executable starts directly without a shell; JSON is sent on stdin:

```json
{"event":"completed","projectId":"/work/project","conversationId":"conversation","timestamp":"2025-01-01T00:00:00.000Z","status":"Operation completed successfully"}
```

Payloads omit prompts, source text, credentials, and transcripts. For example, save as `notify.sh` and configure its path:

```sh
#!/bin/sh
cat >> "$HOME/.cache/moriarty-notifications.jsonl"
```

## Desktop notifications

Set `moriarty.operationNotifications.desktopMode` to `windowNotFocused` or `always` (`off` is the default), and select events independently with `moriarty.operationNotifications.desktopEvents`. Notifications are titled with the workspace name. On Linux the extension launches `notify-send` asynchronously; install a desktop notification service that provides this command. The public VS Code API only provides client-rendered message UI, not a native OS notification API. This adapter does not invoke a command from a Remote SSH (or other remote) extension host. Desktop notifications are therefore unavailable in remote workspaces for now; the extension cannot use the public VS Code API to forward a native OS notification to the local desktop. Unsupported platforms and unavailable services are logged; external delivery is independent and still attempted. Adapters can be added per platform later.

The focused-window mode checks VS Code's current window focus when the event occurs. Neither transport intentionally focuses or opens a window. Failures are logged and never affect agent operations.
