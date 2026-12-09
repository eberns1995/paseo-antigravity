import test from "node:test";
import assert from "node:assert/strict";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { MetaToolCalls } from "../server/meta-tool-calls.ts";
import { parseCall } from "../server/mcp-tools.ts";

const META = "mcp_paseo_tool_call";
/** A session whose proxy is exposing the meta-tools. */
class Active extends MetaToolCalls {
  restore(frame: AcpStreamMessage) { return this.map(frame, () => true); }
}
const update = (fields: Record<string, unknown>, sessionId = "s") => ({
  jsonrpc: "2.0", method: "session/update",
  params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t", ...fields } },
}) as AcpStreamMessage;
const permission = (toolCall: Record<string, unknown>, options: unknown[]) => ({
  jsonrpc: "2.0", id: "1", method: "session/request_permission",
  params: { sessionId: "s", toolCall: { toolCallId: "t", ...toolCall }, options },
}) as AcpStreamMessage;
const body = (frame: AcpStreamMessage, field: "update" | "toolCall" = "update") =>
  ((frame as { params: Record<string, Record<string, unknown>> }).params[field]);
const wire = (target: unknown, args: unknown = { agentId: "a" }) => ({
  name: META, title: `Run ${META}`, kind: "other", status: "pending",
  rawInput: { name: target, arguments: args, toolSummary: "Stop agent" },
  args: { name: target, arguments: args, toolSummary: "Stop agent" },
});

test("a proxied call is presented as the real Paseo tool with its own arguments", () => {
  const got = body(new Active().restore(update(wire("kill_agent"))));
  assert.equal(got.name, "mcp_paseo_kill_agent");
  assert.equal(got.title, "Run mcp_paseo_kill_agent");
  // Exactly the arguments the proxy forwards: agy's summary beside them is not one.
  assert.deepEqual(got.rawInput, { agentId: "a" });
  assert.deepEqual(got.args, got.rawInput);
  assert.equal(got.status, "pending");
});

test("the approval frame shows the real tool and loses lasting options", () => {
  const frame = permission(wire("archive_workspace", { workspaceId: "w" }), [
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
    { optionId: "never", name: "Never", kind: "reject_always" },
  ]);
  const got = new Active().restore(frame) as { id: string; params: Record<string, unknown> };
  assert.equal(got.id, "1");
  assert.deepEqual(body(got as AcpStreamMessage, "toolCall").rawInput, { workspaceId: "w" });
  assert.equal(body(got as AcpStreamMessage, "toolCall").name, "mcp_paseo_archive_workspace");
  assert.deepEqual(got.params.options, [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ]);
});

test("an unreadable proxied call stays a meta-tool call and still loses lasting options", () => {
  const calls = new Active();
  for (const [target, args] of [[undefined, {}], [7, {}], ["", {}], ["bad name", {}], ["tool_call", {}],
    ["tool_search", {}], ["kill_agent", "text"], ["kill_agent", [1]], ["a".repeat(129), {}], ["名字", {}]] as const) {
    const frame = update({ ...wire(target, args), toolCallId: `bad-${String(target)}-${JSON.stringify(args)}` });
    assert.deepEqual(calls.restore(frame), frame);
  }
  const got = calls.restore(permission(wire("bad name"), [{ optionId: "a", kind: "allow_always" }, { optionId: "o", kind: "allow_once" }])) as { params: Record<string, unknown> };
  assert.equal(body(got as AcpStreamMessage, "toolCall").name, META);
  assert.deepEqual(got.params.options, [{ optionId: "o", kind: "allow_once" }]);
});

test("later updates without name or rawInput keep the remembered target, per session and call", () => {
  const calls = new Active();
  calls.restore(update(wire("kill_agent")));
  const later = body(calls.restore(update({ sessionUpdate: "tool_call_update", name: META, title: `Run ${META}`, status: "completed", rawOutput: "ok" })));
  assert.equal(later.name, "mcp_paseo_kill_agent");
  assert.equal(later.title, "Run mcp_paseo_kill_agent");
  assert.equal(later.rawInput, undefined);
  assert.equal(later.rawOutput, "ok");
  const unnamed = body(calls.restore(update({ sessionUpdate: "tool_call_update", rawInput: { name: "kill_agent", arguments: { agentId: "b" } } })));
  assert.equal(unnamed.name, "mcp_paseo_kill_agent");
  assert.deepEqual(unnamed.rawInput, { agentId: "b" });
  const nullInput = body(calls.restore(permission({ name: META, rawInput: null }, [])), "toolCall");
  assert.equal(nullInput.name, "mcp_paseo_kill_agent");
  // Another session or call with the same shape is not affected.
  const other = update({ sessionUpdate: "tool_call_update", name: META, status: "completed" }, "other");
  assert.deepEqual(calls.restore(other), other);
  calls.clear();
  const cleared = update({ sessionUpdate: "tool_call_update", name: META, status: "completed" });
  assert.deepEqual(calls.restore(cleared), cleared);
});

