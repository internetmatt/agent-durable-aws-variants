#!/usr/bin/env node
/**
 * Fail-closed public-repository hygiene scanner.
 * Contains ONLY generic security/PII rules; personal deny-list patterns are
 * loaded dynamically from $PUBLIC_HYGIENE_PRIVATE_PATTERNS,
 * $PI_HYGIENE_PRIVATE_PATTERNS, or ~/.config/hygiene/private-patterns.json.
 *
 * Never prints matched private/secret text — findings report only location and rule name.
 *
 * Modes:
 *   --tree [dir]                         Scan tracked filenames and contents (default mode)
 *   --staged [dir]                       Scan current branch, staged filenames, and staged added lines
 *   --branch <name>                      Scan a branch name
 *   --commit-msg <file>                  Scan commit message (ignoring # comment lines)
 *   --range <base..head> [--cwd <dir>]   Scan commit messages, filenames, and added lines in range
 *   --pr-meta --branch <b> --title <t> [--body-file <f> | --body <text>]
 *                                        Scan PR metadata before opening or updating a PR
 *
 * Flags:
 *   --ci                                 Allow missing private-patterns file (CI generic-only mode)
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const STRAY_FILENAMES = new Set(["unused.lock"]);
const SKIP_LOCKFILES = new Set(["pnpm-lock.yaml", "package-lock.json", "yarn.lock"]);

const IPV4_RE = /(?<![0-9.])([0-9]{1,3}\.){3}[0-9]{1,3}(?![0-9.])/g;
const BRANCH_IPV4_RE = /(?<![0-9])([0-9]{1,3}[-.]){3}[0-9]{1,3}(?![0-9])/;

const LINE_RULES = [
  {
    name: "local-home-path",
    re: new RegExp("(?:" + "/Us" + "ers/|" + "/ho" + "me/|C:\\\\" + "Us" + "ers\\\\|" + "/Vol" + "umes/)[A-Za-z0-9._-]+"),
  },
  { name: "private-auth-file", re: /\b(auth\.json|mcp-auth\.json)\b/ },
  { name: "unsafe-permission-flag", re: new RegExp("--dangerously" + "-skip-permissions") },
  { name: "shell-cat-interpolation", re: new RegExp("!cat\\s+\\$\\{JSON" + "\\.stringify\\(") },
  {
    name: "credential-prefix",
    re: new RegExp(
      "\\b(" +
        "ghp" + "_[A-Za-z0-9_]{20,}|" +
        "gho" + "_[A-Za-z0-9_]{20,}|" +
        "github_pat" + "_[A-Za-z0-9_]{20,}|" +
        "sk-proj" + "-[A-Za-z0-9_-]{20,}|" +
        "sk-ant" + "-[A-Za-z0-9_-]{20,}|" +
        "AIza" + "[0-9A-Za-z_-]{20,}|" +
        "AKIA" + "[0-9A-Z]{16}|" +
        "xox" + "[abposr]-[A-Za-z0-9-]{20,}" +
        ")\\b",
    ),
  },
  { name: "private-key-header", re: new RegExp("-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE " + "KEY-----") },
];

function isValidIpv4(ip) {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
}

function isAllowedIpv4(ip) {
  if (ip === "127.0.0.1" || ip === "0.0.0.0") return true;
  const [a, b, c] = ip.split(".").map(Number);
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function classifyDisallowedIpv4(ip) {
  if (!isValidIpv4(ip) || isAllowedIpv4(ip)) return null;
  const [a, b] = ip.split(".").map(Number);
  if (a === 10) return "lan-ip-rfc1918";
  if (a === 192 && b === 168) return "lan-ip-rfc1918";
  if (a === 172 && b >= 16 && b <= 31) return "lan-ip-rfc1918";
  if (a === 100 && b >= 64 && b <= 127) return "tailscale-cgnat-ip";
  return null;
}

function isDisallowedNonLoopbackIp(ip) {
  return isValidIpv4(ip) && !isAllowedIpv4(ip);
}

export function resolvePrivatePatternsPath(env = process.env) {
  return (
    env.PUBLIC_HYGIENE_PRIVATE_PATTERNS ||
    env.PI_HYGIENE_PRIVATE_PATTERNS ||
    path.join(os.homedir(), ".config", "hygiene", "private-patterns.json")
  );
}

export function loadPrivatePatterns({ env = process.env, ci = false } = {}) {
  const allowCiFallback = ci || env.CI === "true";
  const file = resolvePrivatePatternsPath(env);
  if (!fs.existsSync(file)) {
    if (allowCiFallback) return [];
    throw new Error(`private-patterns file missing (fail-closed): ${file}`);
  }
  const lst = fs.lstatSync(file);
  if (!lst.isFile()) {
    throw new Error(`private-patterns path is not a regular file (fail-closed): ${file}`);
  }
  if ((lst.mode & 0o077) !== 0) {
    throw new Error(`private-patterns file permissions must be 0600 or stricter (got 0${(lst.mode & 0o777).toString(8)}): ${file}`);
  }
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  const list = Array.isArray(parsed?.patterns) ? parsed.patterns : [];
  const rules = list
    .filter((item) => typeof item?.name === "string" && item.name.length > 0 && typeof item?.source === "string" && item.source.length > 0)
    .map((item) => ({
      name: `private:${item.name}`,
      re: new RegExp(item.source, typeof item.flags === "string" ? item.flags : ""),
    }));
  if (rules.length === 0 && !allowCiFallback) {
    throw new Error(`private-patterns file loaded 0 rules (fail-closed): ${file}`);
  }
  return rules;
}

export function scanLines(text, label, extraRules = [], { allowAllNonPrivateIpv4 = true } = {}) {
  const findings = [];
  const rules = [...LINE_RULES, ...extraRules];
  const lines = String(text ?? "").split(/\r?\n/);
  lines.forEach((line, index) => {
    const loc = `${label}:${index + 1}`;
    const ips = line.match(IPV4_RE) ?? [];
    for (const ip of ips) {
      const ruleName = allowAllNonPrivateIpv4
        ? classifyDisallowedIpv4(ip)
        : isDisallowedNonLoopbackIp(ip)
          ? "disallowed-ipv4"
          : null;
      if (ruleName) findings.push(`${loc} [${ruleName}]`);
    }
    for (const rule of rules) {
      if (rule.re.test(line)) findings.push(`${loc} [${rule.name}]`);
    }
  });
  return findings;
}

export function scanFilename(relPath, extraRules = []) {
  const findings = [];
  const base = path.basename(relPath);
  if (STRAY_FILENAMES.has(base)) findings.push(`${relPath} [stray-lock-file]`);
  for (const rule of [...LINE_RULES, ...extraRules]) {
    if (rule.re.test(relPath)) findings.push(`${relPath} [filename:${rule.name}]`);
  }
  return findings;
}

export function scanBranch(branch, extraRules = []) {
  const value = String(branch ?? "").trim();
  if (!value) return [];
  const findings = [];
  if (BRANCH_IPV4_RE.test(value)) findings.push(`branch:${value} [ipv4-like]`);
  for (const rule of [...LINE_RULES, ...extraRules]) {
    if (rule.re.test(value)) findings.push(`branch [rule:${rule.name}]`);
  }
  return findings;
}

export function scanCommitMessage(message, extraRules = [], label = "commit-msg") {
  const activeLines = String(message ?? "")
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  return scanLines(activeLines, label, extraRules, { allowAllNonPrivateIpv4: false });
}

export function scanPrMeta({ branch = "", title = "", body = "" }, extraRules = []) {
  const findings = [];
  if (branch) findings.push(...scanBranch(branch, extraRules));
  if (title) findings.push(...scanLines(title, "pr-title", extraRules, { allowAllNonPrivateIpv4: false }));
  if (body) findings.push(...scanLines(body, "pr-body", extraRules, { allowAllNonPrivateIpv4: false }));
  return findings;
}

function scanUnifiedDiff(diffText, label, extraRules = []) {
  const findings = [];
  let currentFile = label;
  let lineNum = 0;
  for (const rawLine of String(diffText ?? "").split(/\r?\n/)) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = rawLine.slice(6);
      findings.push(...scanFilename(currentFile, extraRules));
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const m = /\+(\d+)/.exec(rawLine);
      lineNum = m ? Number(m[1]) - 1 : 0;
      continue;
    }
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      lineNum += 1;
      const lineFindings = scanLines(rawLine.slice(1), currentFile, extraRules).map((f) =>
        f.replace(`${currentFile}:1 `, `${currentFile}:${lineNum} `),
      );
      findings.push(...lineFindings);
    }
  }
  return findings;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function isProbablyBinary(buf) {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function scanTree(cwd, extraRules) {
  const findings = [];
  const files = git(["ls-files"], cwd)
    .split(/\r?\n/)
    .filter(Boolean);
  let scanned = 0;
  for (const relPath of files) {
    if (SKIP_LOCKFILES.has(path.basename(relPath))) continue;
    const full = path.join(cwd, relPath);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    scanned += 1;
    findings.push(...scanFilename(relPath, extraRules));
    const buf = fs.readFileSync(full);
    if (isProbablyBinary(buf)) continue;
    findings.push(...scanLines(buf.toString("utf8"), relPath, extraRules));
  }
  return { findings, summary: `${scanned} tracked file(s)` };
}

function scanStaged(cwd, extraRules) {
  const findings = [];
  let branch = "";
  try {
    branch = git(["symbolic-ref", "--short", "HEAD"], cwd).trim();
  } catch {
    branch = "";
  }
  if (branch) findings.push(...scanBranch(branch, extraRules));
  const stagedFiles = git(["diff", "--cached", "--name-only", "--diff-filter=ACMR"], cwd)
    .split(/\r?\n/)
    .filter(Boolean);
  for (const file of stagedFiles) findings.push(...scanFilename(file, extraRules));
  const diff = git(["diff", "--cached", "-U0", "--diff-filter=ACMR"], cwd);
  findings.push(...scanUnifiedDiff(diff, "staged", extraRules));
  return { findings, summary: `${branch ? `branch ${branch}, ` : ""}${stagedFiles.length} staged file(s)` };
}

function scanRange(range, cwd, extraRules) {
  const findings = [];
  const commits = git(["rev-list", range], cwd)
    .split(/\r?\n/)
    .filter(Boolean);
  for (const sha of commits) {
    const short = sha.slice(0, 9);
    const msg = git(["show", "-s", "--format=%s%n%b", sha], cwd);
    findings.push(...scanCommitMessage(msg, extraRules, `commit:${short}`));
    const files = git(["diff-tree", "--no-commit-id", "--name-only", "--diff-filter=ACMR", "-r", sha], cwd)
      .split(/\r?\n/)
      .filter(Boolean);
    for (const f of files) {
      for (const hit of scanFilename(f, extraRules)) {
        findings.push(`commit:${short}:${hit}`);
      }
    }
    const diff = git(["show", "--format=", "-U0", "--diff-filter=ACMR", sha], cwd);
    findings.push(...scanUnifiedDiff(diff, `commit:${short}`, extraRules));
  }
  return { findings, summary: `${commits.length} commit(s) in ${range}` };
}

function parseArgs(argv) {
  const opts = { ci: false, mode: null, cwd: process.cwd(), branch: "", title: "", body: "", bodyFile: "", target: "" };
  const args = [...argv];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--ci") {
      opts.ci = true;
    } else if (a === "--tree") {
      opts.mode = "tree";
      if (args[i + 1] && !args[i + 1].startsWith("--")) opts.cwd = path.resolve(args[(i += 1)]);
    } else if (a === "--staged") {
      opts.mode = "staged";
      if (args[i + 1] && !args[i + 1].startsWith("--")) opts.cwd = path.resolve(args[(i += 1)]);
    } else if (a === "--branch") {
      if (opts.mode !== "pr-meta") opts.mode = "branch";
      opts.branch = args[(i += 1)] ?? "";
    } else if (a === "--commit-msg") {
      opts.mode = "commit-msg";
      opts.target = args[(i += 1)] ?? "";
    } else if (a === "--range") {
      opts.mode = "range";
      opts.target = args[(i += 1)] ?? "";
    } else if (a === "--cwd") {
      opts.cwd = path.resolve(args[(i += 1)] ?? ".");
    } else if (a === "--pr-meta") {
      opts.mode = "pr-meta";
    } else if (a === "--title") {
      opts.title = args[(i += 1)] ?? "";
    } else if (a === "--body") {
      opts.body = args[(i += 1)] ?? "";
    } else if (a === "--body-file") {
      opts.bodyFile = args[(i += 1)] ?? "";
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (!opts.mode) opts.mode = "tree";
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const extraRules = loadPrivatePatterns({ ci: opts.ci });
  let result;

  if (opts.mode === "tree") {
    result = scanTree(opts.cwd, extraRules);
  } else if (opts.mode === "staged") {
    result = scanStaged(opts.cwd, extraRules);
  } else if (opts.mode === "branch") {
    if (!opts.branch) throw new Error("--branch requires a branch name");
    result = { findings: scanBranch(opts.branch, extraRules), summary: "branch name" };
  } else if (opts.mode === "commit-msg") {
    if (!opts.target) throw new Error("--commit-msg requires a file path");
    const content = fs.readFileSync(opts.target, "utf8");
    result = { findings: scanCommitMessage(content, extraRules), summary: "commit message" };
  } else if (opts.mode === "range") {
    if (!opts.target) throw new Error("--range requires <base..head>");
    result = scanRange(opts.target, opts.cwd, extraRules);
  } else if (opts.mode === "pr-meta") {
    const body = opts.bodyFile ? fs.readFileSync(opts.bodyFile, "utf8") : opts.body;
    result = {
      findings: scanPrMeta({ branch: opts.branch, title: opts.title, body }, extraRules),
      summary: "PR metadata",
    };
  } else {
    throw new Error(`unsupported mode: ${opts.mode}`);
  }

  if (result.findings.length > 0) {
    console.error(`public-hygiene: FAILED (${result.findings.length} finding(s) across ${result.summary})`);
    for (const item of result.findings) console.error(`  ${item}`);
    process.exit(1);
  }

  console.log(`public-hygiene: OK (${result.summary} scanned, ${extraRules.length} private rule(s), 0 findings)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`public-hygiene: ERROR ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
