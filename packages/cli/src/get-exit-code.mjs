export function getExitCode(result) {
  if (result.ok) {
    if (result.operation !== "sendMessage") return 0;
    if (result.data.overall === "unresolved") return 4;
    if (result.data.overall === "partial") return 3;
    if (result.data.overall === "rejected") return 2;

    return result.data.overall === "accepted" ? 0 : 4;
  }

  if (["unknown", "partial"].includes(result.error.outcome)) return 4;
  if (["ENGINE_BUSY", "NOTIFICATION_ATTEMPT_PENDING", "STORAGE_UNAVAILABLE", "STORAGE_FULL", "TRANSPORT_UNAVAILABLE", "DEADLINE_EXCEEDED", "INTERNAL_ERROR"].includes(result.error.code)) return 5;

  return 2;
}
