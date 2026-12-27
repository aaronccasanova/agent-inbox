import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";

import { AgentMailError, getError } from "./errors.mjs";
import { parseJson } from "./json.mjs";
import { acceptIncomingMessage, getIncomingReceipt } from "./outbox.mjs";
import { incomingEnvelopeSchema, incomingReceiptSchema, validateSchema } from "./schema.mjs";

const protocolVersion = 2;
const maximumResponseBytes = 65536;
const responseSchema = {
  type: "object",
  properties: {
    protocolVersion: { type: "integer", minimum: 1 },
    instanceId: incomingReceiptSchema.properties.instanceId,
    recoveryGeneration: incomingReceiptSchema.properties.recoveryGeneration,
    ok: { type: "boolean" },
  },
  required: ["protocolVersion", "ok"],
};
const responseErrorSchema = {
  type: "object",
  properties: { code: { type: "string", pattern: "^[A-Z][A-Z0-9_]{0,127}$" } },
  required: ["code"],
};
const receiptRequestFields = ["protocolVersion", "originInstanceId", "messageId", "digest", "destination", "expectedRecoveryGeneration"];
const receiptRequestSchema = {
  type: "object",
  properties: Object.fromEntries(receiptRequestFields.map((name) => [name, incomingEnvelopeSchema.properties[name]])),
  required: receiptRequestFields,
  additionalProperties: false,
};

export async function startTransportServer(store, input, options = {}) {
  validateTransportServer(input);

  const authorizedOrigins = new Map(input.authorizedOrigins.map((origin) => [origin.instanceId, readCredential(origin.credentialFilePath)]));
  let activeRequestCount = 0;
  const listener = (request, response) => {
    if (activeRequestCount >= 8) {
      request.resume();
      writeResponse(response, 503, { protocolVersion, ok: false, error: { code: "TRANSPORT_BUSY" } });
      return;
    }

    activeRequestCount += 1;
    handleTransportRequest(store, input, authorizedOrigins, request, response, options)
      .catch((error) => writeResponse(response, 500, { protocolVersion, ok: false, error: getError(error) }))
      .finally(() => { activeRequestCount -= 1; });
  };

  let server;

  try {
    server = input.tls
      ? https.createServer({ key: fs.readFileSync(input.tls.keyFilePath), cert: fs.readFileSync(input.tls.certificateFilePath) }, listener)
      : http.createServer(listener);
  } catch {
    throw new AgentMailError("CONFIG_INVALID", "The transport TLS files could not be loaded.");
  }

  server.maxConnections = 32;
  server.keepAliveTimeout = 5000;
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.maxHeadersCount = 32;

  await new Promise((resolve, reject) => {
    const onError = () => reject(new AgentMailError("TRANSPORT_UNAVAILABLE", "The transport server could not listen.", {}, true));

    server.once("error", onError);
    server.listen(input.port, input.host, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });

  const address = server.address();
  const host = input.host.includes(":") ? `[${input.host}]` : input.host;
  let started;

  try {
    started = store.read((state) => ({
      endpointUrl: `${input.tls ? "https" : "http"}://${host}:${address.port}`,
      instanceId: state.instance.instanceId,
      recoveryGeneration: state.instance.recoveryGeneration,
    }));
  } catch (error) {
    server.close();
    throw error;
  }

  let stopping = false;
  let stopReason = "requested";
  const completion = new Promise((resolve, reject) => {
    server.once("close", () => resolve({ event: "stopped", reason: stopReason }));
    server.on("error", () => reject(new AgentMailError("TRANSPORT_UNAVAILABLE", "The transport server stopped unexpectedly.", {}, true, "unknown")));
  });

  return {
    started,
    stop(reason = "requested") {
      if (!stopping) {
        stopping = true;
        stopReason = reason === "signal" ? "signal" : "requested";
        server.close();
        server.closeIdleConnections();
      }

      return completion;
    },
    completion,
  };
}

export async function requestRemoteReceipt(peer, request, options = {}) {
  return requestRemote(peer, "/v2/receipts", request, options);
}

export async function deliverRemoteMessage(peer, envelope, options = {}) {
  return requestRemote(peer, "/v2/messages", envelope, options);
}

export function validateIncomingReceipt(receipt, request) {
  validateSchema(receipt, incomingReceiptSchema);

  if (receipt.instanceId !== request.destination.instanceId || receipt.mailboxId !== request.destination.mailboxId || receipt.digest !== request.digest || receipt.recoveryGeneration !== request.expectedRecoveryGeneration) {
    throw new AgentMailError("RECEIPT_INVALID", "The receipt does not match the committed message and destination.");
  }

  if (receipt.status === "accepted" && (receipt.code !== null || receipt.acceptedAt === null || receipt.position === null || BigInt(receipt.position) < 1n)) {
    throw new AgentMailError("RECEIPT_INVALID", "An accepted receipt requires an acceptance timestamp and positive position.");
  }

  if (receipt.status === "rejected" && (receipt.code === null || receipt.acceptedAt !== null || receipt.position !== null)) {
    throw new AgentMailError("RECEIPT_INVALID", "A rejected receipt requires a reason and no acceptance timestamp or position.");
  }
}

export function validatePeerEndpoint(endpointUrl) {
  let endpoint;

  try { endpoint = new URL(endpointUrl); }
  catch { throw new AgentMailError("CONFIG_INVALID", "A peer endpoint must be an absolute HTTP or HTTPS URL."); }

  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/") {
    throw new AgentMailError("CONFIG_INVALID", "A peer endpoint must contain only its scheme, hostname, and port.");
  }

  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(endpoint.hostname))) {
    throw new AgentMailError("CONFIG_INVALID", "Peer transport requires HTTPS except for literal loopback HTTP endpoints.");
  }

  return endpoint;
}

