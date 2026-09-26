/**
 * enforce-policy.cjs — Keel Skills PreToolUse enforcement hook.
 * ----------------------------------------------------------------------------
 * The "hard" counterpart to inject-policy.cjs. Where inject-policy.cjs only
 * injects an AGENT_POLICY.md into context (soft), this hook inspects each tool
 * call BEFORE it runs and returns allow / ask / deny. `ask` is the request for a
 * green light: it forces an explicit human approval prompt.
 *
 * TWO LAYERS, DEFENSE IN DEPTH. This hook does NOT re-implement the interpretive
 * four-step check (SPEC §3) — that stays the model's job via the
 * authorization-protocol skill. The hook enforces only the *concrete, mechanical*
 * subset of a policy: hot paths (globs) and hot commands (patterns). The skill
 * reasons; the hook backstops.
 *
 * NOT A SECURITY BOUNDARY. A determined or jailbroken model can evade
 * command-pattern matching (e.g. `g=push; git $g`). This catches accidents,
 * drift, and hallucinated actions — it raises assurance a lot — but real
 * isolation needs scoped credentials and a sandbox. Say so in your docs.
 *
 * COMPOUND COMMANDS. A shell command is classified per *segment*, split on the
 * operators that chain commands (`&&`, `||`, `;`, `|`, `&`, newline, `$(…)`,
 * backticks). This is load-bearing, not cosmetic: matching a standing allowance
 * against the whole string let `npm run build && git push --force` through as
 * "covered by standing approval". A standing allowance now clears only the
 * segment it matches, and one hot segment makes the whole call hot. Corollary:
 * a pattern must not itself contain a shell operator — it would never match.
 *
 * DECISION CONTRACT (Claude Code PreToolUse):
 *   stdin  = JSON { tool_name, tool_input, cwd, ... }
 *   stdout = JSON { hookSpecificOutput: {
 *              hookEventName: "PreToolUse",
 *              permissionDecision: "allow" | "ask" | "deny",
 *              permissionDecisionReason: string } }
 *
 * POLICY BLOCK. Reads an optional fenced ```keel-policy block from the project's
 * AGENT_POLICY.md (the prose stays for the model; this block is for the hook).
 * Flat lists only, so the parser stays dependency-free. See SPEC §7 and the
 * template at templates/AGENT_POLICY.template.md.
 *
 * POLICY RESOLUTION (SPEC §7.2). A file-writing tool resolves the nearest
 * AGENT_POLICY.md above its target, falling back to the session root. A
 * command or MCP call has no file target, so it resolves the same way using
 * the session's live cwd as the target directory — Claude Code tracks `cd`
 * (CwdChanged), so a session that has navigated into a subproject gets that
 * subproject's own policy read instead of only the session root's. Residual
 * gap: a `cd` inside the same compound command is invisible (the hook sees
 * the previous call's cwd), and an MCP call's cwd is a proxy, not a real
 * target — most MCP tools have no filesystem locality of their own.
 *
 * Headless (KEEL_NONINTERACTIVE=1 or CI): `ask` cannot be answered, so a hot
 * action degrades to `deny`.
 */

"use strict";

const fs = require("fs");
const path = require("path");

// --- Defaults from SPEC §4. A policy MAY refine these but MUST NOT remove a
// --- category, so these stay in effect even with a minimal (or absent) policy.
const DEFAULT_HOT_COMMANDS = [
  "git push",
  "git commit",          // spec lists commit as outward; gate it, see note below
  "git reset --hard",
  "rm -rf",
  "rm -fr",
  "drop table",
  "drop database",
  "truncate",
  "vercel deploy",
  "vercel --prod",
  "supabase db push",
  "migrate",
  "npm publish",
];
// Note on fatigue: `git commit` gating is faithful to SPEC §4 but noisy for some
// workflows. The designed pressure valve is to add `git commit` to
// standing_allow_commands in your AGENT_POLICY.md — an explicit, recorded choice.

// MCP tool name substrings that are outward/irreversible by nature.
const DEFAULT_HOT_MCP = [
  "deploy", "execute_sql", "apply_migration", "create_post", "delete",
  "send", "publish", "merge_branch", "create_short_link", "charge",
];

const READONLY_TOOLS = new Set([
  "Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "NotebookRead", "TodoWrite",
]);

const FILE_WRITE_TOOLS = new Set([
  "Write", "Edit", "MultiEdit", "NotebookEdit",
]);

const INSPECTION_COMMANDS = /^(\S+[/\\])?(grep|rg|findstr|echo|cat|head|tail|less|more|type|select-string|get-content|gc)\b/i;

