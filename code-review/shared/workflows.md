---
layer: workflows
applies-to:
  - "src/shared/**/*workflow*.ts"
  - "electron/services/**/*workflow*.ts"
  - "electron/services/**/*workspace*.ts"
  - "tests/**/*workflow*.test.ts"
  - "tests/**/*workspace*.test.ts"
cross-refs:
  - "types.md"
  - "../testing.md"
---

# Configuration and state transitions

Separate reading configuration, deciding what is allowed and carrying out an
effect. Keep the decision deterministic and independently testable. A direct
function or a small table is sufficient for a simple transition.

- Parse and validate configuration before use. Document precedence in one
  place. Apply defaults only to values the contract treats as absent.
- Keep configuration declarative. Resolve names against supported operations.
  Configuration alone cannot grant permissions.
- Check the current state and the requested transition before changing
  anything. If state can change during I/O, recheck it or make the write
  conditional on the version originally read.
- Record success only after confirmation. Preserve enough information to
  reconcile a partial or uncertain result without repeating completed work.

**Example.** If an empty list explicitly disables inherited entries,
`override?.length ? override : defaults` loses that choice. When both
`null` and omission mean inheritance, `override ?? defaults` preserves it.