export function validateTransportServer(input) {
  if (!input || typeof input.host !== "string" || !Number.isInteger(input.port) || input.port < 0 || input.port > 65535) {
    throw new AgentMailError("CONFIG_INVALID", "A transport server needs a hostname and a port between zero and 65535.");
  }

  if (!["127.0.0.1", "::1"].includes(input.host) && !input.tls) {
    throw new AgentMailError("CONFIG_INVALID", "A non-loopback transport listener requires TLS.");
  }

  if (!Array.isArray(input.authorizedOrigins) || input.authorizedOrigins.length === 0) {
    throw new AgentMailError("CONFIG_INVALID", "The transport server requires explicit authorized origins.");
  }

  const originIds = new Set();

  for (const origin of input.authorizedOrigins) {
    if (typeof origin.instanceId !== "string" || !origin.instanceId || originIds.has(origin.instanceId)) {
      throw new AgentMailError("CONFIG_INVALID", "Authorized origin identities must be nonempty and unique.");
    }

    originIds.add(origin.instanceId);
    validateSecretFilePath(origin.credentialFilePath);
  }

  if (input.tls) {
    validateSecretFilePath(input.tls.keyFilePath);
    validateSecretFilePath(input.tls.certificateFilePath);
  }
}

async function handleTransportRequest(store, input, authorizedOrigins, request, response, options) {
  if (request.method !== "POST" || !["/v2/messages", "/v2/receipts"].includes(request.url)) {
    request.resume();
    writeResponse(response, 404, { protocolVersion, ok: false, error: { code: "ENDPOINT_NOT_FOUND" } });
    return;
  }

  const originInstanceId = request.headers["x-agent-mail-origin"];
  const credential = authorizedOrigins.get(originInstanceId);
  const authorization = request.headers.authorization;
  const suppliedCredential = typeof authorization === "string" && authorization.startsWith("Bearer ")
    ? Buffer.from(authorization.slice(7)) : Buffer.alloc(0);

  if (!credential || credential.length !== suppliedCredential.length || !crypto.timingSafeEqual(credential, suppliedCredential)) {
    request.resume();
    writeResponse(response, 401, { protocolVersion, ok: false, error: { code: "AUTHENTICATION_FAILED" } });
    return;
  }

  const identity = store.read((state) => ({
    instanceId: state.instance.instanceId,
    recoveryGeneration: state.instance.recoveryGeneration,
    maximumRequestBytes: state.instance.settings.limits.bodyBytes * 6 + state.instance.settings.limits.recipientCount * 600 + 65536,
  }));

  try {
    const payload = parseJson(await readRequest(request, identity.maximumRequestBytes));

    validateSchema(payload, request.url === "/v2/receipts" ? receiptRequestSchema : incomingEnvelopeSchema);

    if (payload.protocolVersion !== protocolVersion || payload.originInstanceId !== originInstanceId) {
      throw new AgentMailError("PROTOCOL_MISMATCH", "The transport protocol or authenticated origin does not match the request.");
    }

    if (payload.destination?.instanceId !== identity.instanceId || payload.expectedRecoveryGeneration !== identity.recoveryGeneration) {
      throw new AgentMailError("DESTINATION_MISMATCH", "The destination identity or recovery generation differs from the committed destination.");
    }

    const receipt = request.url === "/v2/receipts"
      ? store.read((state) => getIncomingReceipt(state, {
        originInstanceId,
        messageId: payload.messageId,
        mailboxId: payload.destination.mailboxId,
        digest: payload.digest,
      }))
      : store.transact((state) => acceptIncomingMessage(state, payload, {
        now: new Date((options.clock ?? Date.now)()).toISOString(),
        authenticatedOriginInstanceId: originInstanceId,
      }));

    if (request.url === "/v2/messages") store.signalChanges?.();

    await options.afterAcceptance?.({ request: payload, receipt, response });

    writeResponse(response, 200, { protocolVersion, instanceId: identity.instanceId, recoveryGeneration: identity.recoveryGeneration, ok: true, receipt });
  } catch (error) {
    writeResponse(response, error.code === "INVALID_INPUT" ? 400 : 409, {
      protocolVersion,
      instanceId: identity.instanceId,
      recoveryGeneration: identity.recoveryGeneration,
      ok: false,
      error: getError(error),
    });
  }
}