test("direct tools, other servers and unrelated frames pass through by reference", () => {
  const calls = new Active();
  const frames = [
    update({ name: "mcp_paseo_kill_agent", rawInput: { agentId: "a" } }),
    update({ name: "mcp_paseo_tool_search", rawInput: { query: "agent" } }),
    update({ name: "mcp_other_tool_call", rawInput: { name: "kill_agent", arguments: {} } }),
    update({ name: "run_command", rawInput: { CommandLine: "ls" } }),
    update({ sessionUpdate: "agent_message_chunk", name: META, content: { type: "text", text: "hi" } }),
    { jsonrpc: "2.0", id: 1, result: { name: META } },
    { jsonrpc: "2.0", method: "session/update", params: { update: wire("kill_agent") } },
    permission({ name: "mcp_paseo_kill_agent", rawInput: {} }, [{ optionId: "a", kind: "allow_always" }]),
  ] as AcpStreamMessage[];
  for (const frame of frames) assert.equal(calls.restore(frame), frame);
});

test("the card shows exactly what the proxy forwards, for every input shape", () => {
  const inputs: unknown[] = [
    { name: "kill_agent", arguments: { agentId: "a" } },
    { name: "  kill_agent\n", arguments: { agentId: "a" }, extra: "ignored" },
    { name: "list_agents" },
    { name: "list_agents", arguments: null },
    // agy reserves toolSummary at both levels: neither is shown, neither is forwarded.
    { name: "summarize", arguments: { text: "t", toolSummary: "inside the arguments" }, toolSummary: "agy's summary" },
    { name: "a.b-c_D9", arguments: { nested: { deep: [1, 2] } } },
    { name: "kill agent", arguments: {} },
    { name: "kill_agent", arguments: "x" },
    { name: "tool_call", arguments: { name: "kill_agent" } },
    { arguments: { agentId: "a" } },
    {},
  ];
  for (const [index, input] of inputs.entries()) {
    const forwarded = parseCall(input);
    const frame = update({ name: META, title: `Run ${META}`, rawInput: input, toolCallId: `c${index}` });
    const shown = body(new Active().restore(frame));
    if ("error" in forwarded) {
      assert.equal(shown.name, META, JSON.stringify(input));
      assert.deepEqual(shown.rawInput, input);
    } else {
      assert.equal(shown.name, `mcp_paseo_${forwarded.name}`, JSON.stringify(input));
      assert.deepEqual(shown.rawInput, forwarded.arguments);
    }
  }
});

test("a session without the proxy is left alone live, and restored only in replay", () => {
  const calls = new MetaToolCalls();
  const live = update(wire("kill_agent"));
  assert.equal(calls.map(live, () => false), live);
  const approval = permission(wire("kill_agent"), [{ optionId: "a", kind: "allow_always" }, { optionId: "o", kind: "allow_once" }]);
  assert.equal(calls.map(approval, () => false), approval);
  // The decision is made per session: only the replaying one is restored.
  const replaying = (sessionId: string) => sessionId === "loading";
  assert.equal(body(calls.map(update(wire("kill_agent"), "loading"), replaying)).name, "mcp_paseo_kill_agent");
  const other = update(wire("kill_agent"), "live");
  assert.equal(calls.map(other, replaying), other);
  // A later nameless update is restored only while the session still qualifies.
  const later = update({ sessionUpdate: "tool_call_update", status: "completed" }, "loading");
  assert.equal(body(calls.map(later, replaying)).name, "mcp_paseo_kill_agent");
  assert.equal(calls.map(later, () => false), later);
});

test("the decision is told whether the frame is an approval, and only for a proxied call", () => {
  const calls = new MetaToolCalls();
  const seen: Array<[string, boolean]> = [];
  // History rows may be restored while an approval that can still be answered is not.
  const historyOnly = (sessionId: string, isPermission: boolean) => {
    seen.push([sessionId, isPermission]);
    return !isPermission;
  };
  assert.equal(body(calls.map(update(wire("kill_agent")), historyOnly)).name, "mcp_paseo_kill_agent");
  const approval = permission(wire("kill_agent"), [
    { optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }]);
  assert.equal(calls.map(approval, historyOnly), approval);
  assert.deepEqual(seen, [["s", false], ["s", true]]);
  seen.length = 0;
  const direct = update({ name: "mcp_paseo_kill_agent", rawInput: {} });
  assert.equal(calls.map(direct, historyOnly), direct);
  assert.deepEqual(seen, []);
});

