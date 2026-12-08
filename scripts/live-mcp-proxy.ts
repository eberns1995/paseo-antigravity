// Explicit opt-in: compares a real agy session with the Paseo MCP lazy proxy off and on.
// It spends one small prompt per run on the existing official CLI subscription.
//
//   node --import tsx scripts/live-mcp-proxy.ts --confirm-live [--mode <id>] [--only off|on]
//     [--resume] [--upstream <url> --direct-tool <name> --deferred-tool <name>]
//
// --resume also closes the session after its prompt and loads it twice, with the proxy on
// and then off, to check session/load injection and history replay. Loading costs no prompt.
//
// By default the `paseo` server is a local stand-in with 54 harmless echo tools sized like a
// real Paseo catalog, so nothing in Paseo is touched. With --upstream the session's own
// Paseo endpoint is used instead; name two read-only tools that accept empty arguments, and
// pass its bearer header, if it needs one, in PASEO_MCP_AUTHORIZATION (never printed).
//
// --upstream must be Paseo's own endpoint as the plugin recognizes it (plain HTTP on a
// loopback address, path /mcp/agents). Anything else is refused before agy is started or the
// credential is used.
//
// Each named tool is approved once, with the expected arguments only; tool_search is
// approved; anything else is denied. The run exits non-zero if a tool was not called exactly
// once with those arguments (checked upstream for the stand-in, and in the timeline and the
// replays always), if any other tool call or approval appeared, if the approvals do not
// match the mode (one per named tool in the default mode, none in Full access), or if the
// proxy did not take effect. With --upstream the calls cannot be observed upstream, only in
// the timeline.
//
// agy caches tool schemas by server name under ~/.gemini/antigravity-cli/mcp/paseo/. The
// stand-in tools are all named live_*; the files this run adds there are removed afterwards.
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { provider } from "../server/provider";
import { createMcpProxy, paseoUpstream } from "../server/mcp-proxy";
import { expose, TOOL_CALL, TOOL_SEARCH, type Exposure, type McpTool } from "../server/mcp-tools";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";

const flag = (name: string) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
};
if (!process.argv.includes("--confirm-live"))
  throw new Error("Pass --confirm-live to use the existing CLI subscription.");
const mode = flag("--mode");
const only = flag("--only");
const resume = process.argv.includes("--resume");
const upstreamFlag = flag("--upstream");
if (upstreamFlag !== undefined && !paseoUpstream("paseo", { type: "http", url: upstreamFlag }))
  throw new Error("--upstream must be Paseo's own endpoint: http://127.0.0.1:<port>/mcp/agents?...");
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

// Schema sizes measured from a real 54-tool Paseo catalog (34.9 KB in agy's own format).
const SIZES = [2528, 2461, 2401, 1994, 1666, 1568, 1183, 1135, 1042, 1010, 1001, 976, 926, 698,
  607, 586, 576, 553, 535, 490, 487, 485, 482, 481, 467, 462, 445, 439, 422, 418, 397, 379, 373,
  342, 338, 313, 296, 288, 266, 264, 264, 242, 235, 232, 231, 229, 227, 227, 217, 212, 211, 210,
  209, 187];
const standIn: McpTool[] = SIZES.map((size, index) => {
  const name = index === 0 ? "live_direct_large" : index === 20 ? "live_direct_small"
    : `live_tool_${String(index).padStart(2, "0")}`;
  const tool = {
    name,
    description: `Harmless test tool ${name}. Echoes its text argument back.`,
    inputSchema: { type: "object", properties: { text: { type: "string", description: "" } }, required: ["text"] },
  };
  tool.inputSchema.properties.text.description = "Text to echo. ".padEnd(Math.max(14, size - bytes(tool)), "x");
  return tool;
});
const directTool = flag("--direct-tool") ?? "live_direct_large";
const deferredTool = flag("--deferred-tool") ?? "live_tool_07";
if (upstreamFlag && (!flag("--direct-tool") || !flag("--deferred-tool")))
  throw new Error("--upstream needs --direct-tool and --deferred-tool: two read-only tools that accept empty arguments.");
