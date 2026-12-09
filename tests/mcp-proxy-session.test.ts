import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as acpSdk from "@getpaseo/plugin/server/acp";
import { provider } from "../server/provider.ts";
import { approvalCall } from "../scripts/live-mcp-proxy-approval.ts";
import type { createMcpProxy } from "../server/mcp-proxy.ts";
import type { McpProxySettingsStore } from "../server/settings-store.ts";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";

interface Wire {
  method?: string;
  mcpServers?: Array<{ name: string; type?: string; url?: string; headers?: Array<{ name: string; value: string }> }>;
  tools?: string[] | string;
  approval?: unknown;
  restored?: unknown;
  tag?: string;
}
const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });

// Test both host contracts, without inferring support from the event under test.
const hasMcpIdentity = "parseMcpToolName" in acpSdk;
function assertMcpPermission(request: Extract<ProviderEvent, { type: "session.permission" }>["request"], tool: string) {
  assert.equal(request.name, hasMcpIdentity ? `paseo.${tool}` : `mcp_paseo_${tool}`);
  assert.deepEqual((request as { mcp?: unknown }).mcp,
    hasMcpIdentity ? { server: "paseo", tool } : undefined);
}

async function setup(options: { store?: { enabled: boolean; directTools?: string[] }; scenario?: string;
  createMcpProxy?: typeof createMcpProxy; tools?: string[]; hold?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "mcp-proxy-session-"));
  const wireFile = join(dir, "wire.jsonl");
  const seen: Array<{ url: string; authorization?: string; method?: string }> = [];
  /** Every tool call the upstream actually ran. */
  const ran: Array<{ name: string; arguments: unknown }> = [];
  // With `hold`, list requests are answered only once released.
  const hold = { active: options.hold === true, answers: [] as Array<() => void>, dropped: 0 };
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (rpc.method === "tools/call") ran.push({ name: rpc.params.name, arguments: rpc.params.arguments });
      else seen.push({ url: req.url!, authorization: req.headers.authorization, method: rpc.method });
      const answer = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: rpc.method === "tools/call"
          ? { content: [{ type: "text", text: `ran ${rpc.params.name}` }] }
          : { tools: (options.tools ?? ["list_agents", "create_agent", "kill_agent"]).map(tool) } }));
      };
      if (!hold.active || rpc.method === "tools/call") return answer();
      res.once("close", () => { if (!res.writableEnded) hold.dropped++; });
      hold.answers.push(answer);
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const state = options.store && { directTools: ["create_agent"], ...options.store };
  const store: McpProxySettingsStore | undefined = state && {
    get: () => ({ enabled: state.enabled, directTools: state.directTools }),
    ready: async () => ({ enabled: state.enabled, directTools: state.directTools }),
    dispose() {},
  };
  const c = await provider({
    checkVersion: async () => "1.5.20",
    limits: { startup: 3000, cancel: 80 },
    closeTimeoutMs: 150,
    mcpProxyStore: store,
    createMcpProxy: options.createMcpProxy,
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "permission"],
    launch: {
      command: process.execPath,
      args: [fileURLToPath(new URL("./mcp-proxy-fixture.mjs", import.meta.url))],
      env: { PATH: process.env.PATH!, WIRE_FILE: wireFile, SCENARIO: options.scenario ?? "" },
    },
  });
  const rows: ProviderEvent[] = [];
  const listeners = new Set<() => void>();
  c.onEvent((e) => {
    rows.push(e);
    for (const f of [...listeners]) f();
  });
  const wait = (p: (e: ProviderEvent) => boolean, from = 0, ms = 4000) =>
    new Promise<ProviderEvent>((resolve, reject) => {
      const done = () => {
        const e = rows.slice(from).find(p);
        if (!e) return;
        clearTimeout(t);
        listeners.delete(done);
        resolve(e);
      };
      const t = setTimeout(() => {
        listeners.delete(done);
        reject(Error("Missing event: " + JSON.stringify(rows.slice(from).map((e) => e.type))));
      }, ms);
      listeners.add(done);
      done();
    });
  const config = (agent = "agent-1", extra: Partial<ProviderSessionConfig> = {}): ProviderSessionConfig => ({
    cwd: tmpdir(), env: {}, settings: {}, persist: true,
    mcpServers: {
      before: { type: "stdio", command: "node", args: ["server.js"], env: { A: "1" } },
      paseo: { type: "http", url: `${origin}/mcp/agents?callerAgentId=${agent}`,
        headers: { Authorization: `Bearer token-${agent}` } },
      after: { type: "http", url: "http://127.0.0.1:9/elsewhere", headers: { "X-Other": "1" } },
    },
    ...extra,
  });
  return {
    c, rows, wait, config, seen, ran, state, origin, hold,
    /** Answers the held list requests and stops holding. */
    release() {
      hold.active = false;
      for (const answer of hold.answers.splice(0)) answer();
    },
    async until(done: () => boolean | Promise<boolean>, what: string, ms = 4000) {
      for (const end = Date.now() + ms; !(await done());) {
        if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    wire: async (): Promise<Wire[]> => (await readFile(wireFile, "utf8").catch(() => ""))
      .split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    async close() {
      await c.close();
      upstream.closeAllConnections();
      await new Promise((resolve) => upstream.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
const paseo = (wire: Wire) => wire.mcpServers!.find((server) => server.name === "paseo")!;
const prompt = (h: Awaited<ReturnType<typeof setup>>) => h.c.send({ type: "session.prompt", sessionId: "s",
  prompt: { clientMessageId: crypto.randomUUID(), delivery: "auto",
    input: { type: "message", content: [{ type: "text", text: "stop it" }] } } });
const reachable = (url: string) => fetch(url, { method: "POST", body: "{}" }).then(() => true, () => false);
const untouched = (h: Awaited<ReturnType<typeof setup>>, agent = "agent-1") => [
  { name: "before", command: "node", args: ["server.js"], env: [{ name: "A", value: "1" }] },
  { type: "http", name: "paseo", url: `${h.origin}/mcp/agents?callerAgentId=${agent}`,
    headers: [{ name: "Authorization", value: `Bearer token-${agent}` }] },
  { type: "http", name: "after", url: "http://127.0.0.1:9/elsewhere", headers: [{ name: "X-Other", value: "1" }] },
];

for (const store of [undefined, { enabled: false }])
  test(`session/new and session/load are untouched when the proxy is ${store ? "off" : "not configured"}`, { timeout: 15000 }, async () => {
    const h = await setup({ store });
    try {
      await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
      const opened = await h.wait((e) => e.type === "session.opened");
      await h.wait((e) => e.type === "session.ready");
      await h.c.send({ type: "session.close", requestId: "close", sessionId: "s" });
      await h.wait((e) => e.type === "session.closed");
      assert.ok(opened.type === "session.opened");
      await h.c.send({ type: "session.open", sessionId: "r", requestId: "restore", history: "replay",
        config: h.config(), persistence: opened.persistence });
      await h.wait((e) => e.type === "session.ready" && e.sessionId === "r");
      const wire = await h.wire();
      assert.deepEqual(wire.map((entry) => entry.method), ["session/new", "session/load"]);
      for (const entry of wire) {
        assert.equal(JSON.stringify(entry.mcpServers), JSON.stringify(untouched(h)));
        assert.deepEqual(entry.tools, ["list_agents", "create_agent", "kill_agent"]);
      }
      // History made while the proxy was on still shows the real tool.
      assert.ok(h.rows.some((e) => e.type === "timeline.item" && e.sessionId === "r" &&
        e.item.type === "tool_call" && e.item.name === "paseo.kill_agent"));
    } finally { await h.close(); }
  });

test("session/new and session/load both receive a per-session proxy that dies with the session", { timeout: 20000 }, async () => {
  const h = await setup({ store: { enabled: true } });
  try {
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
    const opened = await h.wait((e) => e.type === "session.opened");
    await h.wait((e) => e.type === "session.ready");
    const [created] = await h.wire();
    assert.equal(created.method, "session/new");
    const expected = untouched(h);
    assert.deepEqual(created.mcpServers!.map((server) => server.name), ["before", "paseo", "after"]);
    assert.deepEqual(created.mcpServers![0], expected[0]);
    assert.deepEqual(created.mcpServers![2], expected[2]);
    const first = paseo(created);
    assert.equal(first.type, "http");
    assert.match(first.url!, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(first.headers!.length, 1);
    assert.equal(first.headers![0].name, "Authorization");
    assert.match(first.headers![0].value, /^Bearer [A-Za-z0-9_-]{43}$/);
    assert.ok(!JSON.stringify(first).includes("token-agent-1"));
    assert.ok(!JSON.stringify(first).includes("callerAgentId"));
    assert.deepEqual(created.tools, ["create_agent", "tool_search", "tool_call"]);
    // The proxy's own first read and agy's list: the upstream sees this session's own
    // address and credentials for both.
    const own = { url: "/mcp/agents?callerAgentId=agent-1", authorization: "Bearer token-agent-1", method: "tools/list" };
    assert.deepEqual(h.seen, [own, own]);
    assert.equal(await reachable(first.url!), true);

    await h.c.send({ type: "session.close", requestId: "close", sessionId: "s" });
    await h.wait((e) => e.type === "session.closed");
    assert.equal(await reachable(first.url!), false);

    assert.ok(opened.type === "session.opened");
    await h.c.send({ type: "session.open", sessionId: "r", requestId: "restore", history: "replay",
      config: h.config(), persistence: opened.persistence });
    await h.wait((e) => e.type === "session.ready" && e.sessionId === "r");
    const loaded = (await h.wire())[1];
    assert.equal(loaded.method, "session/load");
    const second = paseo(loaded);
    assert.match(second.url!, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.notEqual(second.headers![0].value, first.headers![0].value);
    assert.deepEqual(loaded.tools, ["create_agent", "tool_search", "tool_call"]);
    assert.ok(h.rows.some((e) => e.type === "timeline.item" && e.sessionId === "r" &&
      e.item.type === "tool_call" && e.item.name === "paseo.kill_agent"));
    // Turning the setting off does not change the session that is already open.
    h.state!.enabled = false;
    assert.equal(await reachable(second.url!), true);
    await h.c.close();
    assert.equal(await reachable(second.url!), false);
  } finally { await h.close(); }
});

for (const behavior of ["allow", "deny"] as const)
  test(`the approval shows the real Paseo tool, and a ${behavior} runs ${behavior === "allow" ? "exactly that" : "nothing"}`, { timeout: 15000 }, async () => {
    const h = await setup({ store: { enabled: true } });
    try {
      await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
      await h.wait((e) => e.type === "session.ready");
      const from = h.rows.length;
      await prompt(h);
      const permission = await h.wait((e) => e.type === "session.permission", from);
      assert.ok(permission.type === "session.permission");
      assertMcpPermission(permission.request, "kill_agent");
      assert.equal(permission.request.title, "Run mcp_paseo_kill_agent");
      assert.deepEqual(permission.request.input, { agentId: "a" });
      // A lasting grant on the meta-tool would cover every tool behind it.
      assert.deepEqual(permission.request.actions, [
        { id: "allow", label: "Allow", behavior: "allow" },
        { id: "deny", label: "Deny", behavior: "deny" },
      ]);
      await h.c.send({ type: "session.permission", sessionId: "s", permissionId: permission.request.id,
        response: { behavior, selectedActionId: behavior } });
      await h.wait((e) => e.type === "session.turn" && e.state === "completed", from);
      assert.deepEqual((await h.wire()).at(-1), { approval: { outcome: { outcome: "selected", optionId: behavior } } });
      // What ran upstream is the tool and arguments the card showed, or nothing at all.
      assert.deepEqual(h.ran, behavior === "allow"
        ? [{ name: "kill_agent", arguments: permission.request.input }] : []);
      // Newer hosts render the card from `detail`; it must show the same arguments.
      const detail = (permission.request as { detail?: { type: string; input?: unknown } }).detail;
      if (hasMcpIdentity || detail) assert.deepEqual(detail, { type: "unknown", input: { agentId: "a" }, output: null });
      const calls = h.rows.slice(from).flatMap((e) => e.type === "timeline.item" && e.item.type === "tool_call" ? [e.item] : []);
      assert.ok(calls.length > 0);
      for (const item of calls) {
        assert.equal(item.name, "paseo.kill_agent");
        assert.deepEqual((item as { mcp?: unknown }).mcp,
          hasMcpIdentity ? { server: "paseo", tool: "kill_agent" } : undefined);
        assert.ok(!JSON.stringify(item).includes("mcp_paseo_tool_call"), JSON.stringify(item));
      }
      const done = calls.at(-1)!;
      assert.equal(done.status, behavior === "allow" ? "completed" : "failed");
      assert.deepEqual(done.detail, { type: "unknown", input: { agentId: "a" },
        output: behavior === "allow" ? "ran kill_agent" : "denied" });
    } finally { await h.close(); }
  });

// Exercise the wrapped proxy form through the real SDK, including the live check's reader.
for (const proxy of [false, true])
for (const behavior of ["allow", "deny"] as const)
  test(`a wrapped native MCP ${behavior} preserves the actual arguments through completion and replay (proxy ${proxy})`, { timeout: 15000 }, async () => {
    const h = await setup({ store: { enabled: proxy }, scenario: proxy ? "wrapped-proxy" : "wrapped-mcp" });
    try {
      await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
      const opened = await h.wait((e) => e.type === "session.opened");
      await h.wait((e) => e.type === "session.ready");
      const from = h.rows.length;
      await prompt(h);
      const permission = await h.wait((e) => e.type === "session.permission", from);
      assert.ok(permission.type === "session.permission");
      assert.equal(permission.request.name, hasMcpIdentity ? "paseo.kill_agent" : "call_mcp_tool");
      assert.deepEqual((permission.request as { mcp?: unknown }).mcp,
        hasMcpIdentity ? { server: "paseo", tool: "kill_agent" } : undefined);
      // The ACP wire input stays native; modern approval cards use the presented detail.
      assert.deepEqual(permission.request.input,
        { ServerName: "paseo", ToolName: "kill_agent", Arguments: { agentId: "a" } });
      assert.deepEqual(approvalCall(permission.request),
        { name: "mcp_paseo_kill_agent", input: { agentId: "a" } });
      assert.deepEqual(permission.request.actions?.map(action => action.id),
        proxy ? ["allow", "deny"] : ["always", "allow", "deny"]);
      const detail = (permission.request as { detail?: unknown }).detail;
      if (hasMcpIdentity || detail) assert.deepEqual(detail, { type: "unknown", input: { agentId: "a" }, output: null });
      await h.c.send({ type: "session.permission", sessionId: "s", permissionId: permission.request.id,
        response: { behavior, selectedActionId: behavior } });
      await h.wait((e) => e.type === "session.turn" && e.state === "completed", from);
      assert.deepEqual(h.ran, behavior === "allow" ? [{ name: "kill_agent", arguments: { agentId: "a" } }] : []);
      const calls = h.rows.slice(from).flatMap((e) => e.type === "timeline.item" && e.item.type === "tool_call" ? [e.item] : []);
      assert.ok(calls.length > 0);
      for (const item of calls) {
        assert.equal(item.name, "paseo.kill_agent");
        assert.deepEqual((item as { mcp?: unknown }).mcp,
          hasMcpIdentity ? { server: "paseo", tool: "kill_agent" } : undefined);
      }
      assert.deepEqual(calls.at(-1)!.detail, { type: "unknown", input: { agentId: "a" },
        output: behavior === "allow" ? "ran kill_agent" : "denied" });
      assert.equal(calls.at(-1)!.status, behavior === "allow" ? "completed" : "failed");
      await h.c.send({ type: "session.close", requestId: "close", sessionId: "s" });
      await h.wait((e) => e.type === "session.closed");
      assert.ok(opened.type === "session.opened");
      const replayFrom = h.rows.length;
      await h.c.send({ type: "session.open", sessionId: "r", requestId: "restore", history: "replay",
        config: h.config(), persistence: opened.persistence });
      await h.wait((e) => e.type === "session.ready" && e.sessionId === "r", replayFrom);
      const replay = h.rows.slice(replayFrom).find((e) => e.type === "timeline.item" && e.item.type === "tool_call");
      assert.ok(replay?.type === "timeline.item" && replay.item.type === "tool_call");
      assert.equal(replay.item.name, "paseo.kill_agent");
      assert.equal(replay.item.status, behavior === "allow" ? "completed" : "failed");
      assert.deepEqual(replay.item.detail, { type: "unknown", input: { agentId: "a" },
        output: behavior === "allow" ? "ran kill_agent" : "denied" });
    } finally { await h.close(); }
  });

test("a live call in a session without the proxy is shown and approved as it is", { timeout: 15000 }, async () => {
  const h = await setup({ store: { enabled: false } });
  try {
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
    await h.wait((e) => e.type === "session.ready");
    const from = h.rows.length;
    await prompt(h);
    const permission = await h.wait((e) => e.type === "session.permission", from);
    assert.ok(permission.type === "session.permission");
    // Without the proxy this name is the upstream's own tool: nothing is renamed or removed.
    assertMcpPermission(permission.request, "tool_call");
    assert.deepEqual(permission.request.input, { name: "kill_agent", arguments: { agentId: "a", toolSummary: "inner" }, toolSummary: "Stop agent" });
    assert.deepEqual(permission.request.actions?.map((action) => action.id), ["always", "allow", "deny"]);
    await h.c.send({ type: "session.permission", sessionId: "s", permissionId: permission.request.id,
      response: { behavior: "allow", selectedActionId: "allow" } });
    await h.wait((e) => e.type === "session.turn" && e.state === "completed", from);
    assert.deepEqual(h.ran, [{ name: "tool_call", arguments: { name: "kill_agent", arguments: { agentId: "a", toolSummary: "inner" } } }]);
    assert.ok(h.rows.slice(from).some((e) => e.type === "timeline.item" && e.item.type === "tool_call" &&
      e.item.name === "paseo.tool_call"));
  } finally { await h.close(); }
});

test("an MCP server that shares the meta-tools' wire names keeps the session unproxied", { timeout: 15000 }, async () => {
  const h = await setup({ store: { enabled: true } });
  try {
    const base = h.config();
    const mcpServers = { ...base.mcpServers, paseo_tool: { type: "stdio" as const, command: "node" } };
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: { ...base, mcpServers } });
    await h.wait((e) => e.type === "session.ready");
    const [created] = await h.wire();
    assert.deepEqual(created.mcpServers!.slice(0, 3), untouched(h));
    assert.deepEqual(created.tools, ["list_agents", "create_agent", "kill_agent"]);
    const notice = h.rows.find((e) => e.type === "session.notice" && e.notice.id === "antigravity-mcp-proxy");
    assert.ok(notice?.type === "session.notice");
    assert.match(notice.notice.title, /"paseo_tool" makes its tool names ambiguous/);
    // mcp_paseo_tool_call could be paseo_tool's `call`: it is not presented as a Paseo tool.
    const from = h.rows.length;
    await prompt(h);
    const permission = await h.wait((e) => e.type === "session.permission", from);
    assert.ok(permission.type === "session.permission");
    assert.equal(permission.request.name, "mcp_paseo_tool_call");
    assert.equal((permission.request as { mcp?: unknown }).mcp, undefined);
    assert.equal(permission.request.actions?.length, 3);
  } finally { await h.close(); }
});

test("a Paseo tool already named like a meta-tool keeps the session unproxied", { timeout: 15000 }, async () => {
  const tools = ["list_agents", "create_agent", "kill_agent", "tool_call"];
  const h = await setup({ store: { enabled: true }, tools });
  try {
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
    await h.wait((e) => e.type === "session.ready");
    const [created] = await h.wire();
    // Decided before agy is given any address: it gets the session's own server and list.
    assert.equal(JSON.stringify(created.mcpServers), JSON.stringify(untouched(h)));
    assert.deepEqual(created.tools, tools);
    const notice = h.rows.find((e) => e.type === "session.notice" && e.notice.id === "antigravity-mcp-proxy");
    assert.ok(notice?.type === "session.notice");
    assert.equal(notice.sessionId, "s");
    assert.match(notice.notice.title, /inactive for this session: a Paseo tool is already named tool_call/);
    // The name is the upstream's tool here, so its approval and its call are left as they are.
    const from = h.rows.length;
    await prompt(h);
    const permission = await h.wait((e) => e.type === "session.permission", from);
    assert.ok(permission.type === "session.permission");
    assertMcpPermission(permission.request, "tool_call");
    assert.deepEqual(permission.request.actions?.map((action) => action.id), ["always", "allow", "deny"]);
    await h.c.send({ type: "session.permission", sessionId: "s", permissionId: permission.request.id,
      response: { behavior: "allow", selectedActionId: "allow" } });
    await h.wait((e) => e.type === "session.turn" && e.state === "completed", from);
    assert.deepEqual(h.ran, [{ name: "tool_call", arguments: { name: "kill_agent", arguments: { agentId: "a", toolSummary: "inner" } } }]);
    // An open the SDK refuses, here because the session exists, says nothing to that session.
    await assert.rejects(h.c.send({ type: "session.open", sessionId: "s", requestId: "again", history: "skip", config: h.config() }),
      /already exists/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(h.rows.filter((e) => e.type === "session.notice" && e.notice.id === "antigravity-mcp-proxy").length, 1);
  } finally { await h.close(); }
});

test("history of a session whose Paseo has its own tool_call is replayed as recorded", { timeout: 15000 }, async () => {
  const h = await setup({ store: { enabled: true }, tools: ["list_agents", "kill_agent", "tool_call"] });
  try {
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
    const opened = await h.wait((e) => e.type === "session.opened");
    await h.wait((e) => e.type === "session.ready");
    await h.c.send({ type: "session.close", requestId: "close", sessionId: "s" });
    await h.wait((e) => e.type === "session.closed");
    assert.ok(opened.type === "session.opened");
    const from = h.rows.length;
    await h.c.send({ type: "session.open", sessionId: "r", requestId: "restore", history: "replay",
      config: h.config(), persistence: opened.persistence });
    await h.wait((e) => e.type === "session.ready" && e.sessionId === "r", from);
    // The recorded call may be Paseo's own tool_call: it is not shown as the tool its input names.
    const replayed = h.rows.slice(from).flatMap((e) => e.type === "timeline.item" && e.sessionId === "r" &&
      e.item.type === "tool_call" ? [e.item.name] : []);
    assert.ok(replayed.length > 0);
    assert.deepEqual([...new Set(replayed)], ["paseo.tool_call"]);
  } finally { await h.close(); }
});

test("Full access approves a proxied call once without asking", { timeout: 15000 }, async () => {
  const h = await setup({ store: { enabled: true } });
  try {
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip",
      config: h.config("agent-1", { mode: "full-access" }) });
    await h.wait((e) => e.type === "session.ready");
    const from = h.rows.length;
    await h.c.send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: crypto.randomUUID(),
      delivery: "auto", input: { type: "message", content: [{ type: "text", text: "stop it" }] } } });
    await h.wait((e) => e.type === "session.turn" && e.state === "completed", from);
    assert.ok(!h.rows.some((e) => e.type === "session.permission"));
    assert.deepEqual((await h.wire()).at(-1), { approval: { outcome: { outcome: "selected", optionId: "allow" } } });
  } finally { await h.close(); }
});

test("a same-named server that is not Paseo's own is passed through", { timeout: 15000 }, async () => {
  const h = await setup({ store: { enabled: true } });
  try {
    const mcpServers: ProviderSessionConfig["mcpServers"] = {
      paseo: { type: "http", url: `${h.origin}/mcp/custom`, headers: { Authorization: "Bearer mine" } },
    };
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip",
      config: h.config("agent-1", { mcpServers }) });
    await h.wait((e) => e.type === "session.ready");
    assert.deepEqual((await h.wire())[0].mcpServers, [{ type: "http", name: "paseo", url: `${h.origin}/mcp/custom`,
      headers: [{ name: "Authorization", value: "Bearer mine" }] }]);
    assert.deepEqual(h.seen.map((entry) => entry.url), ["/mcp/custom"]);
  } finally { await h.close(); }
});

