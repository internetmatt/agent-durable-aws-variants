import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  loadPrivatePatterns,
  scanBranch,
  scanCommitMessage,
  scanFilename,
  scanLines,
  scanPrMeta,
} from "./check-public-hygiene.mjs";

const SYNTH_PRIVATE_RULE = {
  name: "private:synth-project",
  re: new RegExp("secret" + "codename", "i"),
};

describe("check-public-hygiene", () => {
  it("flags RFC1918 and CGNAT IPv4s while allowing loopback and RFC 5737 docs IPs", () => {
    const rfc1918 = ["10", "0", "0", "42"].join(".");
    const cgnat = ["100", "64", "1", "9"].join(".");
    const docIp = ["192", "0", "2", "15"].join(".");
    const docIp2 = ["198", "51", "100", "7"].join(".");
    const docIp3 = ["203", "0", "113", "9"].join(".");

    assert.ok(scanLines(`host=${rfc1918}`, "a.ts").some((f) => f.includes("lan-ip-rfc1918")));
    assert.ok(scanLines(`host=${cgnat}`, "a.ts").some((f) => f.includes("tailscale-cgnat-ip")));
    assert.deepEqual(scanLines(`http://127.0.0.1:4899 ${docIp} ${docIp2} ${docIp3}`, "a.ts"), []);
  });

  it("flags stray lock files, local paths, and private rules in filenames and directories", () => {
    assert.ok(scanFilename("nested/unused.lock").some((f) => f.includes("stray-lock-file")));
    const leakedDir = `docs/runbooks/${"secret" + "codename"}-guide.md`;
    assert.ok(scanFilename(leakedDir, [SYNTH_PRIVATE_RULE]).some((f) => f.includes("filename:private:synth-project")));
    assert.deepEqual(scanFilename("docs/runbooks/sandbox-guide.md", [SYNTH_PRIVATE_RULE]), []);
  });

  it("flags IPv4-like sequences and private rules in branch names", () => {
    const badBranch = `fix/${["10", "0", "0", "5"].join("-")}-route`;
    assert.ok(scanBranch(badBranch).some((f) => f.includes("ipv4-like")));
    const privateBranch = `feat/${"secret" + "codename"}-connector`;
    assert.ok(scanBranch(privateBranch, [SYNTH_PRIVATE_RULE]).some((f) => f.includes("private:synth-project")));
    assert.deepEqual(scanBranch("feat/sandbox-connector", [SYNTH_PRIVATE_RULE]), []);
  });

  it("flags non-loopback IPs, local paths, and private rules in commit messages and PR metadata", () => {
    const publicIp = ["198", "18", "0", "5"].join(".");
    const fakePath = "/Us" + "ers/alice/repo";
    const badMsg = `fix: point to ${publicIp}\n\n# ignored comment\nsee ${fakePath}`;
    const msgFindings = scanCommitMessage(badMsg, [SYNTH_PRIVATE_RULE]);
    assert.ok(msgFindings.some((f) => f.includes("disallowed-ipv4")));
    assert.ok(msgFindings.some((f) => f.includes("local-home-path")));

    const badPr = scanPrMeta(
      {
        branch: "feat/clean-branch",
        title: `wire ${"secret" + "codename"} webhook`,
        body: `Details for ${fakePath}`,
      },
      [SYNTH_PRIVATE_RULE],
    );
    assert.ok(badPr.some((f) => f.includes("pr-title") && f.includes("private:synth-project")));
    assert.ok(badPr.some((f) => f.includes("pr-body") && f.includes("local-home-path")));

    const cleanPr = scanPrMeta(
      {
        branch: "feat/sandbox-webhook",
        title: "wire sandbox webhook",
        body: "Uses example-org/sandbox-exhibit and 192.0.2.10.",
      },
      [SYNTH_PRIVATE_RULE],
    );
    assert.deepEqual(cleanPr, []);
  });

  it("fails closed locally when private-patterns file is missing or too permissive, and allows --ci fallback", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-test-"));
    try {
      const missingFile = path.join(tmpDir, "missing.json");
      assert.throws(() => loadPrivatePatterns({ env: { PUBLIC_HYGIENE_PRIVATE_PATTERNS: missingFile }, ci: false }));
      assert.deepEqual(loadPrivatePatterns({ env: { PUBLIC_HYGIENE_PRIVATE_PATTERNS: missingFile }, ci: true }), []);

      const looseFile = path.join(tmpDir, "loose.json");
      fs.writeFileSync(looseFile, JSON.stringify({ patterns: [{ name: "r1", source: "foo", flags: "i" }] }));
      fs.chmodSync(looseFile, 0o644);
      assert.throws(() => loadPrivatePatterns({ env: { PUBLIC_HYGIENE_PRIVATE_PATTERNS: looseFile }, ci: false }));

      fs.chmodSync(looseFile, 0o600);
      const loaded = loadPrivatePatterns({ env: { PUBLIC_HYGIENE_PRIVATE_PATTERNS: looseFile }, ci: false });
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].name, "private:r1");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
