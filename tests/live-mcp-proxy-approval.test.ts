import test from "node:test";
import assert from "node:assert/strict";
import { approvalCall } from "../scripts/live-mcp-proxy-approval.ts";

for (const tool of ["live_direct_large", "live_tool_07", "tool_search"]) {
  const args = tool === "tool_search" ? { query: "live_tool_07" } : { text: "ok" };
  const wrapper = { ServerName: "paseo", ToolName: tool, Arguments: args };
  const mcp = { server: "paseo", tool };
  const forms = {
    legacy: { name: `mcp_paseo_${tool}`, input: args },
    wrapper: { name: "call_mcp_tool", input: wrapper },
    presented: { name: `paseo.${tool}`, input: wrapper },
    structured: { name: `paseo.${tool}`, mcp, input: wrapper,
      detail: { type: "unknown", input: args, output: null } },
    detailOnly: { name: `paseo.${tool}`, mcp,
      detail: { type: "unknown", input: args, output: null } },
  };
  for (const [form, request] of Object.entries(forms)) {
    test(`${tool}: ${form} approval resolves to the same allowlist key and arguments`, () => {
      const before = structuredClone(request);
      assert.deepEqual(approvalCall(request), { name: `mcp_paseo_${tool}`, input: args });
      assert.deepEqual(request, before);
    });
  }
}

test("structured identity is authoritative when there is no wrapper", () => {
  assert.deepEqual(approvalCall({ name: "other", mcp: { server: "paseo", tool: "live_tool_07" },
    input: { text: "ok" } }), { name: "mcp_paseo_live_tool_07", input: { text: "ok" } });
});

test("wrapper and structured identity must agree", () => {
  assert.equal(approvalCall({ name: "paseo.live_tool_07", mcp: { server: "other", tool: "live_tool_07" },
    input: { ServerName: "paseo", ToolName: "live_tool_07", Arguments: { text: "ok" } } }), undefined);
});

for (const input of [undefined, {}, { ServerName: "paseo" }, { ServerName: "", ToolName: "tool_search" },
  { ServerName: "paseo", ToolName: "" }, { ServerName: "paseo", ToolName: "tool_search", Arguments: [] },
  { ServerName: "paseo", ToolName: "tool_search", Arguments: "bad" }]) {
  test(`malformed wrapper cannot become an approved empty-argument call: ${JSON.stringify(input)}`, () => {
    assert.equal(approvalCall({ name: "call_mcp_tool", input }), undefined);
  });
}

test("a wrapper for another server cannot masquerade as a Paseo display name", () => {
  assert.equal(approvalCall({ name: "paseo.live_tool_07",
    input: { ServerName: "other", ToolName: "live_tool_07", Arguments: {} } }), undefined);
});

test("non-object presented arguments fail closed", () => {
  assert.equal(approvalCall({ name: "paseo.live_tool_07", input: [] }), undefined);
});

test("an unrelated tool is not normalized into the Paseo allowlist", () => {
  assert.deepEqual(approvalCall({ name: "run_command", input: { CommandLine: "echo no" } }),
    { name: "run_command", input: { CommandLine: "echo no" } });
});
