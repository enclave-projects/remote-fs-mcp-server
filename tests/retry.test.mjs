// Tests for src/retry.ts

import { test } from "node:test";
import assert from "node:assert/strict";

const { withRetry, isTransientError } = await import("../dist/retry.js");

test("isTransientError matches ECONNRESET", () => {
  assert.equal(isTransientError(new Error("read ECONNRESET")), true);
});

test("isTransientError matches EPIPE", () => {
  assert.equal(isTransientError(new Error("write EPIPE")), true);
});

test("isTransientError matches Channel open failure", () => {
  assert.equal(isTransientError(new Error("Channel open failure: open failed")), true);
});

test("isTransientError matches connection closed by peer", () => {
  assert.equal(isTransientError(new Error("Connection closed by peer")), true);
});

test("isTransientError does NOT match permission denied", () => {
  assert.equal(isTransientError(new Error("EACCES: permission denied")), false);
});

test("isTransientError does NOT match ENOENT", () => {
  assert.equal(isTransientError(new Error("ENOENT: no such file")), false);
});

test("withRetry returns immediately on success", async () => {
  let calls = 0;
  const result = await withRetry(async () => {
    calls += 1;
    return 42;
  });
  assert.equal(result, 42);
  assert.equal(calls, 1);
});

test("withRetry retries once on transient error", async () => {
  let calls = 0;
  const result = await withRetry(async () => {
    calls += 1;
    if (calls < 2) throw new Error("ECONNRESET");
    return "ok";
  });
  assert.equal(result, "ok");
  assert.equal(calls, 2);
});

test("withRetry does NOT retry on non-transient error", async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(async () => {
      calls += 1;
      throw new Error("EACCES: permission denied");
    }),
    /permission denied/,
  );
  assert.equal(calls, 1);
});

test("withRetry honors maxRetries", async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls += 1;
        throw new Error("ECONNRESET");
      },
      { maxRetries: 3 },
    ),
    /ECONNRESET/,
  );
  assert.equal(calls, 4); // 1 initial + 3 retries
});

test("withRetry calls beforeRetry between attempts", async () => {
  let calls = 0;
  let beforeRetryCount = 0;
  await withRetry(
    async () => {
      calls += 1;
      if (calls < 3) throw new Error("ECONNRESET");
      return "ok";
    },
    {
      maxRetries: 2,
      beforeRetry: async () => {
        beforeRetryCount += 1;
      },
    },
  );
  assert.equal(beforeRetryCount, 2); // called between attempts 1→2 and 2→3
});

test("withRetry calls onRetry callback", async () => {
  const events = [];
  await withRetry(
    async () => {
      if (events.length < 1) throw new Error("EPIPE");
      return "done";
    },
    {
      onRetry: (_e, attempt) => {
        events.push(attempt);
      },
    },
  );
  assert.deepEqual(events, [1]);
});

test("withRetry custom isTransient", async () => {
  let calls = 0;
  // Treat 'BANANA' as transient, ignore the default list.
  await withRetry(
    async () => {
      calls += 1;
      if (calls < 2) throw new Error("BANANA error");
      return "ok";
    },
    { isTransient: (e) => /BANANA/.test(e.message) },
  );
  assert.equal(calls, 2);
});

test("withRetry does not swallow beforeRetry errors silently when fn still fails", async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls += 1;
        throw new Error("ECONNRESET");
      },
      {
        maxRetries: 1,
        beforeRetry: async () => {
          throw new Error("reconnect failed");
        },
      },
    ),
    /ECONNRESET/, // final error still propagates
  );
  assert.equal(calls, 2);
});
