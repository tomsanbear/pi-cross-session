// Count actual registry reads and Git launches while using the SDK loader and private IPC.
import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

test("discovery is shared only within a listing or a burst of autocomplete requests", async (t) => {
  const read = fsp.readdir;
  let scans = 0;
  fsp.readdir = async (...args) => {
    if (String(args[0]).endsWith("/peers")) scans++;
    return read(...args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fsp.readdir = read;
    syncBuiltinESMExports();
  });
  const { component } = await import("./support/component.mjs");
  let provider;
  const configure = (ctx) => {
    ctx.mode = "tui";
    ctx.ui.addAutocompleteProvider = (factory) => {
      provider = factory({ getSuggestions: async () => null });
    };
  };
  const a = await component("peer-alpha");
  t.after(() => a.close());
  const b = await component("host", { configure });
  t.after(() => b.close());
  const ask = (text, signal = new AbortController().signal) =>
    provider.getSuggestions([text], 0, text.length, { signal });
  // session_start launches one background scan per component after mkdir/lstat.
  const { until } = await import("./support/sdk.mjs");
  await until(() => scans === 2, "both startup scans");
  const before = scans;
  const first = new AbortController();
  const stale = ask("@p", first.signal);
  first.abort();
  const fresh = await ask("@pe");
  assert.equal(await stale, null);
  assert.ok(fresh.items.some((item) => item.value.startsWith("@peer-alpha [")));
  assert.equal(await ask("@zzz"), null);
  assert.equal(scans - before, 1);
  const spawn = t.mock.method(ChildProcess.prototype, "spawn");
  const gitCalls = () => spawn.mock.calls.filter((c) => c.arguments[0].file === "git").length;
  for (const count of [1, 2]) {
    const listing = await b.tool("list_pi", {});
    assert.ok(listing.details.peers.some((p) => p.instanceId === a.peer.instanceId));
    assert.equal(gitCalls(), count);
    assert.equal(scans - before, 1 + count);
  }
  await delay(2050);
  assert.ok((await ask("@peer")).items.length);
  assert.equal(scans - before, 4);
});