test("a session that fails to open releases its proxy", { timeout: 15000 }, async () => {
  const h = await setup({ store: { enabled: true }, scenario: "open-error" });
  try {
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() })
      .catch(() => {});
    await h.wait((e) => e.type === "request.failed" || e.type === "session.runtime_failed" || e.type === "session.closed");
    const { url } = paseo((await h.wire())[0]);
    assert.match(url!, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    for (let i = 0; i < 40 && await reachable(url!); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await reachable(url!), false);
  } finally { await h.close(); }
});

test("concurrent sessions get separate proxies bound to their own upstream identity", { timeout: 20000 }, async () => {
  const h = await setup({ store: { enabled: true } });
  try {
    await Promise.all(["a", "b"].map((id) => h.c.send({ type: "session.open", sessionId: id, requestId: `open-${id}`,
      history: "skip", config: h.config(`agent-${id}`, { env: { SESSION_TAG: id } }) })));
    await h.wait((e) => e.type === "session.ready" && e.sessionId === "a");
    await h.wait((e) => e.type === "session.ready" && e.sessionId === "b");
    const wire = await h.wire();
    const [one, two] = ["a", "b"].map((tag) => paseo(wire.find((entry) => entry.tag === tag)!));
    assert.notEqual(one.url, two.url);
    assert.notEqual(one.headers![0].value, two.headers![0].value);
    assert.deepEqual(new Set(h.seen.map((entry) => `${entry.url} ${entry.authorization}`)), new Set([
      "/mcp/agents?callerAgentId=agent-a Bearer token-agent-a",
      "/mcp/agents?callerAgentId=agent-b Bearer token-agent-b",
    ]));
    // One session's secret is not accepted by the other session's proxy.
    const crossed = await fetch(one.url!, { method: "POST", headers: { Authorization: two.headers![0].value }, body: "{}" });
    assert.equal(crossed.status, 401);
    await h.c.send({ type: "session.close", requestId: "close-a", sessionId: "a" });
    await h.wait((e) => e.type === "session.closed" && e.sessionId === "a");
    assert.equal(await reachable(one.url!), false);
    assert.equal(await reachable(two.url!), true);
  } finally { await h.close(); }
});

