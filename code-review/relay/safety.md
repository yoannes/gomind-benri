---
layer: safety
applies-to:
  - "relay/src/**/*.rs"
cross-refs:
  - "../testing.md"
---

# Rust safety

Prefer safe standard library APIs. Isolate necessary `unsafe` operations in
the smallest practical block behind an interface whose callers can uphold
its requirements.

- Explain each unsafe block with a nearby `// SAFETY:` comment. State the
  preconditions and the evidence that makes them true at this call site.
  Document caller obligations on an unsafe function under `# Safety`.
- Check lengths, offsets, integer conversions and system call results before
  indexing, allocating or using returned handles. Keep untrusted input and
  ordinary I/O failures off panic paths.
- Express ownership in types. Use an [owned file descriptor](https://doc.rust-lang.org/std/os/fd/struct.OwnedFd.html)
  for an acquired descriptor and a borrow for temporary use. Ensure that
  exactly one owner closes it on every exit path.
- Keep foreign data within its valid lifetime. Check alignment, initialization
  and allocation bounds before exposing memory through a safe reference.

**Review check.** For a [slice built from a raw pointer](https://doc.rust-lang.org/std/slice/fn.from_raw_parts.html),
identify the allocation, prove the length fits, and explain what keeps it
alive for the full borrow. Check the zero-length case separately.