async function requestRemote(peer, endpointName, payload, options) {
  let endpoint;
  let credential;

  try {
    endpoint = validatePeerEndpoint(peer.endpointUrl);
    credential = readCredential(peer.credentialFilePath);
  } catch (error) {
    return { kind: "blocked", outcome: "noEffect", code: error.code ?? "CONFIG_INVALID", diagnostic: error.message };
  }

  const requestContent = Buffer.from(JSON.stringify(payload));
  const client = endpoint.protocol === "https:" ? https : http;

  return new Promise((resolve) => {
    let settled = false;
    let deadlineTimer;

    const finish = (observation) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      options.signal?.removeEventListener("abort", abort);
      resolve(observation);
    };

    const request = client.request(new URL(endpointName, endpoint), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": requestContent.length,
        "authorization": `Bearer ${credential.toString()}`,
        "x-agent-mail-origin": payload.originInstanceId,
      },
    }, (response) => {
      const chunks = [];
      let bytes = 0;

      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > maximumResponseBytes) { response.destroy(); return; }
        chunks.push(chunk);
      });
      response.on("error", () => finish({ kind: "unknown", code: "RESPONSE_LOST", diagnostic: "The remote response was incomplete. Acceptance may have committed." }));
      response.on("end", () => {
        try {
          const responsePayload = parseJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));

          finish(readRemoteResponse(response.statusCode, responsePayload, peer, endpointName, payload));
        } catch {
          finish({ kind: "unknown", code: "RESPONSE_INVALID", diagnostic: "The remote endpoint returned an invalid acceptance response. Acceptance may have committed." });
        }
      });
    });

    const abort = () => {
      finish({ kind: "unknown", code: "TRANSPORT_ABORTED", diagnostic: "The remote invocation stopped without a reliable receipt." });
      request.destroy();
    };

    request.on("error", (error) => {
      const certificateFailure = ["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID"].includes(error.code);

      finish(certificateFailure
        ? { kind: "blocked", outcome: "noEffect", code: "TLS_UNTRUSTED", diagnostic: "TLS server authentication failed. Correct the trust configuration before retrying." }
        : { kind: "unknown", code: "TRANSPORT_UNAVAILABLE", diagnostic: "The remote endpoint could not provide a reliable receipt." });
    });
    deadlineTimer = setTimeout(() => {
      finish({ kind: "unknown", code: "TRANSPORT_TIMEOUT", diagnostic: "The remote invocation exceeded its deadline. Acceptance may have committed." });
      request.destroy();
    }, options.deadlineMs ?? 30000);
    options.signal?.addEventListener("abort", abort, { once: true });

    if (options.signal?.aborted) { abort(); return; }

    request.end(requestContent);
  });
}