test("an agy process that exits unexpectedly takes its proxy with it", { timeout: 15000 }, async () => {
  const h = await setup({ store: { enabled: true }, scenario: "crash" });
  try {
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
    await h.wait((e) => e.type === "session.ready");
    const { url } = paseo((await h.wire())[0]);
    assert.equal(await reachable(url!), true);
    const from = h.rows.length;
    await prompt(h);
    await h.wait((e) => e.type === "session.runtime_failed" || e.type === "session.closed" ||
      (e.type === "session.turn" && e.state === "failed"), from);
    for (let i = 0; i < 40 && await reachable(url!); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await reachable(url!), false);
  } finally { await h.close(); }
});

test("stopping a turn keeps the session and its proxy", { timeout: 15000 }, async () => {
  const h = await setup({ store: { enabled: true }, scenario: "hang" });
  try {
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
    await h.wait((e) => e.type === "session.ready");
    const { url } = paseo((await h.wire())[0]);
    const from = h.rows.length;
    await prompt(h);
    await h.wait((e) => e.type === "session.turn" && e.state === "started", from);
    await h.c.send({ type: "session.interrupt", sessionId: "s", requestId: "stop" });
    await h.wait((e) => e.type === "session.turn" && e.state === "canceled", from);
    assert.ok(!h.rows.some((e) => e.type === "session.closed" || e.type === "session.runtime_failed"));
    assert.equal(await reachable(url!), true);
  } finally { await h.close(); }
});

