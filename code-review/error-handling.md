---
layer: error-handling
applies-to:
  - "electron/**/*.ts"
  - "src/**/*.ts"
  - "src/**/*.tsx"
  - "relay/src/**/*.rs"
  - "scripts/**/*.sh"
cross-refs:
  - "logging.md"
---

# Error handling

Give callers a stable error code or typed variant for each distinct recovery
action. Keep message text for people. Changing the wording must never change
control flow.

- Distinguish expected absence, invalid input, cancellation and operational
  failure when callers need to respond differently. Treat an unknown code
  as a failure. Never convert a failed read into a successful empty result.
- Preserve the underlying cause internally. Add context only where the layer
  knows something new. Translate errors at the public boundary into a stable
  code and a safe explanation. Keep raw exceptions and provider output private.
- Catch a failure where the caller can recover, clean up or report it. Pass
  it on when another layer owns recovery. Follow the [logging rules](logging.md)
  to avoid duplicate reports.
- Distinguish a rejected write from a lost acknowledgement. Check the
  authoritative result before repeating work with an uncertain outcome.
  Report a failed notification separately from an already committed write.

**Review check.** Change the message attached to a `conflict` code. The
caller should still offer to reload the current value. Return an unknown
code and verify that the caller reports failure without retrying the write.
