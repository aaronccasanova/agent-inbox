import * as fs from "node:fs";
import * as path from "node:path";

import { parseJson } from "./json.mjs";
import { openStore } from "./storage.mjs";

const lifecycleOperations = new Set(["runEngine", "serveTransport"]);
const offlineOperations = new Set(["migrateInstance", "restoreInstance"]);
const selectorNames = ["instanceManifestFilePath", "defaultInboxId", "clientConfigFilePath", "format", "deadlineMs"];
const environmentNames = {
  instanceManifestFilePath: "AGENT_INBOX_INSTANCE",
  defaultInboxId: "AGENT_INBOX_INBOX",
  clientConfigFilePath: "AGENT_INBOX_CONFIG",
  format: "AGENT_INBOX_FORMAT",
  deadlineMs: "AGENT_INBOX_DEADLINE_MS",
};

export function resolveContext(selectors = {}, options = {}) {
  const environment = options.environment ?? process.env;
  const diagnostics = [];
  const origins = {};
  const selected = {};

  if (!selectors || typeof selectors !== "object" || Array.isArray(selectors)) {
    diagnostics.push({ code: "INVALID_INPUT", message: "Client selectors must be an object." });
    selectors = {};
  }

  for (const selectorName of Object.keys(selectors)) {
    if (selectorNames.includes(selectorName)) continue;

    diagnostics.push({ code: "INVALID_INPUT", message: "Unknown client selector." });
  }

  const clientConfigSelection = selectValue("clientConfigFilePath", selectors, environment, {}, null);
  const clientConfig = loadClientConfig(clientConfigSelection.value, diagnostics);

  origins.clientConfigFilePath = clientConfigSelection.origin;

  for (const selectorName of selectorNames) {
    if (selectorName === "clientConfigFilePath") continue;

    const defaultValue = selectorName === "format" ? "json" : selectorName === "deadlineMs" ? (options.operation === "stepEngine" ? 60000 : 30000) : null;
    const selection = selectValue(selectorName, selectors, environment, clientConfig, defaultValue);

    selected[selectorName] = selection.origin === "environment" && selectorName === "deadlineMs" && /^\d+$/.test(selection.value) ? Number(selection.value) : selection.value;

    if (selection.value === null && selection.origin !== "default") {
      diagnostics.push({ code: "INVALID_INPUT", message: `The selected ${selectorName} cannot be null.` });
    }
    origins[selectorName] = selection.origin;
  }

  validateSelection(selected, selectors, options, diagnostics);

  let instanceId = null;

  const resolvesInstance = !offlineOperations.has(options.operation);

  if (resolvesInstance && selected.instanceManifestFilePath === null) {
    diagnostics.push({ code: "INSTANCE_REQUIRED", message: "Select an instance with --instance, AGENT_INBOX_INSTANCE, or an explicitly selected client configuration." });
  } else if (resolvesInstance && typeof selected.instanceManifestFilePath === "string" && path.isAbsolute(selected.instanceManifestFilePath)) {
    try {
      const store = openStore({ instanceManifestFilePath: selected.instanceManifestFilePath, deadlineMs: selected.deadlineMs ?? 30000 }, { readOnly: true });

      try {
        instanceId = store.read((state) => state.instance.instanceId);
      } finally {
        store.close();
      }
    } catch (error) {
      diagnostics.push({ code: error.code ?? "INSTANCE_NOT_FOUND", message: error.message });
    }
  }

  return {
    instanceManifestFilePath: selected.instanceManifestFilePath,
    instanceId,
    defaultInboxId: selected.defaultInboxId,
    format: selected.format,
    deadlineMs: lifecycleOperations.has(options.operation) ? null : selected.deadlineMs,
    origins,
    valid: diagnostics.length === 0,
    diagnostics,
  };
}

function selectValue(selectorName, selectors, environment, clientConfig, defaultValue) {
  if (Object.hasOwn(selectors, selectorName)) return { value: selectors[selectorName], origin: "explicit" };
  if (Object.hasOwn(environment, environmentNames[selectorName])) return { value: environment[environmentNames[selectorName]], origin: "environment" };
  if (Object.hasOwn(clientConfig, selectorName)) return { value: clientConfig[selectorName], origin: "clientConfig" };

  return { value: defaultValue, origin: "default" };
}

function loadClientConfig(clientConfigFilePath, diagnostics) {
  if (clientConfigFilePath === null) return {};

  if (typeof clientConfigFilePath !== "string" || !path.isAbsolute(clientConfigFilePath)) {
    diagnostics.push({ code: "CONFIG_INVALID", message: "Client configuration path must be absolute." });
    return {};
  }

  try {
    const clientConfig = parseJson(new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(clientConfigFilePath)));

    if (!clientConfig || typeof clientConfig !== "object" || Array.isArray(clientConfig)) throw new Error("Client configuration must be an object.");
    if (clientConfig.version !== 1) throw new Error("Client configuration version must be 1.");
    if (Object.keys(clientConfig).some((field) => !["version", "instanceManifestFilePath", "defaultInboxId", "format", "deadlineMs"].includes(field))) throw new Error("Client configuration contains an unknown field.");

    if (Object.values(clientConfig).some((value) => value === null)) throw new Error("Client configuration fields cannot be null.");

    const configurationDiagnostics = [];

    validateSelection(clientConfig, {}, { operation: "stepEngine" }, configurationDiagnostics, true);

    if (configurationDiagnostics.length) throw new Error(configurationDiagnostics[0].message);

    return clientConfig;
  } catch {
    diagnostics.push({ code: "CONFIG_INVALID", message: "The selected client configuration is missing, unreadable, or invalid." });
    return {};
  }
}

function validateSelection(selected, selectors, options, diagnostics, partial = false) {
  if ((!partial || Object.hasOwn(selected, "instanceManifestFilePath")) && selected.instanceManifestFilePath !== null && (typeof selected.instanceManifestFilePath !== "string" || !path.isAbsolute(selected.instanceManifestFilePath))) {
    diagnostics.push({ code: "INVALID_INPUT", message: "Instance manifest path must be absolute." });
  }

  if ((!partial || Object.hasOwn(selected, "defaultInboxId")) && selected.defaultInboxId !== null && (typeof selected.defaultInboxId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(selected.defaultInboxId))) {
    diagnostics.push({ code: "INVALID_INPUT", message: "Default inbox ID must be a valid ID." });
  }

  if ((!partial || Object.hasOwn(selected, "format")) && !["json", "text"].includes(selected.format)) {
    diagnostics.push({ code: "INVALID_INPUT", message: "Format must be json or text." });
  }

  if (partial && !Object.hasOwn(selected, "deadlineMs")) return;

  if (lifecycleOperations.has(options.operation)) {
    if (Object.hasOwn(selectors, "deadlineMs")) {
      diagnostics.push({ code: "INVALID_INPUT", message: "Foreground lifecycle commands do not accept an explicit client deadline." });
    }
    return;
  }

  const deadlineMaximumMs = options.operation === "stepEngine" ? 600000 : 300000;

  if (!Number.isInteger(selected.deadlineMs) || selected.deadlineMs < 100 || selected.deadlineMs > deadlineMaximumMs) {
    diagnostics.push({ code: "INVALID_INPUT", message: `Deadline must be an integer from 100 through ${deadlineMaximumMs} milliseconds.` });
  }

}