test("a proxy that cannot start falls back to the unproxied session with a notice", { timeout: 15000 }, async () => {
  const h = await setup({ store: { enabled: true }, createMcpProxy: async () => { throw new Error("listen EADDRNOTAVAIL"); } });
  try {
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
    await h.wait((e) => e.type === "session.ready");
    const [created] = await h.wire();
    assert.equal(JSON.stringify(created.mcpServers), JSON.stringify(untouched(h)));
    assert.deepEqual(created.tools, ["list_agents", "create_agent", "kill_agent"]);
    const notice = h.rows.find((e) => e.type === "session.notice" && e.notice.id === "antigravity-mcp-proxy");
    assert.ok(notice?.type === "session.notice");
    assert.equal(notice.sessionId, "s");
    assert.equal(notice.notice.severity, "warning");
    assert.match(notice.notice.title, /could not start/);
    assert.ok(!JSON.stringify(notice).includes("EADDRNOTAVAIL"));
  } finally { await h.close(); }
});

for (const enabled of [false, true])
  test(`a duplicate open and the close sent after it reach the SDK in order (proxy ${enabled ? "on" : "off"})`, { timeout: 15000 }, async () => {
    const h = await setup({ store: { enabled } });
    try {
      await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
      await h.wait((e) => e.type === "session.ready");
      const from = h.rows.length;
      // The open must be refused because the session exists. If the close overtook it, the
      // open would instead succeed and bring back the session the user just closed.
      const duplicate = h.c.send({ type: "session.open", sessionId: "s", requestId: "duplicate", history: "skip", config: h.config() })
        .then(() => "accepted", (error: Error) => error.message);
      const closing = h.c.send({ type: "session.close", requestId: "close", sessionId: "s" });
      await h.wait((e) => e.type === "session.closed", from);
      await closing;
      const failed = h.rows.slice(from).find((e) => e.type === "request.failed" && e.requestId === "duplicate");
      const outcome = failed?.type === "request.failed" ? failed.error.message : await duplicate;
      assert.match(outcome, /already exists/i);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.ok(!h.rows.slice(from).some((e) => e.type === "session.opened"));
      // Only the first open ever reached agy.
      assert.equal((await h.wire()).filter((entry) => entry.method).length, 1);
    } finally { await h.close(); }
  });

