---
layer: components
applies-to:
  - "src/renderer/**/*.tsx"
  - "src/renderer/**/*.html"
cross-refs:
  - "state.md"
  - "styling.md"
---

# Components

Give a component one clear responsibility. Split it when independent pieces
have different inputs, lifetimes or reasons to change. File length alone
does not justify another component.

- Name props for the values consumed and the events emitted. Pass the
  specific callback a child needs. Keep unrelated parent state private.
- Use stable keys for items that can move or disappear. Preserve meaningful
  focus and local input across list changes.
- Make pending, empty, unavailable and failed states distinguishable when
  they require different actions. Prevent duplicate submission while a
  non-repeatable action is pending.

**Example.** A list row can accept `onRemove(id)`. Its parent owns the
collection and decides how to update it. The row needs neither the parent's
state setter nor a second copy of the collection.

## Forms and accessibility

- Prefer native controls and support keyboard activation. Use links for
  navigation and buttons for actions. Give every control an accessible name.
  Label icon-only buttons with visually hidden text or an `aria-label`.
- Handle submission on the form so Enter and the submit button share one
  path. Set button types explicitly. Use `type="button"` for secondary
  actions and `type="submit"` for submission.
- Show validation errors next to their fields. Associate each message with
  its input, for example with `aria-describedby`, and mark invalid fields
  with `aria-invalid`. Preserve input and focus the first invalid field
  after a rejected submission.
- Give dialogs an accessible title and a description when the action needs
  explanation. Move focus into the dialog, keep keyboard focus inside a
  modal and return focus to the trigger on close. If the trigger disappeared,
  move focus to the next logical control.

**Review check.** Open a form using the keyboard. Activate a secondary
button, submit invalid input and dismiss the dialog. Check that the first
action never submits, the error is announced and focus returns to the trigger.
