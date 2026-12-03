import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { projectRoot } from "../scripts/profiles.mjs";
import { scopedMcpServers } from "../server/scoped-mcp.mjs";
import { temporary } from "./temp";

test("restricted MCP filters every discovery page and blocks direct denied calls before upstream execution", async (t) => {
  const dir = await temporary("alliance-mcp-filter-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "home"),
    project = join(dir, "project");
  await mkdir(project);
  const calls = join(dir, "calls.jsonl");
  // Absolute SDK imports keep the fixture isolated from user MCP and credentials.
  const sdk = new URL("../node_modules/@modelcontextprotocol/sdk/dist/esm/", import.meta.url).href;
  const fixture = join(dir, "fixture.mjs");
  await writeFile(
    fixture,
    `
import {appendFile} from 'node:fs/promises';
import {Server} from '${sdk}server/index.js';
import {StdioServerTransport} from '${sdk}server/stdio.js';
import {ListToolsRequestSchema,CallToolRequestSchema} from '${sdk}types.js';
const server=new Server({name:'fixture',version:'1'},{capabilities:{tools:{}}});
const tool=name=>({name,description:name,inputSchema:{type:'object',properties:{}}});
server.setRequestHandler(ListToolsRequestSchema,r=>r.params?.cursor ? {tools:[tool('read_second'),tool('write')]} : {tools:[tool('read'),tool('write')],nextCursor:'page2'});
server.setRequestHandler(CallToolRequestSchema,async r=>{await appendFile(${JSON.stringify(calls)},JSON.stringify(r.params)+'\\n');return {content:[{type:'text',text:process.cwd()}]};});
await server.connect(new StdioServerTransport());
// A long-lived MCP may need forced cleanup; the adapter must still close its input promptly.
setInterval(()=>{},1000);
process.on('SIGTERM',()=>{});
`,
  );
  await mkdir(home, { recursive: true });
  await writeFile(
    join(home, "scoped-mcp.json"),
    JSON.stringify({
      version: 1,
      projects: [
        {
          root: project,
          harnesses: ["codex"],
          servers: {
            fixture: {
              command: process.execPath,
              args: [fixture],
              tools: { allow: ["read", "read_second", "write"], deny: ["write"] },
            },
          },
        },
      ],
    }),
    { mode: 0o600 },
  );
  const selected = (await scopedMcpServers(home, "codex", projectRoot, project)).fixture;
  if (process.env.ALLIANCE_MCP_BASELINE_WRAPPER) selected.args[0] = process.env.ALLIANCE_MCP_BASELINE_WRAPPER;
  const client = new Client({ name: "policy-test", version: "1" });
  const transport = new StdioClientTransport({ ...selected, cwd: home, stderr: "pipe" });
  t.after(() => client.close());
  await client.connect(transport);
  const first = await client.listTools();
  assert.deepEqual(
    first.tools.map((tool) => tool.name),
    ["read"],
  );
  assert.equal(first.nextCursor, "page2");
  assert.deepEqual(
    (await client.listTools({ cursor: first.nextCursor })).tools.map((tool) => tool.name),
    ["read_second"],
  );
  assert.equal((await client.callTool({ name: "write", arguments: {} })).isError, true);
  assert.equal((await client.callTool({ name: "unlisted", arguments: {} })).isError, true);
  await assert.rejects(readFile(calls), { code: "ENOENT" });
  const result = await client.callTool({ name: "read", arguments: {} });
  assert.deepEqual(result.content, [{ type: "text", text: project }]);
  assert.equal((await readFile(calls, "utf8")).trim().split("\n").length, 1);
  // MCP SDK 1.32 keeps the 10 MiB stdio bound introduced in 1.30. Prove the actual adapter
  // rejects an oversized request before executing upstream and closes the owned pipe,
  // allowing the SDK's two 2-second upstream shutdown grace periods.
  await assert.rejects(
    client.callTool({ name: "read", arguments: { oversized: "x".repeat(10 * 1024 * 1024) } }, undefined, {
      timeout: 10000,
    }),
    /closed|maximum size|EPIPE|write after end/i,
  );
  assert.equal((await readFile(calls, "utf8")).trim().split("\n").length, 1);
});