for (const enabled of [false, true])
  test(`an approval restored while a session loads is presented as the real tool only with the proxy (proxy ${enabled ? "on" : "off"})`, { timeout: 20000 }, async () => {
    const h = await setup({ store: { enabled: true }, scenario: "load-permission" });
    try {
      await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
      const opened = await h.wait((e) => e.type === "session.opened");
      await h.wait((e) => e.type === "session.ready");
      await h.c.send({ type: "session.close", requestId: "close", sessionId: "s" });
      await h.wait((e) => e.type === "session.closed");
      assert.ok(opened.type === "session.opened");
      h.state!.enabled = enabled;
      const from = h.rows.length;
      await h.c.send({ type: "session.open", sessionId: "r", requestId: "restore", history: "replay",
        config: h.config(), persistence: opened.persistence });
      const permission = await h.wait((e) => e.type === "session.permission" && e.sessionId === "r", from);
      assert.ok(permission.type === "session.permission");
      if (enabled) {
        // This session has the proxy, so the name is its meta-tool: the real tool, once.
        assertMcpPermission(permission.request, "kill_agent");
        assert.deepEqual(permission.request.input, { agentId: "a" });
        assert.deepEqual(permission.request.actions?.map((action) => action.id), ["allow", "deny"]);
      } else {
        // No proxy now, so the name can only be an upstream tool. An approval the user can
        // still answer is not rewritten from a guess about history.
        assertMcpPermission(permission.request, "tool_call");
        assert.deepEqual(permission.request.input, { name: "kill_agent", arguments: { agentId: "a", toolSummary: "inner" }, toolSummary: "Stop agent" });
        assert.deepEqual(permission.request.actions?.map((action) => action.id), ["always", "allow", "deny"]);
      }
      // The replayed history row is shown as the real tool either way.
      assert.ok(h.rows.slice(from).some((e) => e.type === "timeline.item" && e.sessionId === "r" &&
        e.item.type === "tool_call" && e.item.callId === "call-1" && e.item.name === "paseo.kill_agent"));
    } finally { await h.close(); }
  });

