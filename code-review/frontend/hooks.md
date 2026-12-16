---
layer: hooks
applies-to:
  - "src/renderer/**/*.tsx"
  - "src/renderer/**/*.ts"
cross-refs:
  - "state.md"
---

# Hooks and effects

Call state and effect hooks unconditionally at the top level of a component
or custom hook. Give each effect one external system to synchronize with.

- Include every reactive value the effect reads. Move unrelated work into
  its own handler or effect when dependencies change for different reasons.
- Acquire and release the same resource in the same effect. Clean up timers,
  subscriptions and pending work on replacement and unmount.
- Keep derived values in render. Start a user-requested write from the
  interaction that requested it, so remounting cannot replay it.
- Extract a custom hook when a caller can describe its inputs, output and
  cleanup independently of the markup.

If `subscribe` returns a disposer, the effect can return it directly.

```tsx
useEffect(() => {
  if (!source) return;
  return source.subscribe(onValue);
}, [source, onValue]);
```

**Review check.** Set up, clean up and set up again. Only the current
listener should fire. See the [React effect lifecycle](https://react.dev/reference/react/useEffect).
