import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { AgentMailError } from "./errors.mjs";
import { executeHttpAction, validateHttpAction } from "./http-action.mjs";
import { parseJson } from "./json.mjs";
import { notificationActionSchema, validateActionResult, validateHandlerResult, validateSchema } from "./schema.mjs";

const actionFields = new Set([
  "kind", "executableFilePath", "arguments", "workingDirPath", "environment",
]);

export function validateDeliveryAction(action) {
  validateSchema(action, notificationActionSchema);

  if (action.kind === "command") validateCommandAction(action);
  if (action.kind === "http") validateHttpAction(action);
}

export async function executeDeliveryAction(action, notice, options) {
  if (options.signal.aborted) return buildCancellation(false);
  if (action?.kind === "command") return executeCommandAction(action, notice, options);
  if (action?.kind === "http") return executeHttpAction(action, notice, options);

  const result = await options.handler(notice, {
    input: action.input,
    signal: options.signal,
    deadlineMs: options.deadlineMs,
  });

  try {
    const handlerResult = validateHandlerResult(result);

    return {
      outcome: handlerResult.outcome, code: handlerResult.code ?? null,
      diagnostic: handlerResult.message ?? null, diagnosticTruncated: false,
    };
  } catch {
    return {
      outcome: "uncertain", code: "DELIVERY_RESULT_INVALID",
      diagnostic: "The handler returned an invalid result.", diagnosticTruncated: false,
    };
  }
}

