/**
 * Model Context Protocol (MCP) wire layer for Inkvault: JSON-RPC 2.0 messages over the
 * Streamable HTTP transport, stateless, JSON responses only. Pure (no bindings) so it is
 * unit-tested directly; the tools themselves run in worker/mcp.ts.
 */

export const CHUNK_SIZE = 10000; // characters per read_note chunk
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const SERVER_INFO = { name: "inkvault", version: "0.9.0" };

export type ToolOutcome = { ok: true; data: unknown } | { ok: false; code: string; message: string };

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });

export const MCP_TOOLS = [
  {
    name: "search_notes",
    description: "Keyword search over the user's notes (titles and bodies, CJK aware). Returns ids, titles and snippets.",
    inputSchema: { type: "object", properties: { query: str("Search text"), limit: int("Max results (1-50, default 20)") }, required: ["query"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_notes",
    description: "List notes, most recently updated first (metadata only, no content).",
    inputSchema: { type: "object", properties: { page: int("Page number, from 1"), limit: int("Page size (1-200, default 50)") } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "read_note",
    description: `Read one note's Markdown content and its current version. Long notes come in chunks of ${CHUNK_SIZE} characters: pass chunk=1,2,… while chunk < total_chunks.`,
    inputSchema: { type: "object", properties: { id: str("Note id"), chunk: int("Chunk index, from 0") }, required: ["id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_folders",
    description: "List the user's folders (id, name), e.g. to choose folder_id for create_note.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "create_note",
    description: "Create a new Markdown note. #tags and [[wiki links]] in the content are indexed automatically.",
    inputSchema: {
      type: "object",
      properties: { title: str("Note title"), content: str("Markdown body"), folder_id: str("Optional folder id") },
      required: ["title"],
    },
  },
  {
    name: "update_note",
    description:
      "Edit a note: replace its title and/or full Markdown content, or move it to a folder. Pass base_version (from read_note) to avoid overwriting newer edits; the previous text is kept in the note's version history.",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Note id"),
        title: str("New title"),
        content: str("New full Markdown content (replaces the body)"),
        folder_id: str("Folder id to move to; empty string for no folder"),
        base_version: int("Version the edit is based on (recommended)"),
      },
      required: ["id"],
    },
  },
  {
    name: "append_to_note",
    description: "Append Markdown text to the end of a note (new line). Safer than update_note for adding content.",
    inputSchema: {
      type: "object",
      properties: { id: str("Note id"), text: str("Markdown to append"), base_version: int("Optional version check") },
      required: ["id", "text"],
    },
  },
  {
    name: "list_todos",
    description:
      "List to-dos (Markdown task items '- [ ] …' inside notes) grouped as overdue / today / upcoming / nodate, with their note, line, due date (📅) and reminder (⏰). Use the returned note_id + line + text with complete_todo.",
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", enum: ["open", "overdue", "today", "upcoming", "nodate", "done", "all"], description: "Which to-dos (default open)" },
        folder_id: str("Only to-dos in this folder"),
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "add_todo",
    description:
      "Add a to-do. Appends '- [ ] text 📅 date ⏰ time' to the given note, or to the user's to-do inbox note. Give due / remind explicitly, or put a natural date/time in the text (e.g. 'buy milk tomorrow 9am', '繳電費 12/10 下午3點'); times are in the user's time zone. A reminder is sent to the user's linked Telegram / Slack at the remind time.",
    inputSchema: {
      type: "object",
      properties: {
        text: str("To-do text (may contain a natural date/time when due/remind are omitted)"),
        due: str("Optional due date 'YYYY-MM-DD' or 'YYYY-MM-DD HH:mm'"),
        remind: str("Optional reminder 'YYYY-MM-DD HH:mm'"),
        note_id: str("Optional note to append to (default: the to-do inbox note)"),
      },
      required: ["text"],
    },
  },
  {
    name: "complete_todo",
    description: "Mark a to-do done (or not done) in its note. Pass note_id and line from list_todos; pass text too so the right item is ticked even if lines moved.",
    inputSchema: {
      type: "object",
      properties: {
        note_id: str("Note id"),
        line: int("0-based line number from list_todos"),
        text: str("The to-do text from list_todos (safety check)"),
        done: { type: "boolean", description: "true = done (default), false = reopen" },
      },
      required: ["note_id", "line"],
    },
  },
  {
    name: "delete_note",
    description: "Move a note to the trash (restorable in the app for 30 days). Requires the 'delete' permission.",
    inputSchema: { type: "object", properties: { id: str("Note id") }, required: ["id"] },
    annotations: { destructiveHint: true },
  },
] as const;

export interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const rpcResult = (id: RpcRequest["id"], result: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result });
const rpcError = (id: RpcRequest["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

/** Handle one JSON-RPC message; returns null for notifications (no response). */
export async function handleRpc(
  msg: RpcRequest,
  runTool: (name: string, args: Record<string, unknown>) => Promise<ToolOutcome>,
): Promise<object | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(msg?.id, -32600, "Invalid Request");
  }
  const isNotification = msg.id === undefined;
  const params = (msg.params ?? {}) as Record<string, unknown>;
  switch (msg.method) {
    case "initialize": {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return rpcResult(msg.id, {
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "Inkvault is the user's private Markdown notebook. Search or list notes, read one before editing it, and pass base_version when updating so newer edits are never overwritten.",
      });
    }
    case "ping":
      return isNotification ? null : rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, { tools: MCP_TOOLS });
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
      if (!MCP_TOOLS.some((t) => t.name === name)) return rpcError(msg.id, -32602, `Unknown tool: ${name}`);
      try {
        const out = await runTool(name, args);
        if (!out.ok) {
          // Tool-level failure: reported in the result so the model can read it and recover.
          return rpcResult(msg.id, { content: [{ type: "text", text: `Error (${out.code}): ${out.message}` }], isError: true });
        }
        return rpcResult(msg.id, {
          content: [{ type: "text", text: JSON.stringify(out.data, null, 2) }],
          structuredContent: out.data,
        });
      } catch (err) {
        console.error("[mcp] tool failed", name, err);
        return rpcError(msg.id, -32603, "Internal error");
      }
    }
    default:
      if (isNotification || msg.method.startsWith("notifications/")) return null;
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}