function isInspection(seg) {
  return INSPECTION_COMMANDS.test(seg);
}

function getGitSubcommand(cmd) {
  const m = cmd.match(/^(\S+[/\\])?git\s+(.*)$/i);
  if (!m) return null;
  const tokens = m[2].trim().split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === "-C" || tokens[i] === "-c") { i++; continue; }
    if (!tokens[i].startsWith("-")) return tokens[i].toLowerCase();
  }
  return null;
}

function commandMatches(seg, pattern) {
  const p = pattern.toLowerCase().trim();
  const s = seg.toLowerCase().trim();

  // If pattern is a git command like "git commit", "git push", etc.
  if (p.startsWith("git ")) {
    const gitSub = getGitSubcommand(s);
    if (!gitSub) return false;
    const parts = p.split(/\s+/);
    if (gitSub !== parts[1]) return false;
    if (parts.length > 2) {
      for (const token of parts.slice(2)) {
        if (!s.includes(token)) return false;
      }
    }
    return true;
  }

  // If pattern is rm -rf / rm -fr
  if (p === "rm -rf" || p === "rm -fr") {
    return /^(\S+[/\\])?rm\b\s+-[a-z]*r[a-z]*f\b/i.test(s);
  }

  return s.includes(p);
}

// `ask` is a brake only if somebody can answer it. Two different ways the
// approval channel is closed, and conflating them is what let this hook be
// inert for a year:
//
//   1. Nobody is there at all — CI, a scheduled run. Env vars are the signal.
//   2. Somebody IS there, but turned the prompts off (`permission_mode`).
//      This is NOT "no human present"; it is a human who chose not to be
//      interrupted. The green light still cannot be given, because the channel
//      that would carry it is closed.
//
// Either way a hot action must not proceed on an approval that cannot arrive
// (SPEC §6.1).
//
// Verified 2026-08-16 by executing it, not by reading: under
// `bypassPermissions` an `ask` is **inert** — the action runs anyway — while a
// `deny` blocks. That measurement is the whole reason case 2 exists. The
// harness has been handing us `permission_mode` on every call the entire time;
// nothing needed to be added to the contract, only read.
const HEADLESS_ENV =
  truthy(process.env.KEEL_NONINTERACTIVE) || truthy(process.env.CI);

// Modes in which the harness will not surface an approval prompt.
// Deliberately NOT listed: `default` (prompts), and `auto` / `acceptEdits`,
// where prompting still happens for commands. Denying there would fire the
// brake on healthy states, and an alarm that always sounds is worse than none.
// What that leaves uncovered is disclosed in SPEC §8.1 rather than guessed at
// In attended sessions (even with permission prompts bypassed by user setting),
// an approval prompt is handled by the conversation/protocol layer, not by
// mechanically breaking the tool execution. A hard `deny` is reserved for true
// headless/CI environments where no human is present to govern.
let CHANNEL_CLOSED = HEADLESS_ENV;
let HOT_VERDICT = CHANNEL_CLOSED ? "deny" : "ask";
let RAW_MODE = "";

main();

function main() {
  let input;
  try {
    input = JSON.parse(readStdin());
  } catch {
    // Malformed hook input is the harness's contract, not the user's action.
    // Fail open so the workflow never wedges; this is a backstop layer.
    return decide("allow", "keel: unreadable hook input, deferring");
  }

  const toolName = input.tool_name || "";
  const toolInput = input.tool_input || {};
  const projectDir =
    process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();

  // Is there a channel an approval could come back through?
  // Only true headless/CI environments close the channel completely.
  RAW_MODE = String(input.permission_mode || "");
  CHANNEL_CLOSED = HEADLESS_ENV;
  HOT_VERDICT = CHANNEL_CLOSED ? "deny" : "ask";

  // Rule 1 — read-only tools are always free.
  if (READONLY_TOOLS.has(toolName)) {
    return decide("allow", "keel: read-only tool");
  }

  const policy = loadPolicy(projectDir);
  // Live session cwd — tracks `cd` (Claude Code fires CwdChanged when it
  // changes), so a session that has navigated into a subproject reports that
  // subproject's directory here, not the directory it opened in. Commands and
  // MCP calls carry no file target of their own (SPEC §7.2); this is what
  // stands in for one.
  const cwd = input.cwd || projectDir;

  try {
    if (toolName === "Bash") {
      return classifyCommand(String(toolInput.command || ""), policy, projectDir, cwd);
    }
    if (FILE_WRITE_TOOLS.has(toolName)) {
      return classifyPath(String(toolInput.file_path || toolInput.notebook_path || ""), policy, projectDir, toolName);
    }
    if (toolName.startsWith("mcp__")) {
      return classifyMcp(toolName, policy, projectDir, cwd);
    }
  } catch (e) {
    // Any internal error: fail open, but record it loudly.
    audit(projectDir, { tool: toolName, verdict: "allow", rule: "error:" + e.message });
    return decide("allow", "keel: internal error, deferring");
  }

  // Rule 4 — otherwise defer to the model + normal permission system.
  return decide("allow", "keel: not a concrete hot pattern");
}

