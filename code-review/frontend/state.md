---
layer: state
applies-to:
  - "src/renderer/**/*.tsx"
  - "src/renderer/**/*.ts"
cross-refs:
  - "../shared/types.md"
---

# State ownership

Choose one owner for each fact. Keep temporary input in the nearest component
that needs it. Lift shared state to the nearest common owner. Keep externally
owned records in one authoritative store or subscription.

- Derive counts, filters and selected records from current inputs. Store a
  stable identifier for a selection. Define what happens when it disappears.
- Preserve a separate editable draft only when it can intentionally diverge
  from the saved value. Define reset, cancel and conflict behavior.
- Represent mutually exclusive states with a discriminated union when
  independent flags would permit invalid combinations.
- Associate asynchronous results, errors and pending indicators with their
  request and scope. Cancel obsolete work where possible and ignore stale
  completions, including cleanup that would clear a newer pending indicator.

**Review check.** Start two reads for the same item, resolve the newer one
first and reject the older one. The UI should keep the newer value without
showing the obsolete error. Checking only the item ID misses this race.
