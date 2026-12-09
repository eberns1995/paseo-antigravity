import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { parseCall, TOOL_CALL } from "./mcp-tools";

/** How agy names the proxied call tool on the ACP wire. */
const WIRE_PREFIX = "mcp_paseo_";
const META_CALL = WIRE_PREFIX + TOOL_CALL;
/**
 * agy 1.5.26 and later send every MCP call as this one tool, with the target in its input:
 * `{ ServerName, ToolName, Arguments }`. A proxied call is `paseo` + `tool_call` there.
 */
const CALL_MCP_TOOL = "call_mcp_tool";
const isExplicitMeta = (input: Record<string, unknown> | undefined) =>
  input?.ServerName === "paseo" && input.ToolName === TOOL_CALL;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * Presents a proxied `tool_call` as the Paseo tool it actually runs, in the timeline, in
 * history replay and on the approval card. It runs before the watch and the SDK so every
 * consumer sees the real tool.
 *
 * The caller decides per frame whether it may be restored. A session with the proxy owns
 * the name from before agy starts, so its updates and approvals are always restored. A
 * session without it is never touched live, approvals included; only its replayed history
 * rows are restored, so they stay readable after the setting is turned off.
 *
 * The input is read by the same `parseCall` the proxy forwards with, and the restored input
 * is exactly the arguments object the proxy will send: what is approved is what runs.
 * Targets are remembered per transport because a later update may omit name or rawInput.
 *
 * agy 1.5.26 and later name every MCP call `call_mcp_tool` and put `{ ServerName, ToolName,
 * Arguments }` in its input. A proxied call there keeps that form and gets the real tool's
 * `ToolName` and arguments, so it looks exactly like a direct call of that tool.
 */
export class MetaToolCalls {
  private targets = new Map<string, string>();
  /** Calls first seen as `call_mcp_tool`, whose later rows keep that form. */
  private explicit = new Set<string>();
  clear() { this.targets.clear(); this.explicit.clear(); }

  map(
    frame: AcpStreamMessage,
    restore: (sessionId: string, permission: boolean) => boolean,
  ): AcpStreamMessage {
    const message = record(frame);
    const params = record(message?.params);
    if (!message || !params || typeof params.sessionId !== "string") return frame;
    const permission = message.method === "session/request_permission";
    if (!permission && message.method !== "session/update") return frame;
    const field = permission ? "toolCall" : "update";
    const call = record(params[field]);
    if (!call || typeof call.toolCallId !== "string") return frame;
    if (!permission && !["tool_call", "tool_call_update"].includes(String(call.sessionUpdate)))
      return frame;
    const key = JSON.stringify([params.sessionId, call.toolCallId]);
    const raw = record(call.rawInput);
    const explicit = call.name === CALL_MCP_TOOL ||
      (call.name === undefined && this.explicit.has(key));
    if (explicit) {
      // Only Paseo's own tool_call; every other MCP call passes through untouched.
      if (raw ? !isExplicitMeta(raw) : !this.explicit.has(key)) return frame;
    } else if (call.name !== META_CALL && !(call.name === undefined && this.targets.has(key))) return frame;
    if (!restore(params.sessionId, permission)) return frame;
    if (explicit) this.explicit.add(key);
    const options = permission && Array.isArray(params.options)
      // A lasting grant or denial on the meta-tool would cover every tool behind it.
      ? { options: params.options.filter((option) =>
          ["allow_once", "reject_once"].includes(String(record(option)?.kind))) }
      : {};

    const input = raw;
    // The tool_call input itself: `Arguments` in the explicit form.
    const parsed = input ? parseCall(explicit ? input.Arguments : input) : undefined;
    let target = input ? undefined : this.targets.get(key);
    if (parsed && !("error" in parsed)) this.targets.set(key, (target = parsed.name));
    // An unreadable call stays visible as the meta-tool it is, never as a guessed target.
    const next: Record<string, unknown> = { ...call };
    if (target !== undefined && explicit) {
      // Shown exactly as a direct call of the target would be: same form, real tool name.
      if (typeof call.title === "string")
        next.title = call.title.replace(new RegExp(`\\b${TOOL_CALL}\\b`, "gu"), target);
      if (parsed && !("error" in parsed) && input) {
        next.rawInput = { ...input, ToolName: target, Arguments: parsed.arguments };
        if (call.args !== undefined) next.args = next.rawInput;
      }
    } else if (target !== undefined) {
      const wireName = WIRE_PREFIX + target;
      next.name = wireName;
      if (typeof call.title === "string") next.title = call.title.replaceAll(META_CALL, wireName);
      if (parsed && !("error" in parsed)) {
        // Exactly what the proxy forwards; agy's toolSummary is never sent to a tool.
        next.rawInput = parsed.arguments;
        if (call.args !== undefined) next.args = parsed.arguments;
      }
    }
    return { ...message, params: { ...params, [field]: next, ...options } } as AcpStreamMessage;
  }
}
