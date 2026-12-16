---
layer: frontend-index
applies-to:
  - "src/renderer/**/*"
  - "vite.config.ts"
cross-refs: []
---

# React and the renderer

Keep rendering deterministic. Given the same props, state and context, a
component should describe the same UI. Start user actions in event handlers
and synchronize external systems through effects with a defined lifetime.

- Keep privileged operations behind a typed client. UI modules can request a
  result and render its status without importing OS or process APIs.
- Keep component files focused on rendering. Export only components as
  runtime values from `.tsx` files. Put exported hooks, context objects,
  constants and pure helpers in sibling `.ts` modules and import them
  directly. Keep private details local.
- Keep pure transformations in ordinary functions. Extract a component for
  an independently understandable part of the UI and a hook for stateful
  behavior with its own lifecycle.
- Keep dependencies local to the components that need them. Introduce a
  provider when a subtree actually shares a value or lifetime.
- Let profiling or a demonstrated identity requirement justify memoization.
  Correctness must survive a fresh render.

**Example.** Keep `FilterPanel` in `FilterPanel.tsx`. If another view needs
the same stateful behavior, export `useFilters` from a sibling `.ts` file.
Both views can then use the hook independently.

## Review by concern

- [Components](components.md) for composition, input and accessibility
- [Hooks](hooks.md) for effects, dependencies and subscriptions
- [State](state.md) for ownership, derivation and asynchronous results
- [Styling](styling.md) for layout, themes and visual feedback
