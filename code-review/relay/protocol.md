---
layer: protocol
applies-to:
  - "relay/src/**/*.rs"
  - "electron/services/**/*relay*.ts"
cross-refs:
  - "../shared/types.md"
  - "../testing.md"
---

# Wire protocols

Define framing, encoding and limits at the transport boundary. For a
newline-delimited JSON stream, send complete records through one serialized
writer. Reserve stdout for protocol data and send diagnostics to stderr.

- Allow one read to contain several frames or only part of one. Bound the
  buffered bytes before decoding. Define how to recover or close on malformed
  input, oversized frames and an incomplete final frame.
- Correlate replies and events with their request or subscription and the
  connection that created it. Complete each pending request at most once.
  Resolve or reject outstanding work when the connection closes.
- Preserve existing field meanings. Coordinate producer and consumer changes
  and specify how unsupported versions or message kinds fail.
- Propagate write and flush failures. Keep an unconfirmed delivery distinct
  from a confirmed rejection.

**Review check.** Split a message inside a multibyte character and append the
next complete frame to the second chunk. Both records must decode in order.
Verify the same exchange with an older supported peer.

## Reconnection

- Define readiness through the required handshake and subscription
  acknowledgements. Bound the wait. Reset the retry counter only after
  readiness, even if opening the transport succeeded earlier.
- Retry transient failures with capped exponential backoff and jitter.
  Bound the attempts or total recovery time. Stop on explicit shutdown,
  incompatible protocols or rejected credentials. Resume after a permanent
  failure only when the relevant configuration or credentials change.
- Cancel pending retries when the owner changes. Ignore callbacks from the
  old connection. Recheck access before restoring read-only subscriptions.
- Refresh authoritative state after a gap unless the protocol guarantees
  replay from a verified cursor. Preserve changes received during refresh.
  Never replay an unacknowledged write just because the connection returned.

**Review check.** Disconnect after sending a write and before its reply.
Reconnect, then deliver the old reply late. Verify that the client restores
the subscription once, reconciles the result and sends no second write.
