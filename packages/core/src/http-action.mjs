import * as http from "node:http";
import * as https from "node:https";

import { fail } from "./errors.mjs";
import { parseJson } from "./json.mjs";
import { httpActionSchema, validateHttpAcknowledgment, validateSchema } from "./schema.mjs";

const responseBytesMax = 8192;
const certificateErrors = new Set([
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID",
]);

export function validateHttpAction(action) {
  try {
    validateSchema(action, httpActionSchema);
    return new URL(action.url);
  } catch {
    fail("CONFIG_INVALID", "Invalid HTTP notification destination or credential reference.");
  }
}

export function executeHttpAction(action, notice, options = {}) {
  const deadlineMs = options.deadlineMs ?? 30000;
  const deadlineAt = performance.now() + deadlineMs;
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;

  return new Promise((resolve) => {
    let request;
    let finished = false;
    let transmissionStarted = false;

    const timer = setTimeout(() => controller.abort(), Math.ceil(deadlineMs));
    signal.addEventListener("abort", stop, { once: true });

    sendNotice().catch(() => finish("blocked", "HTTP_CONFIG_INVALID", "The HTTP destination requires repair."));

    async function sendNotice() {
      if (shouldStop()) return;

      const endpoint = validateHttpAction(action);
      const client = endpoint.protocol === "https:" ? https : http;
      const content = Buffer.from(JSON.stringify(notice));
      const headers = {
        "content-type": "application/json",
        "content-length": content.length,
        "connection": "close",
      };

      if (action.credentialRef !== undefined) {
        let credential;

        try {
          credential = await options.credentialProvider({ signal, deadlineMs: Math.max(0, deadlineAt - performance.now()) });
        } catch {
          finish("temporaryFailure", "HTTP_CREDENTIAL_UNAVAILABLE", "Credential lookup failed before transmission.");
          return;
        }

        if (shouldStop()) return;

        if (typeof credential !== "string" || credential.length > 4096 || !/^[A-Za-z0-9._~+/-]+=*$/.test(credential)) {
          finish("blocked", "HTTP_CREDENTIAL_INVALID", "The credential provider must return a valid bearer token.");
          return;
        }

        headers.authorization = `Bearer ${credential}`;
      }

      if (shouldStop()) return;

      request = client.request(endpoint, {
        method: "POST", agent: false, rejectUnauthorized: true, headers, maxHeaderSize: responseBytesMax,
      });
      request.once("socket", (socket) => {
        // No bytes of the HTTP request are queued until this fresh connection
        // is ready. For TLS, wait for server authentication as well.
        socket.once(client === https ? "secureConnect" : "connect", () => {
          if (shouldStop()) return;

          transmissionStarted = true;
          options.onTransmission?.();
          request.end(content);
        });
      });
      request.on("error", (error) => {
        if (transmissionStarted) return loseAcknowledgment();
        if (request.socket?.authorizationError || certificateErrors.has(error.code)) {
          finish("blocked", "HTTP_TLS_UNTRUSTED", "The HTTP receiver failed TLS authentication.");
          return;
        }

        finish("temporaryFailure", "HTTP_CONNECTION_FAILED", "The connection failed before transmission.");
      });
      request.once("response", receiveResponse);
      request.once("close", () => {
        if (!finished && transmissionStarted) loseAcknowledgment();
      });
    }

    function receiveResponse(response) {
      response.on("error", loseAcknowledgment);

      if (
        response.statusCode !== 200 || Number(response.headers["content-length"]) > responseBytesMax ||
        (response.headers["content-encoding"] ?? "identity") !== "identity"
      ) return loseAcknowledgment();

      const chunks = [];
      let size = 0;

      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > responseBytesMax) return loseAcknowledgment();

        chunks.push(chunk);
      });
      response.once("end", () => {
        if (shouldStop()) return;
        if (!response.complete) return loseAcknowledgment();

        try {
          const content = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
          const acknowledgment = validateHttpAcknowledgment(parseJson(content));

          if (shouldStop()) return;
          if (acknowledgment.noticeId !== notice.noticeId) return loseAcknowledgment();

          // Even valid free-form diagnostics can echo credentials or private data.
          if (acknowledgment.outcome === "submitted") return finish("submitted");

          finish(acknowledgment.outcome, "HTTP_RECEIVER_RESULT", `The HTTP receiver reported ${acknowledgment.outcome}.`);
        } catch {
          loseAcknowledgment();
        }
      });
    }

    function loseAcknowledgment() {
      finish("uncertain", "HTTP_ACK_UNAVAILABLE", "The receiver may have accepted the notice without a valid acknowledgment.");
    }

    function shouldStop() {
      if (finished) return true;
      if (signal.aborted) {
        stop();
        return true;
      }
      if (performance.now() < deadlineAt) return false;

      controller.abort();
      return true;
    }

    function stop() {
      const code = options.signal?.aborted ? "ACTION_CANCELED" : "ACTION_TIMEOUT";

      finish(transmissionStarted ? "uncertain" : "temporaryFailure", code,
        transmissionStarted ? "The request may have reached the receiver." : "The attempt stopped before transmission.");
    }

    function finish(outcome, code = null, diagnostic = null) {
      if (finished) return;

      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      request?.destroy();
      resolve({ outcome, code, diagnostic, diagnosticTruncated: false });
    }
  });
}
