---
layer: styling
applies-to:
  - "src/renderer/**/*.css"
  - "src/renderer/**/*.tsx"
  - "src/renderer/**/*.html"
cross-refs: []
---

# Styling

Use the existing design tokens for recurring colors, spacing and typography.
Name a new token for the role it serves. Keep a value local when only one
component needs it.

- Scope selectors to the component. Reserve global rules for shared tokens,
  resets and intentionally shared primitives. Fix specificity at its source.
- Use CSS for layout, interaction states and responsive behavior. Pass
  genuinely dynamic measurements through a style value or custom property.
- Preserve visible keyboard focus. Give status and error messages a text or
  shape cue in addition to color. Respect reduced motion preferences.
- Allow content to wrap or scroll without hiding controls. When text must
  truncate, provide a way to read the full value using a keyboard.

**Review check.** Try a narrow window, enlarged text and a long unbroken
value. Tab through the controls and confirm that focus and error feedback
remain visible.
