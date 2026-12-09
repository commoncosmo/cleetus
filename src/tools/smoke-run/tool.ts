import type { SmokeRunConfig } from "../../config/smoke-run";
import type { Sandbox } from "../../sandbox/types";
import { SandboxUnavailableError } from "../../sandbox/types";
import type { Tool, ToolContext, ToolResult } from "../types";
import { formatSmokeResult } from "./format";
import { localReadyUrl, probeHttp } from "./http";

/** Resolve the requested window to a safe bounded value: default when omitted, clamped to
 *  [1, maxSeconds]. Pure. */
export function clampSeconds(requested: number | undefined, cfg: SmokeRunConfig): number {
  if (requested === undefined) return cfg.defaultSeconds;
  return Math.max(1, Math.min(requested, cfg.maxSeconds));
}

/** smoke_run owns timeout and process-tree teardown. Backgrounding the command makes the shell
 * exit early, produces a false clean result, and can leave an unverified child behind. */
export function backgroundsSmokeCommand(command: string): boolean {
  return /(?:^|[^&])&(?!(?:&|\d))/m.test(command);
}

interface SmokeRunArgs {
  command?: unknown;
  seconds?: unknown;
  readyUrl?: unknown;
}

export class SmokeRunTool implements Tool {
  name = "smoke_run";
  // Runs arbitrary shell commands (e.g. `bun install`) — side-effectful, so plan mode blocks
  // it and it is permission-gated, like bash.
  mutates = true;
  description =
    "Run a command for a few seconds to check that it starts/builds/runs cleanly — use for " +
    "things that don't exit on their own (dev servers, GUI launches, watch processes) before " +
    "recommending them to the user. Reports whether the command exited cleanly, failed, or is " +
    "still running. For HTTP servers, set readyUrl to verify a successful response in the same " +
    "sandbox. For a web UI, render_check can launch the server and verify the page in one call. " +
    "For the project's test suite use run_tests instead.";
  parameters = {
    type: "object",
    properties: {
      command: { type: "string" },
      seconds: { type: "integer", minimum: 1 },
      readyUrl: {
        type: "string",
        description: "Local HTTP endpoint that must return a 2xx response within seconds",
      },
    },
    required: ["command"],
    additionalProperties: false,
  };

  constructor(
    private readonly sandbox: Sandbox,
    private readonly cfg: SmokeRunConfig,
  ) {}

  serialize(args: unknown): string {
    const a = (args ?? {}) as SmokeRunArgs;
    if (typeof a.command !== "string") return "smoke_run(?)";
    return typeof a.readyUrl === "string" ? `${a.command} → ${a.readyUrl}` : a.command;
  }

  async run(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const a = (args ?? {}) as SmokeRunArgs;
    const command = a.command as string; // `command` is required (validated before dispatch)
    const seconds = clampSeconds(typeof a.seconds === "number" ? a.seconds : undefined, this.cfg);
    if (backgroundsSmokeCommand(command)) {
      return {
        ok: false,
        errorCode: "TOOL_FAILED",
        errorMessage:
          "smoke_run manages timeout and teardown; pass the foreground command without '&'",
      };
    }

    const readyUrl = localReadyUrl(a.readyUrl);
    if (a.readyUrl !== undefined && !readyUrl) {
      return {
        ok: false,
        errorCode: "TOOL_FAILED",
        errorMessage: "smoke_run readyUrl must be an HTTP URL on localhost, 127.0.0.1, or [::1]",
      };
    }

    let result: Awaited<ReturnType<Sandbox["exec"]>>;
    let httpStatus: string | undefined;
    const options = { cwd: ctx.projectDir, timeoutMs: seconds * 1000, signal: ctx.abortSignal };
    try {
      if (readyUrl) {
        const port = await probeHttp(this.sandbox, "check-port", readyUrl, {
          ...options,
          timeoutMs: 2_000,
        });
        if (port.cancelled || ctx.abortSignal.aborted) {
          return { ok: false, errorCode: "TOOL_FAILED", errorMessage: "✗ smoke_run cancelled" };
        }
        if (port.exitCode !== 0) {
          return {
            ok: false,
            errorCode: "TOOL_FAILED",
            verificationUnavailable: true,
            verificationEndpoint: { command, url: readyUrl, reached: false },
            errorMessage:
              port.exitCode === 2
                ? `The port for ${readyUrl} was already in use. Choose an unused port to verify this launch.`
                : `Could not check the port for ${readyUrl}. The readiness probe requires Bun in the command's sandbox.`,
          };
        }

        const done = new AbortController();
        const launch = this.sandbox.exec(command, options).finally(() => done.abort());
        const response = probeHttp(this.sandbox, "wait-for-ready", readyUrl, {
          ...options,
          signal: AbortSignal.any([ctx.abortSignal, done.signal]),
        }).catch(() => null);
        let probeResult: Awaited<typeof response>;
        try {
          result = await launch;
        } finally {
          probeResult = await response;
        }
        const status = probeResult?.stdout.trim();
        if (probeResult?.exitCode === 0 && status && /^2\d\d$/.test(status)) httpStatus = status;
      } else {
        result = await this.sandbox.exec(command, options);
      }
    } catch (e) {
      const message = e instanceof SandboxUnavailableError ? e.message : (e as Error).message;
      return { ok: false, errorCode: "TOOL_FAILED", errorMessage: message };
    }

    if (result.cancelled || ctx.abortSignal.aborted) {
      return { ok: false, errorCode: "TOOL_FAILED", errorMessage: "✗ smoke_run cancelled" };
    }

    const readiness =
      httpStatus && readyUrl ? `${readyUrl} returned HTTP ${httpStatus}.` : undefined;
    const output = formatSmokeResult({
      command,
      seconds,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      maxLines: this.cfg.maxOutputLines,
      survivors: result.survivors,
      readiness,
    });
    if (!readyUrl) return { ok: true, output };

    const reached = Boolean(httpStatus);
    const verificationEndpoint = { command, url: readyUrl, reached };
    if (!reached || (!result.timedOut && result.exitCode !== 0) || result.survivors?.length) {
      return {
        ok: false,
        errorCode: "TOOL_FAILED",
        verificationEndpoint,
        errorMessage: reached
          ? `${readyUrl} returned HTTP ${httpStatus}, but the launch or teardown failed.\n${output}`
          : `No successful HTTP response from ${readyUrl} during the smoke check.\n${output}`,
      };
    }
    return { ok: true, verificationEndpoint, output };
  }
}
