// A minimal agy for the Paseo MCP lazy proxy tests. It records the MCP servers each session
// is given, lists tools through the `paseo` one, and makes one proxied tool_call per prompt.
import readline from "node:readline";
import { appendFileSync, readFileSync } from "node:fs";

const record = (entry) => appendFileSync(process.env.WIRE_FILE,
  JSON.stringify({ ...entry, ...(process.env.SESSION_TAG ? { tag: process.env.SESSION_TAG } : {}) }) + "\n");
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const update = (u) => send({ method: "session/update", params: { sessionId: "native", update: u } });
const META = "mcp_paseo_tool_call";
const wrappedProxy = process.env.SCENARIO === "wrapped-proxy";
const wrapped = process.env.SCENARIO === "wrapped-mcp" || wrappedProxy;
const call = wrapped ? {
  toolCallId: "call-1", name: "call_mcp_tool", title: "Run call_mcp_tool", kind: "execute",
  rawInput: { ServerName: "paseo", ToolName: wrappedProxy ? "tool_call" : "kill_agent",
    Arguments: wrappedProxy
      ? { name: "kill_agent", arguments: { agentId: "a", toolSummary: "inner" }, toolSummary: "Stop agent" }
      : { agentId: "a" } },
} : {
  toolCallId: "call-1", name: META, title: `Run ${META}`, kind: "other",
  // agy adds its own toolSummary beside the arguments; a model may also put one inside.
  rawInput: { name: "kill_agent", arguments: { agentId: "a", toolSummary: "inner" }, toolSummary: "Stop agent" },
};

const execution = () => wrapped
  ? { name: call.rawInput.ToolName, arguments: call.rawInput.Arguments }
  : { name: "tool_call", arguments: { name: call.rawInput.name, arguments: call.rawInput.arguments } };

let paseo;
async function mcp(method, params) {
  const res = await fetch(paseo.url, {
    method: "POST",
    headers: { "content-type": "application/json",
      ...Object.fromEntries(paseo.headers.map((h) => [h.name, h.value])) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}
async function listTools() {
  if (!paseo) return undefined;
  try {
    const { status, body } = await mcp("tools/list", {});
    return body.result?.tools?.map((tool) => tool.name) ?? `status ${status}`;
  } catch {
    return "unreachable";
  }
}

let prompt;
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  const reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize")
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (m.method === "session/new" || m.method === "session/load") {
    const { mcpServers } = m.params;
    if (process.env.SCENARIO === "open-error") {
      record({ method: m.method, mcpServers });
      return send({ id: m.id, error: { code: -32000, message: "fixture open failure" } });
    }
    // One scenario loads a session without ever asking for the tool list.
    const unlisted = m.method === "session/load" && process.env.SCENARIO === "load-permission-unlisted";
    paseo = mcpServers.find((server) => server.name === "paseo" && server.url);
    record({ method: m.method, mcpServers, ...(unlisted ? {} : { tools: await listTools() }) });
    // A session that takes a while to open, as a real agy does.
    if (process.env.SCENARIO === "slow-open") await new Promise((resolve) => setTimeout(resolve, 500));
    const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
    if (m.method === "session/load") {
      // History replays the earlier proxied call before the load reply.
      const history = wrapped
        ? readFileSync(process.env.WIRE_FILE, "utf8").trim().split("\n")
          .map(line => JSON.parse(line)).findLast(entry => entry.history)?.history
        : undefined;
      update({ sessionUpdate: "tool_call", ...call, ...(history ?? { status: "completed", rawOutput: "killed" }) });
      // An approval that was still pending when the session was saved is asked again.
      if (process.env.SCENARIO.startsWith("load-permission"))
        send({ id: "restored", method: "session/request_permission", params: { sessionId: m.params.sessionId,
          toolCall: { ...call, toolCallId: "call-2", status: "pending" }, options: [
            { optionId: "always", name: "Always allow", kind: "allow_always" },
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ] } });
      reply({ modes });
    } else reply({ sessionId: "native", modes });
    return update({ sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/close") return reply({});
  if (m.method === "session/cancel" && prompt !== undefined) {
    send({ id: prompt, result: { stopReason: "cancelled" } });
    prompt = undefined;
    return;
  }
  if (m.method === "session/prompt") {
    if (process.env.SCENARIO === "crash") process.exit(7);
    prompt = m.id;
    if (process.env.SCENARIO === "hang") return;
    update({ sessionUpdate: "tool_call", ...call, status: "pending" });
    return send({ id: "approval", method: "session/request_permission", params: {
      sessionId: "native",
      toolCall: { ...call, status: "pending" },
      options: [
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    } });
  }
  if (m.id === "restored" && !m.method) {
    // An allowed restored call runs like any other.
    const ran = m.result?.outcome?.optionId === "allow"
      ? (await mcp("tools/call", execution())).body
      : undefined;
    return record({ restored: m.result, ...(ran ? { ran: ran.result?.content?.[0]?.text ?? ran.error?.message } : {}) });
  }
  if (m.id === "approval" && !m.method) {
    record({ approval: m.result });
    // Like agy: an allowed call is sent to the MCP server without the summary, a denied
    // one is not sent at all.
    const allowed = m.result?.outcome?.optionId === "allow" || m.result?.outcome?.optionId === "always";
    const ran = allowed
      ? (await mcp("tools/call", execution())).body
      : undefined;
    const history = { status: allowed ? "completed" : "failed",
      rawOutput: ran?.result?.content?.[0]?.text ?? ran?.error?.message ?? "denied" };
    if (wrapped) record({ history });
    update({ sessionUpdate: "tool_call_update", toolCallId: "call-1",
      // Wrapper completion deliberately omits name and input to exercise SDK merging.
      ...(wrapped ? {} : { name: META, title: `Run ${META}` }), ...history });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
    return send({ id: prompt, result: { stopReason: "end_turn" } });
  }
});
