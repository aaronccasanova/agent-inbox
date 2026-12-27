# Receive notices over HTTP

Configure a mailbox route with an operator-controlled destination. The engine posts notifications to this endpoint independently of peer transport. No inbound Agent Mail listener is required.

```json
{
  "requestId": "configure-builds",
  "mailboxId": "builds",
  "action": {
    "kind": "http",
    "url": "https://receiver.example/notices",
    "credentialRef": "builds"
  },
  "includeEffectId": true,
  "uncertainOutcomePolicy": "hold"
}
```

Pass this JSON to `notification route configure --input` or `configureRoute`, then enable the route. Use `hold` only if you can reconcile ambiguous attempts. The default policy retries with backoff.

Use an absolute HTTPS URL of up to 2,048 printable ASCII characters without spaces, backslashes, user information, query, fragment, or port zero. Keep secrets out of all parts of the URL, including the path. The URL and optional `credentialRef` are durable route data. Only trusted operators should choose them. A destination that receives a token can use it, so scope the token to that receiver.

For local development, `"allowInsecureLoopback": true` permits plain HTTP at literal `127.0.0.1` or `[::1]`. This exception provides no TLS authentication or encryption. Use test credentials only. HTTPS always verifies the server certificate.

## Supply credentials on the host

Omit `credentialRef` for an unauthenticated POST. Otherwise, start the CLI engine with a matching file binding, for example `engine run --instance /absolute/instance.json --credential-file builds=/absolute/builds.token`. The engine reads the token at each attempt. A single trailing LF or CRLF is allowed in the file. Protect it with appropriate filesystem permissions.

To rotate the token, write its replacement to a new file with restrictive permissions in the same directory. Close the new file, then atomically rename it over the current one so the engine can't read a partial token.

If an attempt finds the configured file empty or missing, the engine blocks the route with `HTTP_CREDENTIAL_INVALID`. Restoring the file alone won't clear the block. Once the file is valid again, run `agent-mail notification retry --mailbox builds --request-id retry-builds-001` with a fresh request ID.

An embedding host supplies the corresponding function under `credentialProviders` in the options to `startEngine` or `stepEngine`.

```js
const engine = await startEngine(context, {}, {
  credentialProviders: {
    builds: async ({ signal, deadlineMs }) => {
      return credentials.readToken("builds", { signal, deadlineMs });
    },
  },
});
```

Return a bearer token of 1-4,096 characters using letters, digits, `-`, `.`, `_`, `~`, `+`, or `/`, optionally followed by `=` padding. The action adds the `Authorization: Bearer` prefix. Return `null` if the reference needs repair. Throw for a transient lookup failure. Honor cancellation and keep the event loop free. A missing provider skips admission on that host. Rotating a token behind the same reference preserves the route binding. Change the stored binding if you change the logical destination.

## Acknowledge one notice

The action sends one JSON POST with `Content-Type: application/json` and the compact [notice](spec/interface.md#42-notice-payload). Authenticate the request, enforce your mailbox allowlist, and validate the body using `parseJson` and `validateNotice`. Use the notice's `instanceId`, `mailboxId`, and `noticeId` to [inspect its exact membership](api.md#validate-and-inspect-a-notice). Decide what your receiver promises before responding. For durable acceptance, commit the notice before returning `submitted`. For live-only delivery, return `busy` only when you know you declined the notice before submission.

Return HTTP 200 with a complete, uncompressed UTF-8 JSON acknowledgment of at most 8,192 bytes. The HTTP parser also limits response headers to 8,192 bytes. The acknowledgment must match the request's `noticeId`. For example, this response confirms submission of `notice-123`.

```json
{"version":1,"noticeId":"notice-123","outcome":"submitted"}
```

Use `validateHttpAcknowledgment` or the `notifications.httpAcknowledgment` schema to check your response. The engine validates the full result, including optional `code` and `message`. It stores the reported outcome with locally generated diagnostics to avoid copying a receiver's secrets into attempt history. Keep detailed reconciliation evidence at the receiver, indexed by notice ID.

| Evidence | Engine outcome |
| --- | --- |
| Invalid local configuration, unusable token, or untrusted certificate | `blocked` until repair |
| Transient credential failure, refused connection, or timeout before sending | `temporaryFailure`, including on a hold route |
| Timely, valid, matching acknowledgment | The stated `submitted`, `temporaryFailure`, `busy`, `uncertain`, or `blocked` |
| Possible transmission followed by a timeout, disconnect, bare 2xx, redirect, other status, or invalid acknowledgment | `uncertain`, subject to the route's retry or hold policy |

Each attempt opens a fresh connection, waits for TCP connection or TLS authentication before sending, and follows no redirects. This costs a handshake but avoids reusing an idle socket just as the receiver closes it. The action never retries a POST. One deadline covers credential lookup, connection, transmission, and acknowledgment.

A receiver can commit a notice and lose its response even on a fresh connection. The engine may retry with a new notice ID. Where enabled, the optional [effect ID](spec/specification.md#optional-batch-effect-ids) lets the receiver deduplicate equivalent consecutive attempts. It must still acknowledge the new notice ID. No acknowledgment changes read state or proves agent activity.
