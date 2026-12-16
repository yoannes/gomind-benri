---
layer: types
applies-to:
  - "src/shared/**/*.ts"
  - "src/renderer/global.d.ts"
  - "electron/services/**/*.ts"
cross-refs: []
---

# Types and contracts

Keep TypeScript strict. Treat parsed input and data crossing a process
boundary as `unknown` until checked. Validate at the first trusted boundary
and pass the resulting type inward.

## Validation

1. At the input boundary, check shape, allowed values and required fields.
   Reject blank strings where text is required. Bound input bytes before
   decoding, limit collection sizes and validate each element before use.
2. In the service, check relationships between fields, current permissions
   and valid state transitions. Obtain the acting identity from trusted state.
3. In storage, enforce persisted constraints at write time. Handle conflicts
   even when the earlier service check passed.

For example, a batch parser checks the number and shape of entries. The
service checks that the caller may update every target. A conditional write
then detects a record that changed while the request was in progress.

## Contract design

- Prefer a narrow type over `any`, a non-null assertion or a cast. Narrow
  using a runtime check that proves what the next operation requires.
- Use discriminated unions when a field is required only in one outcome.
  Handle every outcome explicitly where it changes behavior.
- Define the meaning of omitted fields, `null`, zero and empty collections.
  Keep serialized field names and units stable across versions.
- Keep wire values serializable. Translate runtime objects and errors into
  explicit data at the adapter. Test older payloads before making a field
  mandatory.

**Example.** A failed parse should carry a reason and a successful parse
should always supply a value.

```ts
type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string };
```