export async function executeCommandAction(action, notice, options = {}) {
  if (options.signal?.aborted) return buildCancellation(false);

  try {
    validateCommandAction(action);
  } catch (error) {
    return {
      outcome: "blocked",
      code: error.code ?? "ACTION_BLOCKED",
      diagnostic: "The command executable or working directory is unusable.",
      diagnosticTruncated: false,
    };
  }

  return await new Promise((resolve) => {
    const outputBytesMax = options.outputBytesMax ?? 8192;
    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputTruncated = false;
    let invoked = false;
    let finished = false;
    let child;

    const finish = (observation) => {
      if (finished) return;

      finished = true;
      clearTimeout(deadlineTimer);
      options.signal?.removeEventListener("abort", cancel);
      resolve(observation);
    };

    const terminateAction = () => {
      child?.kill("SIGKILL");
      child?.stdin.destroy();
      child?.stdout.destroy();
      child?.stderr.destroy();
      child?.unref();
    };

    const cancel = () => {
      terminateAction();
      finish(buildCancellation(invoked));
    };

    const deadlineTimer = setTimeout(() => {
      terminateAction();
      finish({
        outcome: invoked ? "uncertain" : "blocked",
        code: invoked ? "ACTION_TIMEOUT" : "ACTION_BLOCKED",
        diagnostic: invoked
          ? "The action exceeded its invocation deadline. External effects may have occurred."
          : "The action could not start before its deadline.",
        diagnosticTruncated: outputTruncated,
      });
    }, options.deadlineMs ?? 30000);

    try {
      child = childProcess.spawn(action.executableFilePath, action.arguments, {
        cwd: action.workingDirPath,
        env: { ...process.env, ...action.environment },
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch {
      finish({
        outcome: "blocked", code: "ACTION_BLOCKED",
        diagnostic: "The command could not be started.", diagnosticTruncated: false,
      });
      return;
    }

    options.signal?.addEventListener("abort", cancel, { once: true });

    child.once("spawn", () => {
      invoked = true;

      if (options.signal?.aborted) cancel();
    });

    child.stdout.on("data", (chunk) => {
      const availableBytes = Math.max(0, outputBytesMax - stdoutBytes);

      if (availableBytes > 0) stdoutChunks.push(chunk.subarray(0, availableBytes));
      if (chunk.length > availableBytes) outputTruncated = true;

      stdoutBytes += chunk.length;
    });

    child.stderr.on("data", (chunk) => {
      stderrBytes += chunk.length;

      if (stderrBytes > outputBytesMax) outputTruncated = true;
    });

    child.once("error", () => {
      finish({
        outcome: invoked ? "uncertain" : "blocked", code: "ACTION_BLOCKED",
        diagnostic: invoked ? "The invoked command failed without a reliable exit result." : "The command could not be started.",
        diagnosticTruncated: outputTruncated,
      });
    });

    child.once("close", (exitCode, signal) => {
      if (signal) {
        finish({
          outcome: "uncertain", code: "ACTION_SIGNAL",
          diagnostic: "The action terminated by signal. External effects may have occurred.",
          diagnosticTruncated: outputTruncated,
        });
        return;
      }

      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const observation = interpretCommandOutput(stdout, {
        exitCode, stdoutTruncated: stdoutBytes > outputBytesMax, outputTruncated,
      });

      observation.diagnostic = redactDiagnostic(observation.diagnostic, action.environment);
      observation.code = redactDiagnostic(observation.code, action.environment);
      finish(observation);
    });

    child.stdin.on("error", () => {});
    child.stdin.end(`${JSON.stringify(notice)}\n`);
  });
}

export function validateCommandAction(action) {
  if (!action || typeof action !== "object" || Array.isArray(action)) {
    throw new AgentMailError("CONFIG_INVALID", "A command action object is required.");
  }

  if (Object.keys(action).some((field) => !actionFields.has(field))) {
    throw new AgentMailError("CONFIG_INVALID", "Unknown command action field.");
  }

  if (
    action.kind !== "command" ||
    typeof action.executableFilePath !== "string" ||
    !path.isAbsolute(action.executableFilePath) ||
    action.executableFilePath.includes("\0") ||
    typeof action.workingDirPath !== "string" ||
    !path.isAbsolute(action.workingDirPath) ||
    action.workingDirPath.includes("\0") ||
    !Array.isArray(action.arguments) ||
    action.arguments.some((argument) => typeof argument !== "string" || argument.includes("\0"))
  ) {
    throw new AgentMailError("CONFIG_INVALID", "Command paths must be absolute and arguments must be literal strings.");
  }

  if (action.environment !== undefined) {
    if (!action.environment || typeof action.environment !== "object" || Array.isArray(action.environment)) {
      throw new AgentMailError("CONFIG_INVALID", "Command environment must be an object of string values.");
    }

    for (const [name, value] of Object.entries(action.environment)) {
      if (!name || /[=\0]/.test(name) || typeof value !== "string" || value.includes("\0")) {
        throw new AgentMailError("CONFIG_INVALID", "Command environment contains an invalid name or value.");
      }
    }
  }

  try {
    if (!fs.statSync(action.executableFilePath).isFile()) throw new Error("Not a file");
    if (!fs.statSync(action.workingDirPath).isDirectory()) throw new Error("Not a directory");

    fs.accessSync(action.executableFilePath, fs.constants.X_OK);
    fs.accessSync(action.workingDirPath, fs.constants.X_OK);
  } catch {
    throw new AgentMailError("ACTION_BLOCKED", "The executable or working directory is missing or inaccessible.");
  }

  return action;
}

export function interpretCommandOutput(stdout, evidence) {
  const fallback = evidence.exitCode === 0 ? "submitted" : "temporaryFailure";

  if (!stdout.trim() && !evidence.stdoutTruncated) {
    return {
      outcome: fallback, code: evidence.exitCode === 0 ? null : "ACTION_EXIT_NONZERO",
      diagnostic: null, diagnosticTruncated: evidence.outputTruncated,
    };
  }

  let actionResult;

  try {
    if (evidence.stdoutTruncated) throw new Error("Truncated action output");

    actionResult = validateActionResult(parseJson(stdout));
  } catch {
    return {
      outcome: fallback, code: "ACTION_OUTPUT_INVALID",
      diagnostic: "Structured stdout was malformed or truncated. The outcome follows process exit evidence.",
      diagnosticTruncated: evidence.outputTruncated,
    };
  }

  if (evidence.exitCode !== 0 && actionResult.outcome === "submitted") {
    return {
      outcome: "temporaryFailure", code: "ACTION_OUTPUT_CONTRADICTION",
      diagnostic: "The action claimed submission but exited nonzero. The failure remains retryable.",
      diagnosticTruncated: evidence.outputTruncated,
    };
  }

  return {
    outcome: actionResult.outcome,
    code: actionResult.code ?? null,
    diagnostic: actionResult.message ?? null,
    diagnosticTruncated: evidence.outputTruncated,
  };
}

function buildCancellation(invoked) {
  return {
    outcome: invoked ? "uncertain" : "canceledBeforeInvocation",
    code: "ACTION_CANCELED",
    diagnostic: invoked ? "Cancellation was requested after invocation. External effects may have occurred." : "The action was canceled before invocation.",
    diagnosticTruncated: false,
  };
}

function redactDiagnostic(diagnostic, environment = {}) {
  if (!diagnostic) return diagnostic;

  let redactedDiagnostic = diagnostic;

  for (const secret of Object.values(environment)) {
    if (!secret) continue;

    redactedDiagnostic = redactedDiagnostic.split(secret).join("[REDACTED]");
  }

  return redactedDiagnostic;
}