test("a request waiting behind its session's open still takes its request ID at once", { timeout: 15000 }, async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { createMcpProxy: create } = await import("../server/mcp-proxy.ts");
  const h = await setup({ store: { enabled: true }, createMcpProxy: async (options) => {
    await held;
    return create(options);
  } });
  try {
    const opening = h.c.send({ type: "session.open", sessionId: "a", requestId: "open-a", history: "skip", config: h.config() });
    // Sent while session a is still waiting for its proxy: queued, but the ID is taken.
    const closing = h.c.send({ type: "session.close", requestId: "shared", sessionId: "a" });
    await assert.rejects(h.c.send({ type: "catalog", requestId: "shared", cwd: "/tmp" }), /Request ID is already in use/);
    await assert.rejects(h.c.send({ type: "session.close", requestId: "shared", sessionId: "a" }), /Request ID is already in use/);
    release();
    await opening;
    // It reaches the SDK right behind the open, where a session that is still opening is
    // not closable yet, exactly as when both are sent without the proxy.
    await assert.rejects(closing, /Unknown session/);
    await h.wait((e) => e.type === "session.ready" && e.sessionId === "a");
    // Once the request settled, the ID is free again.
    await h.c.send({ type: "session.close", requestId: "shared", sessionId: "a" });
    await h.wait((e) => e.type === "session.closed" && e.sessionId === "a");
  } finally { release(); await h.close(); }
});

