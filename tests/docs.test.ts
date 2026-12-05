import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const projectRoot = resolve(import.meta.dirname, "..");

/** Markdown lines outside fenced code blocks. */
function prose(markdown: string) {
  let fenced = false;
  return markdown.split("\n").filter((line) => {
    if (line.startsWith("```")) fenced = !fenced;
    return !fenced;
  });
}

/** Heading anchors as GitHub renders them: lower case, punctuation dropped, repeats numbered. */
function anchors(markdown: string) {
  const seen = new Map<string, number>();
  for (const line of prose(markdown)) {
    const heading = /^#{1,6}\s+(.+)$/.exec(line)?.[1];
    if (!heading) continue;
    const slug = heading
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const repeat = (seen.get(slug) ?? -1) + 1;
    seen.set(slug, repeat);
    if (repeat) seen.set(`${slug}-${repeat}`, 0);
  }
  return new Set(seen.keys());
}

test("links in the user docs, skill references and role texts reach an existing file and heading", async () => {
  const room = (await readdir(join(projectRoot, "room"), { recursive: true }))
    .filter((path) => path.endsWith(".md"))
    .map((path) => join("room", path));
  const docs = (await readdir(join(projectRoot, "docs")))
    .filter((path) => path.endsWith(".md"))
    .map((path) => join("docs", path));
  const skillRefs = [
    ".agents/skills/verify-alliance/SKILL.md",
    ".agents/skills/verify-alliance/references/features.md",
  ];
  const broken: string[] = [];
  for (const file of ["README.md", ...docs, ...room, ...skillRefs]) {
    const source = join(projectRoot, file);
    for (const line of prose(await readFile(source, "utf8")))
      for (const [, link] of line.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^[a-z]+:/.test(link)) continue;
        const [path, anchor] = link.split("#");
        const target = path ? resolve(dirname(source), path) : source;
        if (!(await stat(target).catch(() => null))) broken.push(`${file}: ${link} (no such file)`);
        else if (anchor && target.endsWith(".md") && !anchors(await readFile(target, "utf8")).has(anchor))
          broken.push(`${file}: ${link} (no such heading)`);
      }
  }
  assert.deepEqual(broken, []);
});

test("operations and quickstart headings carry no historical release-note tags and preserve Store level", async () => {
  const ops = await readFile(join(projectRoot, "docs", "operations.md"), "utf8");
  const quick = await readFile(join(projectRoot, "docs", "quickstart.vi.md"), "utf8");
  for (const [name, content] of [
    ["docs/operations.md", ops],
    ["docs/quickstart.vi.md", quick],
  ] as const) {
    for (const line of prose(content)) {
      if (!/^#{1,6}\s+/.test(line)) continue;
      assert.doesNotMatch(
        line,
        /\(0\.\d+\.\d+|từ 0\.\d+\.\d+|Paseo 0\.15\b/,
        `${name} heading carries stale release-note tag: ${line}`,
      );
    }
  }
  assert.match(ops, /^#### Store level:/m, "server/store-compat.mjs references 'Store level'");
});

test("user docs and verification map do not instruct invoking removed v0.3 CLI commands or scripts", async () => {
  const files = [
    "README.md",
    "docs/operations.md",
    "docs/quickstart.vi.md",
    ".agents/skills/verify-alliance/references/features.md",
  ];
  const removedInvocations = [
    /\balliance-work\s+(?:autonomy|heartbeat|wakeups|wait|jobs|maintenance|usage|metrics)\b/,
    /\balliance-work\s+members\s+keep\b/,
    /\balliance-work\s+skills\s+add\b/,
    /\bscripts\/(?:fleet-canary|acceptance-autonomy|acceptance-skill-toggles)\.mjs\b/,
  ];
  const violations: string[] = [];
  for (const file of files) {
    const content = await readFile(join(projectRoot, file), "utf8");
    for (const pattern of removedInvocations) {
      const match = pattern.exec(content);
      if (match) violations.push(`${file}: stale invocation "${match[0]}"`);
    }
  }
  assert.deepEqual(violations, []);
});

test("user docs and verification map document Director/Lead hierarchy, reports path, legacy hq compat, and Radar Conditional Hard Gate", async () => {
  const [readme, ops, quick, features] = await Promise.all([
    readFile(join(projectRoot, "README.md"), "utf8"),
    readFile(join(projectRoot, "docs", "operations.md"), "utf8"),
    readFile(join(projectRoot, "docs", "quickstart.vi.md"), "utf8"),
    readFile(join(projectRoot, ".agents/skills/verify-alliance/references/features.md"), "utf8"),
  ]);
  for (const [name, content] of [
    ["README.md", readme],
    ["docs/operations.md", ops],
    ["docs/quickstart.vi.md", quick],
    [".agents/skills/verify-alliance/references/features.md", features],
  ] as const) {
    assert.match(content, /\bDirector\b/, `${name} must document Director root coordinator`);
    assert.match(content, /\bhq\b/i, `${name} must retain legacy hq compatibility note`);
    assert.match(content, /radar\/events\.jsonl/, `${name} must document Radar JSONL ledger path`);
    assert.match(content, /reports\//, `${name} must document dedicated reports directory`);
    assert.match(
      content,
      /Conditional Hard Gate|radarWarnings/,
      `${name} must document Radar Conditional Hard Gate`,
    );
    assert.match(content, /--override-radar/, `${name} must document --override-radar`);
    assert.match(
      content,
      /Objective\s*\/\s*Behavior Scope/i,
      `${name} must document Objective / Behavior Scope dispatch contract`,
    );
    assert.match(
      content,
      /Files you own.*must not touch/i,
      `${name} must document prohibition on file-fencing path lists`,
    );
    assert.match(
      content,
      /Review\s*\/\s*Accept Gate/i,
      `${name} must document Radar at the Review / Accept Gate`,
    );
    assert.match(
      content,
      /Observer\s*\/\s*Judge/i,
      `${name} must document Radar as Observer / Judge (not an upfront constraint wall)`,
    );
  }
  assert.match(ops, /^### Plugin Radar engine and Conditional Hard Gate$/m);
  assert.match(ops, /^### Human Communication Contract and report directory$/m);
});