const directTools = upstreamFlag ? [directTool] : ["live_direct_large", "live_direct_small"];

const upstreamSeen: Array<{ method?: string; tool?: string; args?: unknown; authorized: boolean }> = [];
// What each of the two calls must carry, and nothing else.
const expectedArgs = JSON.stringify(upstreamFlag ? {} : { text: "ok" });
const upstreamAuthorization = process.env.PASEO_MCP_AUTHORIZATION;
const TOKEN = "Bearer live-session-token";
const fake = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
    let rpc: Record<string, any> = {};
    try { rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* not JSON */ }
    const authorized = req.headers.authorization === TOKEN;
    if (req.method === "POST")
      upstreamSeen.push({ method: rpc.method, tool: rpc.params?.name, args: rpc.params?.arguments, authorized });
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST" || req.url !== "/mcp/agents?callerAgentId=live") return json(405, {});
    if (!authorized) return json(401, { error: "Unauthorized" });
    if (rpc.id === undefined) { res.writeHead(202).end(); return; }
    const result = rpc.method === "initialize"
      ? { protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "paseo-stand-in", version: "0" } }
      : rpc.method === "tools/list" ? { tools: standIn }
        : rpc.method === "tools/call" ? { content: [{ type: "text", text: `${rpc.params.name} ok: ${JSON.stringify(rpc.params.arguments ?? {})}` }] }
          : rpc.method === "ping" ? {} : undefined;
    json(200, result ? { jsonrpc: "2.0", id: rpc.id, result }
      // No server/discover: agy falls back to the handshake protocol.
      : { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } });
  });
});
await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
const upstream = upstreamFlag ?? `http://127.0.0.1:${(fake.address() as AddressInfo).port}/mcp/agents?callerAgentId=live`;

/**
 * The catalog as agy's MCP client is served it; unknown if the upstream refuses both shapes.
 * The address was checked above to be plain HTTP on loopback, which is what this sends to.
 */
async function catalog(): Promise<McpTool[] | undefined> {
  if (!upstreamFlag) return standIn;
  const url = new URL(upstream);
  const list = (modern: boolean) => new Promise<McpTool[] | undefined>((resolve) => {
    const req = request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
        ...(upstreamAuthorization ? { authorization: upstreamAuthorization } : {}),
        ...(modern ? { "mcp-method": "tools/list", "mcp-protocol-version": "2026-07-28" } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
        try {
          const { tools } = JSON.parse(Buffer.concat(chunks).toString("utf8")).result;
          resolve(Array.isArray(tools) ? tools : undefined);
        } catch { resolve(undefined); }
      });
    });
    req.once("error", () => resolve(undefined));
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: modern ? { _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "live-mcp-proxy", version: "0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    } } : {} }));
  });
  return (await list(true)) ?? (await list(false));
}

const cacheDir = join(homedir(), ".gemini/antigravity-cli/mcp/paseo");
const cached = async () => new Set(await readdir(cacheDir).catch(() => [] as string[]));
const cachedBefore = await cached();
const cwd = await mkdtemp(join(tmpdir(), "agy-live-mcp-proxy-"));
// agy must only ever see the proxy's own secret, so the upstream credential stays out of
// its environment.
const env = Object.fromEntries(Object.entries(process.env).filter((v): v is [string, string] =>
  v[1] !== undefined && v[0] !== "PASEO_MCP_AUTHORIZATION"));

/**
 * agy 1.5.26 and later name every MCP call `call_mcp_tool` with `{ ServerName, ToolName,
 * Arguments }`; older CLIs name it `mcp_<server>_<tool>`. Both are read as the older name.
 */
