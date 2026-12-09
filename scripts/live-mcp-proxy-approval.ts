/** Pure approval normalization for the opt-in live check; it never grants permission itself. */
interface ApprovalRequest {
  name: string;
  input?: unknown;
  mcp?: unknown;
  detail?: unknown;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;

function identity(value: unknown): { server: string; tool: string } | undefined {
  const fields = record(value);
  return typeof fields?.server === "string" && fields.server.length > 0 &&
    typeof fields.tool === "string" && fields.tool.length > 0
    ? { server: fields.server, tool: fields.tool } : undefined;
}

/** Normalize SDK presentation and both agy wire forms to the check's exact allowlist key. */
export function approvalCall(request: ApprovalRequest): { name: string; input: Record<string, unknown> } | undefined {
  const raw = record(request.input);
  const wrapped = identity({ server: raw?.ServerName, tool: raw?.ToolName });
  const mcp = identity(request.mcp);
  if (request.mcp !== undefined && !mcp) return undefined;
  if (request.name === "call_mcp_tool" && !wrapped) return undefined;
  if (wrapped) {
    if (mcp ? mcp.server !== wrapped.server || mcp.tool !== wrapped.tool
      : !["call_mcp_tool", `${wrapped.server}.${wrapped.tool}`, `mcp_${wrapped.server}_${wrapped.tool}`].includes(request.name))
      return undefined;
  }
  const presented = request.name.startsWith("paseo.")
    ? identity({ server: "paseo", tool: request.name.slice("paseo.".length) }) : undefined;
  const target = mcp ?? wrapped ?? presented;
  const detail = record(request.detail);
  // A validated wrapper still carries the actual arguments on newer hosts; detail is
  // needed when the host supplies only the presented identity and detail input.
  const args = wrapped ? raw?.Arguments
    : detail?.type === "unknown" && "input" in detail ? detail.input : request.input;
  const input = args === undefined ? {} : record(args);
  if (!input) return undefined;
  return { name: target ? `mcp_${target.server}_${target.tool}` : request.name, input };
}
