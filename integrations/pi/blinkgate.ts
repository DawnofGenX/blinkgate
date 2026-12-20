// BlinkGate — Pi extension.
//
// Gates risky `bash` commands behind a live double-blink approval from the
// BlinkGate overlay (https://github.com/Presage-Security/SmartSpectra based).
// Install: copy this file to ~/.pi/agent/extensions/blinkgate.ts and restart
// Pi (or /reload). Start BlinkGate first (`npm start` in the blinkgate dir).
//
// Fail-closed: if BlinkGate is not reachable, the risky command is blocked.
// Set BLINKGATE_FAIL_OPEN=1 to allow on unreachable instead (not recommended).
// Override port with BLINKGATE_PORT (default 47831).

import http from "node:http";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";

const PORT = Number(process.env.BLINKGATE_PORT || 47831);
const TIMEOUT_MS = Number(process.env.BLINKGATE_TIMEOUT_MS || 20000);

const RISKY_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "recursive delete", re: /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+/ },
  { label: "git push", re: /\bgit\s+push\b/ },
  { label: "git history rewrite", re: /\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f|rebase|filter-branch|branch\s+-D)\b/ },
  { label: "privilege escalation", re: /(^|[;&|]\s*)sudo\b/ },
  { label: "recursive permission/owner change", re: /\b(chmod|chown)\s+-[a-zA-Z]*R\b/ },
  { label: "piped remote script", re: /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh|python3?|node)\b/ },
  { label: "raw disk write", re: /\b(dd\s+if=|mkfs(\.|\s)|diskpart|fdisk|parted)\b/ },
  { label: "power/process kill", re: /\b(shutdown|reboot|halt|poweroff|kill\s+-9|pkill\s+-9)\b/ },
  { label: "package publish", re: /\b(npm\s+publish|cargo\s+publish|twine\s+upload|gh\s+release\s+create)\b/ },
  { label: "PR merge", re: /\bgh\s+pr\s+merge\b/ },
  { label: "credential access", re: /(~\/\.ssh|~\/\.aws|~\/\.gnupg|id_rsa|id_ed25519|\.env\b)/ },
  { label: "production/infra change", re: /\b(kubectl\s+(apply|delete|rollout)|terraform\s+(apply|destroy)|aws\s+.*\b(delete|terminate)|DROP\s+(TABLE|DATABASE))\b/i },
  { label: "force overwrite", re: /\bmv\s+-[a-zA-Z]*f\b|>\s*\/dev\/sd[a-z]/ },
];

function classify(command: string): string | null {
  for (const { label, re } of RISKY_PATTERNS) {
    if (re.test(command)) return label;
  }
  return null;
}

interface GateDecision {
  decision?: string;
  reason?: string;
  method?: string;
  blinks?: number[];
}

function askBlinkGate(action: string, detail: string, timeoutMs: number): Promise<GateDecision> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ action, detail, timeoutMs });
    const req = http.request(
      {
        host: "127.0.0.1",
        port: PORT,
        path: "/ask",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          ...(process.env.BLINKGATE_TOKEN ? { "X-BlinkGate-Token": process.env.BLINKGATE_TOKEN } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${text}`));
          try { resolve(JSON.parse(text) as GateDecision); }
          catch (err) { reject(err instanceof Error ? err : new Error(String(err))); }
        });
      },
    );
    req.setTimeout(timeoutMs + 4000, () => req.destroy(new Error("BlinkGate request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

export default function blinkgateExtension(pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    if (!isToolCallEventType("bash", event)) return;
    const command = String(event.input?.command || "").trim();
    if (!command) return;
    const label = classify(command);
    if (!label) return; // fast path: ordinary commands are never gated

    const action = `${label}: ${command.replace(/\s+/g, " ").slice(0, 360)}`;
    try {
      const decision = await askBlinkGate(action, `cwd: ${ctx.cwd || "?"}`, TIMEOUT_MS);
      if (decision.decision === "approve") {
        ctx.ui.notify(`BlinkGate approved (${decision.reason || "double blink"})`, "info");
        return;
      }
      return {
        block: true,
        reason: `BlinkGate denied (${decision.reason || "not approved"}). The command did not run. Ask the user how they want to proceed.`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (process.env.BLINKGATE_FAIL_OPEN === "1") {
        ctx.ui.notify(`BlinkGate unreachable — failing open: ${msg}`, "warning");
        return;
      }
      return {
        block: true,
        reason: `BlinkGate is not reachable on 127.0.0.1:${PORT} (${msg}). Risky command blocked (fail closed). Start BlinkGate (\`npm start\`), or ask the user to approve another way.`,
      };
    }
  });
}
