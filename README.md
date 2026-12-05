# SignalNtfyBridge

Send plain text from private ntfy topics to selected Signal contacts, and receive
their replies in ntfy. Signal contacts only need Signal. The bridge uses a linked
[signal-cli](https://github.com/AsamK/signal-cli) daemon over a local Unix socket.
SignalBot is not required.

## Setup

1. Link a Signal device and start signal-cli in multi-account daemon mode with
   `--socket` and `--receive-mode manual`. Use one linked account and restrict
   its socket to your user.
2. Configure self-hosted ntfy with anonymous access denied. For each contact
   alias, create an outbox named `ALIAS` and an inbox named `ALIAS-replies`.
   Give your ntfy client read/write access to the outbox and read-only access
   to the inbox. Give the bridge account read-only access to the outbox and
   write-only access to the inbox.
3. Run `bun install --frozen-lockfile`. Put the bridge's `username:password` in
   a private file (mode 0600), never in the repository. Set these variables
   when needed, or use a local systemd drop-in:

   | Variable | Default |
   | --- | --- |
   | SIGNAL_NTFY_SOCKET | $XDG_RUNTIME_DIR/signalbot/rpc.sock |
   | SIGNAL_NTFY_URL | http://127.0.0.1:8080 (loopback only) |
   | SIGNAL_NTFY_AUTH_FILE | ~/.config/signal-ntfy/publisher-auth |
   | SIGNAL_NTFY_ROUTES_DIR | ~/.config/signal-ntfy/routes |
   | SIGNAL_NTFY_PREFIX_ALIAS | Unset; optionally add `ntfy》` with no space to outgoing Signal messages for one route alias |

4. Run `bun src/cli.ts route ALIAS` in a terminal. Select the contact by name.
   This step saves an account identifier locally; it does not send a message.
5. Run `bun src/cli.ts run`, or adjust, install and enable the example systemd
   user unit. To run before login, enable lingering for that user.
6. Subscribe to both topics in ntfy. Compose in the outbox, read replies in the
   inbox. Mute the outbox if you do not want alerts for your own posts. Do not
   use the ntfy test button on a live outbox: it may send a Signal message.

## How the watcher works

The bridge and the optional SignalBot watcher are separate subscribers to
signal-cli's local JSON-RPC socket. Neither polls Signal history. The bridge
extracts only new direct messages, drops its own sends and control events, then
matches the sender against a locally selected contact. Only matching redacted
replies go to the contact's ntfy inbox. The outbox is a separate subscription
that can send only to that fixed contact.

### One-topic mode

Set SIGNAL_NTFY_SINGLE_TOPIC=1 and grant both your app login and the
bridge account read/write access on the alias topic. No separate replies topic
is required. Publish plain messages without titles; incoming posts show the
sender's display name. The bridge marks its replies with a reserved sequence ID
and also ignores titled posts in this mode so nothing echoes back to Signal.
The default two-topic setup is unchanged.

No outbox history is replayed after downtime. A successful ntfy POST does not
confirm Signal delivery. If Signal does not confirm a send, the bridge posts a
generic warning and does not automatically retry. It does not forward group,
disappearing or view-once replies. Incoming previews are uncached and redact
phone-like numbers. The ntfy leg is not Signal end-to-end encryption, and
outbox retention follows your ntfy server settings.

`bun run check`, `bun test`, and `bun audit` verify the client with synthetic
messages. No test contacts a real Signal user.

Extracted from [SignalBot](https://github.com/NamTheDev/SignalBot).
[MIT License](LICENSE) · [AI disclosure](AI_DISCLAIMER.md)

### Optional ingress guard

To stop ntfy from creating default placeholders before the bridge sees them,
build the dependency-free Go program in guard/ and put it between the
private HTTPS listener and the local ntfy service. For the bundled systemd
user unit, set NTFY_GUARD_TOPIC to the conversation topic using a local
drop-in. The default ingress and upstream are loopback ports 8794 and
8793. The guard rejects empty text, JSON and URL publishes to that one
topic; it leaves subscriptions and unrelated topics alone. Run go test
inside guard/ to test the policy. The bridge still ignores bare placeholders
as a fallback but does not delete published posts.
