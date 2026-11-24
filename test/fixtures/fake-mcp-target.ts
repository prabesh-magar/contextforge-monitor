/** Deterministic fake MCP server used by the relay byte-identity test. */
let buffer = "";
const send = (value: unknown): void => { process.stdout.write(JSON.stringify(value) + "\n"); };

process.stdin.on("data", (chunk: Buffer) => {
  buffer += chunk.toString();
  let i: number;
  while ((i = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line) as {
      id?: string | number;
      method?: string;
      params?: { name?: string; arguments?: { requirement?: string } };
    };
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } });
    } else if (msg.method === "tools/list") {
      send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "prepare_context" }, { name: "search_code" }] } });
    } else if (msg.method === "tools/call") {
      const name = msg.params?.name;
      if (name === "broken_tool") {
        send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "ContextForge: failed" }] } });
      } else if (name === "prepare_context") {
        send({
          jsonrpc: "2.0", id: msg.id,
          result: { content: [{ type: "text", text: JSON.stringify({
            contextSessionId: "ctx_fake123",
            originalEstimatedTokens: 1000,
            estimatedTokens: 400,
            requirement: msg.params?.arguments?.requirement,
          }) }] },
        });
      } else if (name === "select_repository") {
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "selected" }] } });
      } else {
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `ok:${msg.id}` }] } });
      }
    }
  }
});
process.stdin.on("end", () => process.exit(0));