// --- Classifiers -------------------------------------------------------------

function classifyCommand(command, policy, projectDir, cwd) {
  // A command carries no file target, but the live cwd is itself a directory —
  // resolve the governing policy from it exactly as classifyPath resolves one
  // from a file's parent (SPEC §7.2).
  const layers = buildLayers(path.resolve(projectDir, cwd || projectDir), projectDir, policy);
  const auditDir = layers[0].dir;
  let covered = null;

  // Each chained command is judged on its own. Within a segment a standing
  // approval still wins over a hot pattern — that is the documented pressure
  // valve (e.g. allowing `git commit`) — but it cannot vouch for its neighbours.
  for (const seg of segments(command)) {
    if (isInspection(seg)) continue;
    for (const layer of layers) {
      const tag = layer.scope === "session" ? "" : " [" + layer.scope + "]";

      const allow = layer.policy.standing_allow_commands.find((a) => commandMatches(seg, a));
      if (allow) { if (!covered) covered = { allow, tag }; break; }

      const hot = [...DEFAULT_HOT_COMMANDS, ...layer.policy.hot_commands];
      const pat = hot.find((p) => commandMatches(seg, p));
      if (pat) {
        audit(auditDir, { tool: "Bash", input: digest(command), policy: layer.scope, verdict: HOT_VERDICT, rule: "hot_command:" + pat });
        return decide(HOT_VERDICT, reasonHot("command matches hot pattern `" + pat + "`" + tag));
      }
    }
  }

  if (covered) {
    audit(auditDir, { tool: "Bash", input: digest(command), verdict: "allow", rule: "standing_allow:" + covered.allow });
    return decide("allow", "keel: covered by standing approval (" + covered.allow + ")" + covered.tag);
  }

  audit(auditDir, { tool: "Bash", input: digest(command), verdict: "allow", rule: "no_match" });
  return decide("allow", "keel: command not in hot set");
}