function readRemoteResponse(statusCode, responsePayload, peer, endpointName, payload) {
  validateSchema(responsePayload, responseSchema);

  if (responsePayload.ok) {
    if (!Object.hasOwn(responsePayload, "receipt") || !Object.hasOwn(responsePayload, "instanceId") || !Object.hasOwn(responsePayload, "recoveryGeneration")) {
      throw new AgentMailError("RESPONSE_INVALID", "A successful response requires a receipt and destination identity.");
    }
  } else {
    validateSchema(responsePayload.error, responseErrorSchema);
  }

  // Scheduling diagnoses do not prove that a transmitted request had no effect.
  if ([401, 403].includes(statusCode)) {
    return { kind: "blocked", code: "AUTHENTICATION_FAILED", diagnostic: "The remote endpoint rejected the configured origin credential." };
  }

  if (statusCode >= 500 || statusCode === 429) {
    return { kind: "unknown", code: responsePayload.ok ? "REMOTE_UNAVAILABLE" : responsePayload.error.code, diagnostic: "The remote endpoint is temporarily unable to establish acceptance." };
  }

  if (responsePayload.protocolVersion !== protocolVersion || responsePayload.instanceId !== peer.instanceId || responsePayload.recoveryGeneration !== payload.expectedRecoveryGeneration) {
    return { kind: "blocked", code: "DESTINATION_MISMATCH", diagnostic: "The remote identity or recovery generation differs from the pinned destination." };
  }

  if (!responsePayload.ok) {
    const code = responsePayload.error.code;
    const blocked = ["INTENT_CONFLICT", "DESTINATION_MISMATCH", "RECOVERY_BLOCKED", "PROTOCOL_MISMATCH", "INVALID_INPUT", "CONFIG_INVALID"].includes(code);

    return { kind: blocked ? "blocked" : "unknown", code, diagnostic: "The remote endpoint did not establish recipient acceptance." };
  }

  if (statusCode !== 200) {
    return { kind: "unknown", code: "RESPONSE_INVALID", diagnostic: "The remote endpoint returned an unexpected acceptance response status." };
  }

  const receipt = responsePayload.receipt;

  try {
    if (receipt === null && endpointName !== "/v2/receipts") throw new AgentMailError("RECEIPT_INVALID", "Message acceptance requires a durable receipt.");
    if (receipt !== null) validateIncomingReceipt(receipt, payload);
  } catch {
    return { kind: "unknown", code: "RECEIPT_INVALID", diagnostic: "The remote receipt did not match the committed message and destination." };
  }

  return { kind: "receipt", receipt };
}

function validateSecretFilePath(filePath) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath) || filePath.includes("\0")) {
    throw new AgentMailError("CONFIG_INVALID", "Transport credential and TLS files require absolute paths.");
  }
}

function readCredential(credentialFilePath) {
  validateSecretFilePath(credentialFilePath);

  try {
    const credential = fs.readFileSync(credentialFilePath, "utf8").trim();

    if (credential.length < 32 || credential.length > 4096 || /[^\x21-\x7e]/.test(credential)) throw new Error("Invalid credential");

    return Buffer.from(credential);
  } catch {
    throw new AgentMailError("CONFIG_INVALID", "The transport credential file is unavailable or does not contain a valid secret of at least 32 characters.");
  }
}

function readRequest(request, maximumBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;

    request.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maximumBytes) {
        reject(new AgentMailError("LIMIT_EXCEEDED", "The transport request exceeds the receiver's body limit."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("error", () => reject(new AgentMailError("TRANSPORT_UNAVAILABLE", "The transport request was interrupted.", {}, true, "unknown")));
    request.on("end", () => {
      try { resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { reject(new AgentMailError("INVALID_INPUT", "Transport JSON must be valid UTF-8.")); }
    });
  });
}

function writeResponse(response, statusCode, payload) {
  if (response.destroyed || response.writableEnded) return;

  response.writeHead(statusCode, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(payload));
}
