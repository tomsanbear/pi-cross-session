import test from "node:test";
import assert from "node:assert/strict";
import { make, send, hold, until, sleep, hasPeer, command, sdkVersion } from "./support/sdk.mjs";

for (const scenario of ["normal-release", "abort-release"]) {
  test(
    `real SDK ${sdkVersion}: ${scenario} preserves queued correspondence`,
    { timeout: 15000 },
    async () => {
      const a = await make(`sender-${scenario}`),
        c = await make(`other-sender-${scenario}`),
        b = await make(`receiver-${scenario}`);
      const gate = hold();
      b.setGate(gate);
      let prompt;
      try {
        prompt = command(b, `USER_BUSY_${scenario}`);
        await until(() => b.calls.length === 1);
        const text = `PEER_${scenario}`;
        assert.equal((await send(a, b, text)).details.status, "queued");
        assert.equal((await send(c, b, "failing test")).details.status, "queued");
        assert.equal((await send(a, b, "field is userId")).details.status, "queued");
        await sleep(40);
        assert.equal(b.calls.length, 1);
        assert.equal(hasPeer(b, text), false);
        assert.equal(
          b.session.agent.hasQueuedMessages(),
          false,
          "busy messages remain in the extension inbox",
        );
        if (scenario === "abort-release") await b.session.abort();
        gate.release();
        await prompt;
        await until(() => b.calls.length === 2 && b.session.isIdle);
        assert.equal(b.calls[0].aborted, scenario === "abort-release");
        assert.equal(b.calls[1].completed, true);
        const batch = b.session.agent.state.messages.filter((m) => m.role === "custom");
        assert.deepEqual(
          batch.map((m) => m.details.text),
          [text, "failing test", "field is userId"],
        );
        assert.deepEqual(
          batch.map((m) => m.details.from.instanceId),
          [a.peer.instanceId, c.peer.instanceId, a.peer.instanceId],
        );
        const request = JSON.stringify(b.calls[1].messages);
        for (const queuedText of [text, "failing test", "field is userId"])
          assert.ok(request.includes(queuedText));
        assert.ok(request.indexOf(text) < request.indexOf("failing test"));
        assert.ok(request.indexOf("failing test") < request.indexOf("field is userId"));
        assert.equal(
          b.session.agent.state.messages.filter(
            (m) => m.role === "custom" && m.details?.text === text,
          ).length,
          1,
        );
        assert.match(JSON.stringify(b.calls[1].messages), /another agent session, not the user/);
        await sleep(40);
        assert.equal(b.calls.length, 2, "no replay or retry of the submitted message");
      } finally {
        gate.release();
        await prompt;
        await b.close();
        await c.close();
        await a.close();
      }
    },
  );
}

test(
  "real SDK: mail arriving during the batch response waits for the following run",
  { timeout: 15000 },
  async () => {
    const a = await make("snapshot-a"),
      b = await make("snapshot-b");
    const original = hold(),
      batch = hold();
    b.setGate(original);
    let prompt, abort;
    try {
      prompt = command(b, "original work");
      await until(() => b.calls.length === 1);
      await send(a, b, "snapshot first");
      await send(a, b, "snapshot second");
      b.setGate(batch);
      // abort() waits for idle too: do not await it while the next run is held.
      abort = b.session.abort();
      original.release();
      await until(() => b.calls.length === 2);
      assert.equal((await send(a, b, "later arrival")).details.status, "queued");
      await sleep(150);
      assert.equal(b.calls.length, 2);
      assert.equal(hasPeer(b, "later arrival"), false);
      const request = JSON.stringify(b.calls[1].messages);
      assert.ok(request.includes("snapshot first"));
      assert.ok(request.includes("snapshot second"));
      assert.ok(!request.includes("later arrival"));
      batch.release();
      await until(() => b.calls.length === 3 && b.session.isIdle);
      await abort;
      await prompt;
      assert.ok(JSON.stringify(b.calls[2].messages).includes("later arrival"));
      assert.deepEqual(b.errors, []);
    } finally {
      original.release();
      batch.release();
      await abort;
      await prompt;
      await b.close();
      await a.close();
    }
  },
);