test("an approval that arrives before agy has listed any tool still runs exactly what it showed", { timeout: 20000 }, async () => {
  const h = await setup({ store: { enabled: true }, scenario: "load-permission-unlisted" });
  try {
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
    const opened = await h.wait((e) => e.type === "session.opened");
    await h.wait((e) => e.type === "session.ready");
    await h.c.send({ type: "session.close", requestId: "close", sessionId: "s" });
    await h.wait((e) => e.type === "session.closed");
    assert.ok(opened.type === "session.opened");
    const from = h.rows.length;
    const listed = h.seen.length;
    await h.c.send({ type: "session.open", sessionId: "r", requestId: "restore", history: "replay",
      config: h.config(), persistence: opened.persistence });
    const permission = await h.wait((e) => e.type === "session.permission" && e.sessionId === "r", from);
    await h.wait((e) => e.type === "session.ready" && e.sessionId === "r", from);
    // The loaded session's agy never asked for the tool list; only the proxy read it, before
    // agy was told its address. The names were the proxy's from then on.
    const loaded = (await h.wire()).find((entry) => entry.method === "session/load")!;
    assert.match(paseo(loaded).url!, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(loaded.tools, undefined);
    assert.equal(h.seen.length, listed + 1);
    assert.ok(permission.type === "session.permission");
    assertMcpPermission(permission.request, "kill_agent");
    assert.deepEqual(permission.request.input, { agentId: "a" });
    assert.deepEqual(permission.request.actions?.map((action) => action.id), ["allow", "deny"]);
    await h.c.send({ type: "session.permission", sessionId: "r", permissionId: permission.request.id,
      response: { behavior: "allow", selectedActionId: "allow" } });
    for (let i = 0; i < 80 && !(await h.wire()).some((entry) => entry.restored); i++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual((await h.wire()).at(-1), { restored: { outcome: { outcome: "selected", optionId: "allow" } }, ran: "ran kill_agent" });
    assert.deepEqual(h.ran, [{ name: "kill_agent", arguments: { agentId: "a" } }]);
  } finally { await h.close(); }
});

test("a session ID is taken from the moment its proxied open is received", { timeout: 20000 }, async () => {
  // While the proxy is still reading the upstream list.
  const early = await setup({ store: { enabled: true }, hold: true });
  try {
    const first = early.c.send({ type: "session.open", sessionId: "s", requestId: "one", history: "skip", config: early.config() });
    await early.until(() => early.hold.answers.length === 1, "the proxy's first read");
    await assert.rejects(early.c.send({ type: "session.open", sessionId: "s", requestId: "two", history: "skip", config: early.config() }),
      /Session already exists: s/);
    // Another session is not affected.
    const other = early.c.send({ type: "session.open", sessionId: "t", requestId: "three", history: "skip",
      config: early.config("agent-2", { env: { SESSION_TAG: "t" } }) });
    await early.until(() => early.hold.answers.length === 2, "the other session's first read");
    early.release();
    await Promise.all([first, other]);
    await early.wait((e) => e.type === "session.ready" && e.sessionId === "s");
    await early.wait((e) => e.type === "session.ready" && e.sessionId === "t");
    assert.equal((await early.wire()).filter((entry) => entry.method && !entry.tag).length, 1);
  } finally { early.release(); await early.close(); }

  // After the proxy started, while agy is still opening the session: the SDK has not
  // registered the session yet and would admit a second open.
  for (const firstProxied of [true, false]) {
    const h = await setup({ store: { enabled: firstProxied }, scenario: "slow-open" });
    try {
      const first = h.c.send({ type: "session.open", sessionId: "s", requestId: "one", history: "skip", config: h.config() });
      await h.until(async () => (await h.wire()).length === 1, "agy to receive session/new");
      assert.ok(!h.rows.some((e) => e.type === "session.ready"));
      // The second one would be proxied either way.
      h.state!.enabled = true;
      await assert.rejects(h.c.send({ type: "session.open", sessionId: "s", requestId: "two", history: "skip", config: h.config() }),
        /Session already exists: s/);
      await first;
      await h.wait((e) => e.type === "session.ready" && e.sessionId === "s");
      // One agy session, and one proxy at most: nothing was started for the refused open.
      assert.equal((await h.wire()).filter((entry) => entry.method).length, 1);
      assert.equal(h.seen.length, firstProxied ? 2 : 1);
      // Once the open has settled the ID is the SDK's to refuse, as before.
      await assert.rejects(h.c.send({ type: "session.open", sessionId: "s", requestId: "three", history: "skip", config: h.config() }),
        /already exists/);
    } finally { await h.close(); }
  }
});

test("closing the provider stops a proxy that is still starting before close returns", { timeout: 15000 }, async () => {
  const h = await setup({ store: { enabled: true }, hold: true });
  try {
    let outcome: string | undefined;
    void h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() })
      .then(() => { outcome = "accepted"; }, (error: Error) => { outcome = error.message; });
    await h.until(() => h.hold.answers.length === 1, "the proxy's first read");
    const started = Date.now();
    await h.c.close();
    // Not after the read's own five-second deadline, and with the open already refused.
    assert.ok(Date.now() - started < 2000);
    assert.equal(outcome, "Provider is closed.");
    await h.until(() => h.hold.dropped === 1, "the first read to be cut off");
    // Answering now reaches nobody: no listener appears and agy is never given a session.
    h.release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(h.seen.length, 1);
    assert.deepEqual(await h.wire(), []);
  } finally { h.release(); await h.close(); }
});