// agy 1.5.26 and later: every MCP call is `call_mcp_tool` with { ServerName, ToolName, Arguments }.
const explicitCall = (target: unknown, args: unknown = { agentId: "a" }, server = "paseo", tool = "tool_call") => {
  const input = { ServerName: server, ToolName: tool,
    Arguments: { name: target, arguments: args, toolSummary: "Stop agent" } };
  return { name: "call_mcp_tool", title: `MCP Tool ${tool}`, kind: "execute", status: "pending", rawInput: input, args: input };
};

test("agy 1.5.26: a proxied approval shows the real Paseo tool and loses lasting options", () => {
  const frame = permission(explicitCall("archive_workspace", { workspaceId: "w" }), [
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
    { optionId: "never", name: "Never", kind: "reject_always" },
  ]);
  const got = new Active().restore(frame) as { id: string; params: Record<string, unknown> };
  const call = body(got as AcpStreamMessage, "toolCall");
  assert.equal(got.id, "1");
  assert.equal(call.name, "call_mcp_tool");
  assert.equal(call.title, "MCP Tool archive_workspace");
  // Exactly what the proxy forwards, in the shape of a direct call of that tool.
  assert.deepEqual(call.rawInput, { ServerName: "paseo", ToolName: "archive_workspace", Arguments: { workspaceId: "w" } });
  assert.deepEqual(call.args, call.rawInput);
  assert.deepEqual(got.params.options, [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ]);
});

test("agy 1.5.26: an unreadable proxied call stays tool_call and still loses lasting options", () => {
  const calls = new Active();
  for (const [index, target] of [undefined, 7, "", "bad name", "tool_call", "tool_search"].entries()) {
    const frame = permission({ ...explicitCall(target), toolCallId: `bad-${index}` },
      [{ optionId: "a", kind: "allow_always" }, { optionId: "o", kind: "allow_once" }]);
    const got = calls.restore(frame) as { params: Record<string, unknown> };
    const call = body(got as AcpStreamMessage, "toolCall");
    assert.equal((call.rawInput as Record<string, unknown>).ToolName, "tool_call", String(target));
    assert.equal(call.title, "MCP Tool tool_call");
    assert.deepEqual(got.params.options, [{ optionId: "o", kind: "allow_once" }]);
  }
  const missing = { ...explicitCall("x"), rawInput: { ServerName: "paseo", ToolName: "tool_call" }, toolCallId: "m" };
  assert.equal((body(calls.restore(permission(missing, [])) as AcpStreamMessage, "toolCall").rawInput as Record<string, unknown>).ToolName, "tool_call");
});

test("agy 1.5.26: later rows keep the remembered target in the same form", () => {
  const calls = new Active();
  calls.restore(update(explicitCall("kill_agent")));
  const later = body(calls.restore(update({ sessionUpdate: "tool_call_update", name: "call_mcp_tool",
    title: "MCP Tool tool_call", status: "completed", rawOutput: "ok" })));
  assert.equal(later.name, "call_mcp_tool");
  assert.equal(later.title, "MCP Tool kill_agent");
  assert.equal(later.rawInput, undefined);
  const unnamed = body(calls.restore(update({ sessionUpdate: "tool_call_update", status: "completed" })));
  assert.equal(unnamed.name, undefined);
  assert.equal(unnamed.status, "completed");
  // The old wire form of another call is unaffected.
  assert.equal(body(calls.restore(update({ ...wire("list_agents"), toolCallId: "old" }))).name, "mcp_paseo_list_agents");
});

test("agy 1.5.26: direct Paseo tools, other servers and sessions without the proxy pass through", () => {
  const calls = new Active();
  const frames = [
    update(explicitCall("kill_agent", {}, "paseo", "kill_agent")),
    update(explicitCall("kill_agent", {}, "paseo", "tool_search")),
    update(explicitCall("kill_agent", {}, "other", "tool_call")),
    update(explicitCall("kill_agent", {}, "paseo_tool", "call")),
    permission(explicitCall("kill_agent", {}, "linear", "get_issue"), [{ optionId: "a", kind: "allow_always" }]),
  ] as AcpStreamMessage[];
  for (const frame of frames) assert.equal(calls.restore(frame), frame);
  const plain = new MetaToolCalls();
  const approval = permission(explicitCall("kill_agent"), [{ optionId: "a", kind: "allow_always" }]);
  assert.equal(plain.map(approval, () => false), approval);
});
