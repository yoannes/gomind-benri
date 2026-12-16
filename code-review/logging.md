---
layer: logging
applies-to:
  - "electron/**/*.ts"
  - "src/**/*.ts"
  - "src/**/*.tsx"
  - "relay/src/**/*.rs"
  - "scripts/**/*.sh"
cross-refs: []
---

# Logging

Log a failure once at the boundary that handles it. Lower layers return
the cause. Use the existing logging path and keep diagnostics separate
from any output that another process parses.

- Use a stable event name and structured fields for the operation, outcome
  and relevant context. Use the same opaque request ID across layers when
  available. Include units in measurements.
- Select safe fields before formatting or forwarding an event. Apply the
  same redaction to nested causes, debug output and diagnostic reports.
  Exclude credentials, personal data, raw payloads, command arguments and
  captured output. Prefer a safe error code to an unfiltered exception.
- Keep routine retries quiet. Summarize repeated failures with an attempt
  count and final outcome so one outage cannot flood the logs.

**Example.** A failed read can be diagnosed with the following fields.

```json
{"event":"read_failed","requestId":"r7","code":"timeout","attempts":3,"elapsedMs":1500}
```

**Review check.** Put a synthetic marker in a nested error and its input.
Verify that the event identifies the failed operation and that the marker
is absent from every diagnostic destination.
