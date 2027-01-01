# Relay contract cases

Planned TS-to-Rust wire contract cases run serially against the real compiled native `benri-relay` binary (`target: relay`). Catalog rows describe planned coverage, not run results.

| # | Command / boundary | Happy | Sad and edge cases |
| --- | --- | --- | --- |
| RELAY-001 | `hello` handshake | Startup emits `{ type: "hello", runtime: "rust", version, arch, hostname, os }` with `version` matching `relay/Cargo.toml`. | — |
| RELAY-002 | `ping` | `ping` returns `{ type: "pong", ts }` with a numeric timestamp. | — |
| RELAY-003 | Malformed input | Subsequent valid commands continue working after recovery. | Invalid JSON emits `{ type: "error", message }` without crashing the relay process. |
| RELAY-004 | `terminal_input` | Active PTY subscription returns `rpc_result` `{ ok: true }` and streams `terminal_data` with raw PTY output. | Unknown or unsubscribed `subId` returns `rpc_result` `{ ok: false, error }`. |
| RELAY-005 | `benri_terminal_create` | Valid absolute `worktreePath` spawns a detached PTY worker and returns `{ handle: "benri-term-...", meta }`. | Relative path or missing directory returns `rpc_result` `{ ok: false }` with no session created on disk. |
| RELAY-006 | `benri_sessions_list` / kill / delete | Created terminal appears in `benri_sessions_list`; `benri_terminal_kill` + `benri_session_delete` removes it cleanly. | Deleting a nonexistent or invalid session ID fails without affecting other sessions. |
| RELAY-007 | Cross-owner isolation | Owner A lists/deletes only Owner A's private sessions and accounts. | Owner B cannot read, archive, or delete Owner A's private session or account (and traversal IDs are rejected). |
| RELAY-008 | `shutdown` | `shutdown` cancels active subscriptions and exits cleanly with code `0`. | Closing stdin triggers clean shutdown without leaving orphan worker processes. |
| RELAY-009 | `benri_agent_steer` | Interrupt the active turn of a private session, resume with the selected message and consume the remaining messages in order. | Reject the wrong owner, malformed or unknown IDs, stale turns and already consumed messages without interrupting the new turn. |
| RELAY-010 | Queue identity | Match accepted messages to the transcript by queue ID, including two identical prompts. | A repeated tool ID after an interruption belongs to the new turn. Verify each prompt reaches the CLI exactly once per submission. |
| RELAY-011 | Repeating Code review | Start with the whole branch, then use the failed commit as the base and verify the repaired commit. | When no rule matches, still narrow the eligible files to the repair and run verification again. |
| RELAY-012 | Review memory | Carry the earlier rule, fix note, commit, verification diagnosis and successful jobs into the repair and editor prompts. | Exclude failed jobs and raw reports. Keep history out of scoring and out of a new run in the same workspace. |
| RELAY-013 | Review scope | Score the full file first, then score and rescore only the changed helper lines. Commit the permitted fix and verify the final commit. | Reject an edit to an unrelated guest fixture in the same file before staging. Reject requests for a file outside the repair. Neither case advances to verification. |
| RELAY-014 | Code review recovery | Give recovery prior findings and let the relay commit and rescore an in-scope fix. | Block an out-of-scope guest rewrite by recovery and leave the repair commit intact. |

Use `bash e2e/run.sh run --target relay --tag review` for RELAY-011 through RELAY-014.
The no-match journey runs the packaged relay. The scoring journeys build a temporary
native relay with the HTTPS transport replaced by a local Jev fixture. They use
the same Git, scoring, worker and job code and require no external accounts.
