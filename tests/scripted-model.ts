// Loopback model endpoints for native tests. The real harness binaries and launchers run unchanged;
// only the model is replaced by a script, so tool surface and tool use are deterministic and free.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type Reply = { text: string } | { tool: string; input: unknown } | { exec: string };

type Block = {
  type: string;
  text?: string;
  name?: string;
  id?: string;
  tool_use_id?: string;
  input?: unknown;
} & {
  content?: unknown;
};
export type AnthropicRequest = {
  system: string;
  tools: string[];
  messages: { role: string; content: string | Block[] }[];
  raw: string;
};
export type ResponsesRequest = {
  system: string;
  /** Nested tool names the model can reach through `exec`'s ALL_TOOLS, after it ran the script. */
  outputs: string[];
  input: { type: string; role?: string; output?: unknown }[];
};

export type Loopback = { port: number; close: () => Promise<void> };

async function bodyOf(request: IncomingMessage) {
  let bytes = "";
  for await (const part of request) bytes += part;
  return bytes;
}

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>) {
  const server: Server = createServer((request, response) => {
    handler(request, response).catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Loopback model did not bind");
  return {
    port: address.port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  } satisfies Loopback;
}

/** Anthropic Messages API. `script` sees every model request and answers with text or one tool call. */
export async function anthropicModel(script: (request: AnthropicRequest) => Reply) {
  const requests: AnthropicRequest[] = [];
  const server = await listen(async (request, response) => {
    const bytes = await bodyOf(request);
    response.setHeader("content-type", "application/json");
    if (!bytes || request.url?.includes("count_tokens")) {
      response.end(JSON.stringify({ input_tokens: 100 }));
      return;
    }
    const body = JSON.parse(bytes);
    const system =
      typeof body.system === "string"
        ? body.system
        : (body.system ?? []).map((b: Block) => b.text).join("\n");
    const seen: AnthropicRequest = {
      system,
      tools: (body.tools ?? []).map((tool: { name: string }) => tool.name),
      messages: body.messages,
      raw: bytes,
    };
    requests.push(seen);
    const reply = script(seen);
    response.setHeader("content-type", "text/event-stream");
    const event = (type: string, data: object) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event("message_start", {
      message: {
        id: `msg_${randomUUID()}`,
        type: "message",
        role: "assistant",
        model: body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    });
    if ("text" in reply) {
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: reply.text } });
    } else if ("tool" in reply) {
      event("content_block_start", {
        index: 0,
        content_block: {
          type: "tool_use",
          id: `toolu_${randomUUID().replaceAll("-", "")}`,
          name: reply.tool,
          input: {},
        },
      });
      event("content_block_delta", {
        index: 0,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(reply.input) },
      });
    } else throw new Error("Anthropic loopback has no exec tool");
    event("content_block_stop", { index: 0 });
    event("message_delta", {
      delta: { stop_reason: "tool" in reply ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    });
    event("message_stop", {});
    response.end();
  });
  return { ...server, requests };
}

/** OpenAI Responses API as spoken by Codex. `{exec}` runs JavaScript in Codex's code-mode runner. */
export async function responsesModel(script: (request: ResponsesRequest) => Reply) {
  const requests: ResponsesRequest[] = [];
  const server = await listen(async (request, response) => {
    const bytes = await bodyOf(request);
    response.setHeader("content-type", "application/json");
    if (!bytes || !request.url?.includes("responses")) {
      response.end(JSON.stringify({ data: [], models: [] }));
      return;
    }
    const body = JSON.parse(bytes);
    const input: ResponsesRequest["input"] = body.input;
    const system = input
      .filter((item) => item.role === "developer")
      .map((item) => JSON.stringify(item))
      .join("\n");
    const outputs = input
      .filter((item) => item.type === "custom_tool_call_output")
      .flatMap((item) => (item.output as { text?: string }[]).map((part) => part.text ?? ""));
    const seen: ResponsesRequest = { system, outputs, input };
    requests.push(seen);
    const reply = script(seen);
    response.setHeader("content-type", "text/event-stream");
    const event = (type: string, data: object) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const resp = {
      id: `resp_${randomUUID()}`,
      object: "response",
      status: "in_progress",
      model: body.model,
      output: [],
    };
    event("response.created", { response: resp });
    let done: object;
    if ("exec" in reply) {
      const item = {
        id: "ctc_1",
        type: "custom_tool_call",
        status: "in_progress",
        call_id: `call_${randomUUID()}`,
        name: "exec",
        input: "",
      };
      event("response.output_item.added", { output_index: 0, item });
      event("response.custom_tool_call_input.delta", {
        output_index: 0,
        item_id: item.id,
        delta: reply.exec,
      });
      done = { ...item, status: "completed", input: reply.exec };
    } else if ("text" in reply) {
      const item = { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] };
      event("response.output_item.added", { output_index: 0, item });
      event("response.content_part.added", {
        output_index: 0,
        item_id: item.id,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      });
      event("response.output_text.delta", {
        output_index: 0,
        item_id: item.id,
        content_index: 0,
        delta: reply.text,
      });
      event("response.output_text.done", {
        output_index: 0,
        item_id: item.id,
        content_index: 0,
        text: reply.text,
      });
      done = {
        ...item,
        status: "completed",
        content: [{ type: "output_text", text: reply.text, annotations: [] }],
      };
    } else throw new Error("Responses loopback has no named tool call");
    event("response.output_item.done", { output_index: 0, item: done });
    event("response.completed", {
      response: {
        ...resp,
        status: "completed",
        output: [done],
        usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
      },
    });
    response.end();
  });
  return { ...server, requests };
}

/** The tool_use blocks the model already issued, in order, with their results when present. */
export function toolHistory(messages: AnthropicRequest["messages"]) {
  const uses: { id: string; name: string; input: unknown; result?: string }[] = [];
  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const block of message.content) {
      if (block.type === "tool_use")
        uses.push({ id: block.id ?? "", name: block.name ?? "", input: block.input });
      if (block.type === "tool_result") {
        const use = uses.find((u) => u.id === block.tool_use_id);
        if (use)
          use.result =
            typeof block.content === "string"
              ? block.content
              : (block.content as Block[]).map((part) => part.text ?? "").join("");
      }
    }
  }
  return uses;
}
