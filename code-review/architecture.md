---
layer: architecture
applies-to:
  - "electron/**/*.ts"
  - "src/**/*.ts"
  - "src/**/*.tsx"
  - "relay/src/**/*.rs"
  - "relay/Cargo.toml"
  - "package.json"
  - "vite.config.ts"
cross-refs: []
---

# Architecture

Use the entry point to wire dependencies, start the application and
coordinate shutdown. Open connections, start timers and launch workers
through explicit calls. Keep library imports free of these side effects.

| Layer | Responsibility | Dependencies outside the layer |
| --- | --- | --- |
| UI | Render state and express user intent | Public client methods, shared logic and types |
| Transport | Decode input, call an operation and encode its result | Protocol libraries, services and shared contracts |
| Service | Check permissions, apply business rules and coordinate work | Shared logic, storage and external clients |
| Storage and external clients | Perform I/O and translate external formats | Runtime APIs, provider libraries and shared contracts |
| Shared logic | Compute results from explicit inputs | Other pure modules |

Keep dependencies acyclic. Pass a value or a narrow callback when a lower
layer needs input from its caller. Keep framework objects inside the layer
that owns them. Reuse the same service when a second entry point needs an
existing operation. Introduce a new abstraction only for a concrete need.

**Example.** A button and a keyboard shortcut can both call `save(draft)`.
The service validates the change and saves it once per request. The UI
decides where to display a failure. The storage module imports neither the
service nor the UI.
