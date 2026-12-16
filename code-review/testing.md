---
layer: testing
applies-to:
  - "tests/**/*"
  - "relay/**/*.rs"
cross-refs: []
---

# Testing

Choose the smallest test that can observe the failure. For a bug fix, add a
regression case that fails with the original behavior. Assert the public result
and relevant side effects, including effects that must never occur.

| What could break? | Evidence to prefer |
| --- | --- |
| A pure transformation | Table-driven examples for ordinary, boundary and invalid inputs |
| A permission check | Two independent identities, one denied operation and proof that no state changed |
| An asynchronous operation | Controlled completion order, cancellation and a late result |
| A stored format | A fixture from the prior format, migration, reopen and a second load |
| A process boundary | Encode on one side, decode on the other and exercise a rejected message |
| A UI interaction | Operate the control as a user would and observe focus, feedback and recovery |

Use synthetic data, isolated temporary storage and independent fixtures.
Replace external transports or system providers at their boundaries. Exercise
the real decision logic. Keep live credentials and shared services out of
automated tests.

Synchronize on observable events. Bound waits and clean up files, listeners
and child processes even after an assertion fails. For a timeout after a
write, assert the number of writes as well as the returned error.

Avoid repeating the same journey in every layer. Add a higher-level test when
it proves something the lower-level test cannot, such as correct wiring.

## Contract tests

- Use the production encoder and consumer parser where each runs. When
  runtimes differ, exercise both against the same representative fixture.
  Avoid a second schema or a test-only copy of the parser.
- Check the raw wire format independently of the round trip. Assert the
  field names, units and omission rules that other consumers rely on.
  Two implementations can agree on the same mistake.
- Assert the decoded values, target identity and observable state changes.
  Verify persisted effects by reading them back. Exercise malformed input
  and confirm that rejection leaves state unchanged.

**Example.** For a request to set a timeout, check that the encoder emits
`{"timeoutMs":1500}`, the consumer reads 1,500 milliseconds and the intended
record retains that value after reopening. A string in place of the number
must fail validation without replacing the previous value.
