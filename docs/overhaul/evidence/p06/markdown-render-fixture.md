# Reliability review

The queue keeps each operation until a durable claim succeeds. The `withQueuedOperation` callback holds ownership while the runner starts and persists its result.

## What changed

- The latest saved prompt is checked before execution, including its identity and revision.
  - Concurrent edits and deleted prompts stay out of the runner.
  - A second process cannot claim the same operation while the first owns it.
- The full application benchmark uses [the performance notes](https://example.com/pace/performance/long-path) for the workload and records visible input.

### Follow-up checks

1. Run `tests/queue-lifecycle.test.ts` in an isolated environment.
2. Compare the long_identifier_for_saved_conversation_revision against the expected result.
3. Review scroll anchoring, resize behavior, and Unicode text: café, 東京.

```ts
const claimed = await store.withQueuedOperation(session, operation, run);
if (!claimed) return;
```

| Check | Result |
| --- | --- |
| Durable claim | Verified |
| Late update | Preserved |

## Remaining work

Check the saved history after restart and inspect [detailed documentation](https://example.com/docs/a-long-link-that-should-wrap-cleanly) before closing the stage.