test("real SDK: new messages arrive after cancellation without a local prompt or resume command", async () => {
  const a = await make("fresh-after-cancel-a"),
    b = await make("fresh-after-cancel-b");
  const gate = hold();
  b.setGate(gate);
  let prompt;
  try {
    prompt = command(b, "work to cancel");
    await until(() => b.calls.length === 1);
    await b.session.abort();
    gate.release();
    await prompt;
    assert.equal((await send(a, b, "new finding")).details.status, "submitted");
    await until(() => b.calls.length === 2 && b.session.isIdle);
    assert.ok(hasPeer(b, "new finding"));
  } finally {
    gate.release();
    await prompt;
    await b.close();
    await a.close();
  }
});

test(
  "real SDK: slow peer startup cannot lose or overlap the next batch",
  { timeout: 18000 },
  async () => {
    const gate = hold();
    let entered = false;
    const a = await make("slow-sender");
    // 0.84.4 sends custom messages straight to _runAgentPrompt. Hold the
    // first provider context there; on current Pi hold the earlier startup hook.
    const [major, minor] = sdkVersion.split(".").map(Number);
    const boundary = major === 1 && minor >= 7 ? "before_agent_start" : "context";
    const b = await make("slow-receiver", {
      extra: (pi) =>
        pi.on(boundary, async () => {
          entered = true;
          await gate.promise;
        }),
    });
    try {
      assert.equal((await send(a, b, "slow initial")).details.status, "submitted");
      await until(() => entered);
      await sleep(5200); // exceed the real 5s submission reservation
      assert.equal((await send(a, b, "after deadline")).details.status, "queued");
      assert.equal(b.calls.length, 0);
      gate.release();
      await until(() => b.calls.length === 2 && b.session.isIdle);
      assert.doesNotMatch(JSON.stringify(b.calls[0].messages), /after deadline/);
      assert.match(JSON.stringify(b.calls[1].messages), /after deadline/);
      assert.deepEqual(
        b.session.agent.state.messages
          .filter((m) => m.role === "custom")
          .map((m) => m.details.text),
        ["slow initial", "after deadline"],
      );
      assert.deepEqual(b.errors, []);
    } finally {
      gate.release();
      await b.close();
      await a.close();
    }
  },
);

test("real SDK: preflight messages are admitted and later delivered exactly once", async () => {
  const preflight = hold();
  let entered = false,
    first = true;
  const a = await make("preflight-a"),
    b = await make("preflight-b", {
      extra: (pi) =>
        pi.on("before_agent_start", async () => {
          if (!first) return;
          first = false;
          entered = true;
          await preflight.promise;
        }),
    });
  let prompt;
  try {
    prompt = command(b, "initial user request");
    await until(() => entered);
    for (const text of ["first preflight message", "second preflight message"]) {
      assert.equal((await send(a, b, text)).details.status, "queued");
    }
    preflight.release();
    await prompt;
    await until(
      () =>
        hasPeer(b, "first preflight message") &&
        hasPeer(b, "second preflight message") &&
        b.session.isIdle,
    );
    const texts = b.session.agent.state.messages
      .filter((m) => m.role === "custom")
      .map((m) => m.details?.text);
    assert.deepEqual(texts, ["first preflight message", "second preflight message"]);
    assert.deepEqual(b.errors, []);
  } finally {
    preflight.release();
    await prompt;
    await b.close();
    await a.close();
  }
});

test("real SDK: loaded managed sessions remain discoverable and reload changes incarnation", async () => {
  const a = await make("managed-a", { managed: true }),
    b = await make("managed-b");
  try {
    assert.ok(a.peer);
    assert.ok(b.peer);
    await send(b, a, "hello child");
    await until(() => a.calls.length === 1 && a.session.isIdle);
    const old = a.peer.instanceId;
    await a.session.reload();
    const listing = await (await import("./support/sdk.mjs"))
      .tool(b, "list_pi")
      .execute("listing", {});
    assert.ok(!listing.details.peers.some((peer) => peer.instanceId === old));
    assert.ok(listing.details.peers.some((peer) => peer.name === "managed-a"));
  } finally {
    await b.close();
    await a.close();
  }
});