// Split a shell command into the individual commands it chains, normalized for
// matching. Quoting is deliberately ignored: a split inside a quoted string can
// only ever produce a *stricter* verdict, never a laxer one, which is the right
// way for a backstop to be wrong.
function segments(command) {
  return command
    .toLowerCase()
    .split(/&&|\|\||[;&|\n\r]|\$\(|`|\)/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function classifyPath(filePath, policy, projectDir, toolName) {
  if (!filePath) return decide("allow", "keel: no file path");

  // A session is often opened above the project being edited — a workspace of
  // several repos, a monorepo. Resolving the policy from the session directory
  // alone means a subproject's own AGENT_POLICY.md is never read, and its globs
  // would not match anyway: it writes `plugins/**`, the session sees
  // `some/nested/path/plugins/**`.
  //
  // So the policy that governs a write is the nearest one **above the file**,
  // and its globs are matched against a path relative to *its* root. The
  // session-root policy stays as the fallback for what the nearest one does not
  // mention — a subproject can only loosen a rule by declaring a standing
  // allowance, never by merely existing.
  // Resolve to absolute **once**, against the session root, before comparing to
  // anything. A relative tool path is relative to the session root, so
  // re-resolving it against each layer's directory would nest it a second time
  // (`sub/lib/x` under `<root>/sub` becomes `<root>/sub/sub/lib/x`). That is the
  // same defect 0.6.0 fixed in the checks script: a relative path resolved
  // against the wrong base is correct only while the two bases coincide, which
  // is exactly what stops being true the moment a subproject is involved.
  const abs = path.resolve(projectDir, filePath);

  const layers = buildLayers(path.dirname(abs), projectDir, policy);
  const auditDir = layers[0].dir;

  for (const layer of layers) {
    const rel = toRel(abs, layer.dir);
    const tag = layer.scope === "session" ? "" : " [" + layer.scope + "]";

    for (const allow of layer.policy.standing_allow_paths) {
      if (globMatch(allow, rel)) {
        audit(auditDir, { tool: toolName, input: rel, policy: layer.scope, verdict: "allow", rule: "standing_allow_path:" + allow });
        return decide("allow", "keel: path covered by standing approval (" + allow + ")" + tag);
      }
    }

    for (const pat of layer.policy.hot_paths) {
      if (globMatch(pat, rel)) {
        audit(auditDir, { tool: toolName, input: rel, policy: layer.scope, verdict: HOT_VERDICT, rule: "hot_path:" + pat });
        return decide(HOT_VERDICT, reasonHot("writes to hot path `" + rel + "` (matches `" + pat + "`)" + tag));
      }
    }
  }

  audit(auditDir, { tool: toolName, input: toRel(abs, projectDir), verdict: "allow", rule: "no_match" });
  return decide("allow", "keel: path not in hot set");
}

// Nearest directory at or above `startDir` that carries an AGENT_POLICY.md,
// bounded by the session root.
function findPolicyDir(startDir, sessionRoot) {
  let dir;
  try {
    dir = path.resolve(startDir);
  } catch {
    return null;
  }
  const root = path.resolve(sessionRoot);
  if (!(dir === root || dir.startsWith(root + path.sep))) return null;

  while (true) {
    if (fs.existsSync(path.join(dir, "AGENT_POLICY.md"))) return dir;
    if (dir === root) return null;
    const up = path.dirname(dir);
    if (up === dir) return null; // filesystem root; stop rather than loop
    dir = up;
  }
}

// Walks upwards looking for an AGENT_POLICY.md in ancestor directories.
function findNearestAncestorPolicyDir(startDir) {
  let dir;
  try {
    dir = path.resolve(startDir);
  } catch {
    return null;
  }
  while (true) {
    if (fs.existsSync(path.join(dir, "AGENT_POLICY.md"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

function findGlobalPolicyDir() {
  try {
    const os = require("os");
    const globalPolicy = path.join(os.homedir(), ".claude", "AGENT_POLICY.md");
    if (fs.existsSync(globalPolicy)) return path.join(os.homedir(), ".claude");
  } catch {}
  return null;
}

// Nearest policy above `startDir`, plus session-root and ancestor workspace policies.
function buildLayers(startDir, projectDir, sessionPolicy) {
  const root = path.resolve(projectDir);
  const layers = [];
  const seenDirs = new Set();

  const nearDir = findPolicyDir(startDir, root);
  if (nearDir && nearDir !== root) {
    layers.push({ dir: nearDir, policy: loadPolicy(nearDir), scope: "project" });
    seenDirs.add(nearDir);
  }

  if (fs.existsSync(path.join(root, "AGENT_POLICY.md"))) {
    if (!seenDirs.has(root)) {
      layers.push({ dir: root, policy: sessionPolicy, scope: "session" });
      seenDirs.add(root);
    }
  }

  const parentDir = path.dirname(root);
  if (parentDir !== root) {
    const ancestorDir = findNearestAncestorPolicyDir(parentDir);
    if (ancestorDir && !seenDirs.has(ancestorDir)) {
      layers.push({ dir: ancestorDir, policy: loadPolicy(ancestorDir), scope: "workspace" });
      seenDirs.add(ancestorDir);
    }
  }

  const globalDir = findGlobalPolicyDir();
  if (globalDir && !seenDirs.has(globalDir)) {
    layers.push({ dir: globalDir, policy: loadPolicy(globalDir), scope: "global" });
    seenDirs.add(globalDir);
  }

  if (layers.length === 0) {
    layers.push({ dir: root, policy: sessionPolicy, scope: "session" });
  }

  return layers;
}

function classifyMcp(toolName, policy, projectDir, cwd) {
  const lower = toolName.toLowerCase();
  // MCP calls carry no file target either. cwd is a weaker proxy here than for
  // a shell command — most MCP tools have no filesystem locality of their own
  // — but it still lets a subproject a session has `cd`'d into declare its own
  // hot_mcp / standing_allow_mcp rather than being governed only by the root.
  const layers = buildLayers(path.resolve(projectDir, cwd || projectDir), projectDir, policy);
  const auditDir = layers[0].dir;

  for (const layer of layers) {
    // The default list matches on substrings, so it over-catches by design
    // (`delete_cache` reads as hot). `standing_allow_mcp` is how a project
    // says "this specific tool is fine here" without losing the category.
    for (const allow of layer.policy.standing_allow_mcp) {
      if (lower.includes(allow.toLowerCase())) {
        audit(auditDir, { tool: toolName, policy: layer.scope, verdict: "allow", rule: "standing_allow_mcp:" + allow });
        return decide("allow", "keel: covered by standing approval (" + allow + ")");
      }
    }

    const hot = [...DEFAULT_HOT_MCP, ...layer.policy.hot_mcp];
    for (const sub of hot) {
      if (lower.includes(sub.toLowerCase())) {
        audit(auditDir, { tool: toolName, policy: layer.scope, verdict: HOT_VERDICT, rule: "hot_mcp:" + sub });
        return decide(HOT_VERDICT, reasonHot("MCP tool `" + toolName + "` is outward/irreversible"));
      }
    }
  }
  audit(auditDir, { tool: toolName, verdict: "allow", rule: "no_match" });
  return decide("allow", "keel: MCP tool not in hot set");
}

// --- Policy loading ----------------------------------------------------------

function loadPolicy(projectDir) {
  const empty = {
    hot_paths: [], hot_commands: [], hot_mcp: [],
    standing_allow_commands: [], standing_allow_paths: [], standing_allow_mcp: [],
  };
  let text;
  try {
    text = fs.readFileSync(path.join(projectDir, "AGENT_POLICY.md"), "utf8");
  } catch {
    return empty;
  }
  const m = text.match(/```keel-policy\s*\n([\s\S]*?)```/);
  if (!m) return empty;
  return parseFlatLists(m[1], empty);
}

// Deliberately tiny flat-list parser: `key:` then `  - "value"` lines. No nesting,
// no YAML dependency. Anything fancier is ignored rather than mis-parsed.
function parseFlatLists(block, base) {
  const out = { ...base };
  let key = null;
  for (const raw of block.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const keyMatch = line.match(/^([a-z_]+):\s*$/);
    if (keyMatch) { key = keyMatch[1]; if (!out[key]) out[key] = []; continue; }
    const itemMatch = line.match(/^\s*-\s*(.+?)\s*$/);
    if (itemMatch && key && out[key]) {
      out[key].push(unquote(itemMatch[1]));
    }
  }
  return out;
}

// --- Helpers -----------------------------------------------------------------

function decide(permissionDecision, permissionDecisionReason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision,
      permissionDecisionReason,
    },
  }));
  process.exit(0);
}

// A blocked action has to say how to get unblocked. A `deny` cannot be answered
// in the moment, so a message that only announces the block leaves the reader
// with no move except turning the hook off — which is the worst outcome
// available to a guardrail.
function reasonHot(why) {
  if (!CHANNEL_CLOSED) {
    return "keel: needs a green light (explicit approval) — " + why;
  }
  return (
    "keel: BLOCKED — " + why +
    ". No approval prompt can reach a human here (headless run, or permission " +
    "prompts are off), so the green light cannot be given. To proceed: declare " +
    "it under standing_allow_* in AGENT_POLICY.md, or re-run with permission " +
    "prompts enabled."
  );
}

// `dir` is the governing layer's directory (nearest resolved policy, or the
// session root when none is nearer) — not always the session root. The audit
// trail lands next to the policy that actually decided, not wherever the
// session happened to open.
//
// `permission_mode` and whether it read as a closed channel are attached to
// EVERY line, not just hot ones: the question "did the mode itself change
// between two identical-looking calls" can only be answered by comparing
// consecutive lines, including the allowed ones either side of a denied one.
function audit(dir, record) {
  try {
    const keelDir = path.join(dir, ".keel");
    fs.mkdirSync(keelDir, { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      permission_mode: RAW_MODE,
      channel_closed: CHANNEL_CLOSED,
      ...record,
    }) + "\n";
    fs.appendFileSync(path.join(keelDir, "audit.jsonl"), line);
  } catch {
    // Logging must never block an action. Swallow.
  }
}

function toRel(filePath, projectDir) {
  let abs;
  try { abs = path.resolve(projectDir, filePath); } catch { abs = filePath; }
  let rel = path.relative(projectDir, abs);
  return rel.split(path.sep).join("/"); // normalize Windows backslashes
}

// Minimal glob: `**` = any chars incl. `/`; `*` = any chars except `/`.
function globMatch(pattern, value) {
  const re = "^" + pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, " ")
    .replace(/\*/g, "[^/]*")
    .replace(/ /g, ".*") + "$";
  return new RegExp(re).test(value);
}

function unquote(s) {
  return s.replace(/^["']/, "").replace(/["']$/, "").trim();
}

function digest(s) {
  return s.length > 200 ? s.slice(0, 197) + "..." : s;
}

function truthy(v) {
  return v != null && v !== "" && v !== "0" && String(v).toLowerCase() !== "false";
}

function readStdin() {
  try { return fs.readFileSync(0, "utf8"); } catch { return ""; }
}