function wireCall(name: string, input: Record<string, unknown> | undefined) {
  if (name !== "call_mcp_tool" || typeof input?.ServerName !== "string" || typeof input.ToolName !== "string")
    return { name, input };
  const args = input.Arguments;
  return { name: `mcp_${input.ServerName}_${input.ToolName}`,
    input: args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {} };
}
/** A timeline row as `server.tool:status:input`, whichever form agy used. */
function timelineRow(item: { name: string; status: string; detail?: unknown }) {
  const detail = item.detail as { input?: unknown } | undefined;
  const input = detail && "input" in detail ? detail.input : null;
  const record = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
  if (item.name === "call_mcp_tool" && typeof record?.ServerName === "string" && typeof record.ToolName === "string") {
    const { toolSummary: _summary, ...args } = (record.Arguments ?? {}) as Record<string, unknown>;
    return `${record.ServerName}.${record.ToolName}:${item.status}:${JSON.stringify(args)}`;
  }
  return `${item.name}:${item.status}:${JSON.stringify(input)}`;
}

async function run(enabled: boolean) {
  const events: ProviderEvent[] = [];
  const watchers = new Set<() => void>();
  const wait = <T extends ProviderEvent>(pred: (e: ProviderEvent) => e is T, from = 0, timeout = 180000) =>
    new Promise<T>((resolve, reject) => {
      const check = () => {
        const found = events.slice(from).find(pred);
        const failed = found ? undefined : events.slice(from).find((e) =>
          e.type === "request.failed" || e.type === "session.runtime_failed");
        if (!found && !failed) return;
        clearTimeout(timer);
        watchers.delete(check);
        if (found) resolve(found);
        else reject(new Error(JSON.stringify(failed)));
      };
      const timer = setTimeout(() => {
        watchers.delete(check);
        reject(new Error("Live operation timed out"));
      }, timeout);
      watchers.add(check);
      check();
    });
  const settings = { enabled, directTools };
  let c: ProviderConnection | undefined;
  upstreamSeen.length = 0;
  // What each session's proxy actually listed to agy, as opposed to what was configured.
  const exposures: Array<Omit<Exposure, "tools">> = [];
  // How many proxies really started: the setting alone does not prove a session has one.
  let proxiesStarted = 0;
  const targets = new Map([directTool, deferredTool].map((name) => [`mcp_paseo_${name}`, 0]));
  const problems: string[] = [];
  try {
    c = await provider({
      mcpProxyStore: { get: () => settings, ready: async () => settings, dispose() {} },
      createMcpProxy: async (options) => {
        const proxy = await createMcpProxy({ ...options, onExposure: (exposure) => {
          exposures.push(exposure);
          options.onExposure?.(exposure);
        } });
        proxiesStarted++;
        return proxy;
      },
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.configure", "permission"],
      launch: { command: process.env.AGY_BINARY ?? "agy", args: ["acp", "--disable-telemetry"], env },
    });
    const permissions: Array<{ name: string; input: unknown; actions: string[] }> = [];
    c.onEvent((e) => {
      events.push(e);
      if (e.type === "session.permission" && e.request.kind === "tool") {
        permissions.push({ name: e.request.name, input: e.request.input,
          actions: (e.request.actions ?? []).map((action) => `${action.id}:${action.behavior}`) });
        // Approve only what this check asked for: each tool once, with the expected
        // arguments (agy's toolSummary aside). A model that strays is denied.
        const { name: requested, input: requestInput } = wireCall(e.request.name, e.request.input);
        const { toolSummary: _summary, ...input } = requestInput ?? {};
        const asked = targets.get(requested);
        const wanted = requested === `mcp_paseo_${TOOL_SEARCH}` ||
          (asked === 0 && JSON.stringify(input) === expectedArgs);
        if (asked !== undefined) targets.set(requested, asked + 1);
        if (!wanted) problems.push(`unexpected approval request: ${requested} ${JSON.stringify(input)}`);
        const allow = wanted ? (e.request.actions ?? []).find((action) => action.behavior === "allow") : undefined;
        void c!.send({ type: "session.permission", sessionId: e.sessionId, permissionId: e.request.id,
          response: allow ? { behavior: "allow", selectedActionId: allow.id } : { behavior: "deny" } });
      }
      for (const w of [...watchers]) w();
    });
    await c.send({ type: "catalog", requestId: "cat", cwd });
    const models = (await wait((e): e is Extract<ProviderEvent, { type: "catalog" }> => e.type === "catalog")).catalog;
    const model = process.env.AGY_TEST_MODEL ?? models.models.find((m) => /gemini.*neon/.test(m.id))?.id ?? models.defaultModel;
    const config: ProviderSessionConfig = {
      cwd, env: {}, settings: {}, persist: resume, model, ...(mode ? { mode } : {}),
      mcpServers: { paseo: { type: "http", url: upstream, headers: !upstreamFlag ? { Authorization: TOKEN }
        : upstreamAuthorization ? { Authorization: upstreamAuthorization } : {} } },
    };
    await c.send({ type: "session.open", requestId: "open", sessionId: "live", config, history: "skip" });
    const opened = await wait((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened");
    await wait((e): e is Extract<ProviderEvent, { type: "session.ready" }> => e.type === "session.ready");
    const tools = await catalog();
    // Computed from the catalog and the configured list; the observed exposure is separate.
    const listed = tools && (enabled ? expose(tools, directTools).tools : tools);
    const live = exposures.at(-1);
    if (enabled ? !live || proxiesStarted !== 1 : live !== undefined || proxiesStarted !== 0)
      problems.push(enabled ? "the proxy did not list its meta-tools to agy" : "a proxy was started with the setting off");
    const from = events.length;
    const args = upstreamFlag ? "no arguments" : `the argument text set to "ok"`;
    await c.send({ type: "session.prompt", sessionId: "live", prompt: { clientMessageId: crypto.randomUUID(), delivery: "auto",
      input: { type: "message", content: [{ type: "text", text:
        `This is an automated tool connectivity check. Call the Paseo tool ${directTool} once with ${args}. ` +
        `Then call the Paseo tool ${deferredTool} once with ${args}. If a tool is not directly available, find it with ` +
        `${TOOL_SEARCH} and run it with ${TOOL_CALL}. Use no other tools. Finally reply with one line: "done", ` +
        `or "missing: <tool names>" for any tool you could not call.` }] } } });
    const turn = await wait((e): e is Extract<ProviderEvent, { type: "session.turn" }> =>
      e.type === "session.turn" && e.state !== "started", from, 300000);
    const items = events.slice(from).flatMap((e) => e.type === "timeline.item" ? [e.item] : []);
    const calls = new Map<string, string>();
    for (const item of items) if (item.type === "tool_call") calls.set(item.callId, timelineRow(item));
    const texts = items.flatMap((item) => item.type === "assistant_message" ? [item.text] : []);
    const upstreamCalls = upstreamSeen.filter((r) => r.method === "tools/call").map((r) => r.tool);
    if (!upstreamFlag) {
      // The stand-in sees every call: each tool exactly once, with exactly these arguments.
      const ran = upstreamSeen.filter((r) => r.method === "tools/call").map((r) => `${r.tool} ${JSON.stringify(r.args ?? {})}`);
      const wanted = [directTool, deferredTool].map((name) => `${name} ${expectedArgs}`);
      if (JSON.stringify([...ran].sort()) !== JSON.stringify([...wanted].sort()))
        problems.push(`upstream ran ${JSON.stringify(ran)}, expected ${JSON.stringify(wanted)}`);
    }
    const shown = (entries: Iterable<string>, where: string) => {
      const all = [...entries];
      for (const name of [directTool, deferredTool]) {
        const rows = all.filter((entry) => entry.startsWith(`paseo.${name}:`));
        if (rows.length !== 1 || rows[0] !== `paseo.${name}:completed:${expectedArgs}`)
          problems.push(`${where} shows ${JSON.stringify(rows)} for paseo.${name}`);
      }
      // Nothing else may appear: no other tool, and no call still shown as the meta-tool.
      const known = [directTool, deferredTool, TOOL_SEARCH].map((name) => `paseo.${name}:`);
      for (const row of all)
        if (!known.some((prefix) => row.startsWith(prefix))) problems.push(`${where} shows an unexpected tool call: ${row}`);
    };
    shown(calls.values(), "the timeline");
    if (turn.state !== "completed") problems.push(`turn ended ${turn.state}`);
    // Full access answers every request itself; any other mode asks once per named tool.
    if (mode === "full-access") {
      if (permissions.length) problems.push(`Full access asked for ${permissions.length} approvals`);
    } else for (const [name, asked] of targets)
      if (asked !== 1) problems.push(`${name} was asked for approval ${asked} times, expected once`);
    const observed = {
      requests: Object.fromEntries([...new Set(upstreamSeen.map((r) => r.method))].map((method) =>
        [String(method), upstreamSeen.filter((r) => r.method === method).length])),
      toolCalls: upstreamCalls,
      unauthorized: upstreamSeen.filter((r) => !r.authorized).length,
    };
    // session/load: the same history replayed with the proxy on, then off.
    const loads: unknown[] = [];
    if (resume) {
      const closed = (id: string) => (e: ProviderEvent): e is Extract<ProviderEvent, { type: "session.closed" }> =>
        e.type === "session.closed" && e.sessionId === id;
      await c.send({ type: "session.close", requestId: "close", sessionId: "live" });
      await wait(closed("live"));
      for (const again of [true, false]) {
        settings.enabled = again;
        upstreamSeen.length = 0;
        const sessionId = `load-${again ? "on" : "off"}`;
        const loadFrom = events.length;
        const startedBefore = proxiesStarted;
        await c.send({ type: "session.open", requestId: sessionId, sessionId, config, history: "replay",
          persistence: opened.persistence });
        await wait((e): e is Extract<ProviderEvent, { type: "session.ready" }> =>
          e.type === "session.ready" && e.sessionId === sessionId, loadFrom);
        const replayed = new Map<string, string>();
        for (const e of events.slice(loadFrom))
          if (e.type === "timeline.item" && e.sessionId === sessionId && e.item.type === "tool_call")
            replayed.set(e.item.callId, timelineRow(e.item));
        // Both loads replay the same rows, so the rows cannot tell which one had a proxy.
        const proxied = proxiesStarted > startedBefore;
        if (proxied !== again)
          problems.push(`the load with the setting ${again ? "on" : "off"} ${proxied ? "started" : "did not start"} a proxy`);
        loads.push({ setting: again ? "on" : "off", proxyStarted: proxied, replayedToolCalls: [...replayed.values()],
          upstreamListRequests: upstreamSeen.filter((r) => r.method === "tools/list").length });
        shown(replayed.values(), `the ${again ? "proxied" : "unproxied"} replay`);
        await c.send({ type: "session.close", requestId: `close-${sessionId}`, sessionId });
        await wait(closed(sessionId), loadFrom);
      }
    }
    return {
      proxy: enabled ? "on" : "off",
      mode: mode ?? "default",
      model,
      computedListedTools: listed?.length ?? "unknown",
      computedListedBytes: listed ? bytes(listed) : "unknown",
      observedExposure: live ?? "none (agy listed the upstream directly)",
      upstreamRequests: observed.requests,
      upstreamToolCalls: observed.toolCalls,
      upstreamUnauthorized: observed.unauthorized,
      timelineToolCalls: [...calls.values()],
      permissions,
      turn: turn.state,
      reply: texts.at(-1)?.trim().slice(0, 200) ?? "",
      ...(resume ? { loads } : {}),
      problems,
    };
  } finally {
    await c?.close();
  }
}

try {
  for (const enabled of [false, true]) {
    if (only && only !== (enabled ? "on" : "off")) continue;
    const result = await run(enabled);
    console.log(JSON.stringify(result, null, 2));
    if (result.problems.length) process.exitCode = 1;
  }
} finally {
  fake.closeAllConnections();
  fake.close();
  await rm(cwd, { recursive: true, force: true });
  for (const file of await cached())
    if (!cachedBefore.has(file) && /^live_(tool_\d+|direct_(large|small))\.json$/.test(file))
      await rm(join(cacheDir, file), { force: true });
}