for (const store of [undefined, { enabled: false }, { enabled: true }])
  test(`closing the provider right behind an approval reply closes the SDK in the same step (proxy ${store ? (store.enabled ? "on" : "off") : "not configured"})`, { timeout: 15000 }, async () => {
    const h = await setup({ store });
    try {
      await h.c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip", config: h.config() });
      await h.wait((e) => e.type === "session.ready");
      const from = h.rows.length;
      await prompt(h);
      const permission = await h.wait((e) => e.type === "session.permission", from);
      assert.ok(permission.type === "session.permission");
      // The reply is queued and the provider is closed in the same call stack, as a host
      // shutting down does. The SDK must be closed before that reply can be dispatched.
      void h.c.send({ type: "session.permission", sessionId: "s", permissionId: permission.request.id,
        response: { behavior: "allow", selectedActionId: "allow" } }).catch(() => {});
      await h.c.close();
      await new Promise((resolve) => setTimeout(resolve, 200));
      // Closing a session may tell agy the request was cancelled (SDK 0.18.2 does); what must
      // not arrive is the user's choice, and nothing may run.
      assert.deepEqual((await h.wire()).flatMap((entry) => entry.approval ? [entry.approval] : [])
        .filter((approval) => JSON.stringify(approval).includes("selected")), []);
      assert.deepEqual(h.ran, []);
    } finally { await h.close(); }
  });
