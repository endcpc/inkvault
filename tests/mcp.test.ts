import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRpc, MCP_TOOLS, type ToolOutcome } from "../worker/mcp-protocol.ts";

const calls: Array<[string, Record<string, unknown>]> = [];
async function run(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  calls.push([name, args]);
  if (name === "read_note" && args.id === "missing") return { ok: false, code: "not_found", message: "Note missing not found" };
  return { ok: true, data: { echo: name, args } };
}

test("initialize negotiates a supported protocol version and advertises tools", async () => {
  const res = (await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, run)) as any;
  assert.equal(res.id, 1);
  assert.equal(res.result.protocolVersion, "2025-03-26");
  assert.ok(res.result.capabilities.tools);
  const unknown = (await handleRpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, run)) as any;
  assert.equal(unknown.result.protocolVersion, "2025-06-18");
});

test("notifications get no response; unknown methods get -32601", async () => {
  assert.equal(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, run), null);
  const res = (await handleRpc({ jsonrpc: "2.0", id: 3, method: "nope" }, run)) as any;
  assert.equal(res.error.code, -32601);
  const bad = (await handleRpc({ id: 4, method: "ping" } as any, run)) as any;
  assert.equal(bad.error.code, -32600);
});

test("tools/list returns every tool with an object input schema", async () => {
  const res = (await handleRpc({ jsonrpc: "2.0", id: 5, method: "tools/list" }, run)) as any;
  const names = res.result.tools.map((t: any) => t.name);
  for (const n of ["search_notes", "read_note", "create_note", "update_note", "append_to_note", "delete_note"]) assert.ok(names.includes(n), n);
  for (const t of MCP_TOOLS) assert.equal(t.inputSchema.type, "object");
});

test("tools/call wraps results and reports tool errors with isError", async () => {
  const ok = (await handleRpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "search_notes", arguments: { query: "x" } } }, run)) as any;
  assert.deepEqual(ok.result.structuredContent, { echo: "search_notes", args: { query: "x" } });
  assert.equal(ok.result.content[0].type, "text");
  const err = (await handleRpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "read_note", arguments: { id: "missing" } } }, run)) as any;
  assert.equal(err.result.isError, true);
  assert.match(err.result.content[0].text, /not_found/);
  const unknown = (await handleRpc({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "rm_rf", arguments: {} } }, run)) as any;
  assert.equal(unknown.error.code, -32602);
});
