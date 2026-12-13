import * as crypto from "node:crypto";
import { getOption } from "./options.js";
import { type DevicePermissions, savePairedDevice, getPairedDevice } from "./identity.js";
import { type ApplicationMessage } from "./protocol-schema.js";
import { type ConnectionContext } from "./connection-state.js";
import { appendAuditLog } from "./audit.js";
import { sanitizePeerText } from "./protocol-schema.js";
import { getTimings } from "./config.js";

export interface ExecGrant {
  grantId: string;
  principalId: string;
  agentInstanceId: string;
  displayName: string;
  workspaceId: string;
  commandDigest?: string;
  createdAt: number;
  expiresAt: number;
  remainingUses: number;
  timer?: NodeJS.Timeout;
}

// There is no mutation guard: an exec the grant admits runs verbatim through the shell. The name is
// kept for callers; the text must not imply a control that does not exist.
export const MUTATION_GUARD_ADVISORY =
  "Full shell access granted. The command runs verbatim through the shell as your user: nothing filters or checks it, and this grant is the only control. Treat this peer as having local-user access.";

/**
 * A grant's lifetime is `grantDefaultMs` in `link.json` unless the approver names one. There is
 * deliberately no module constant mirroring it: `DEFAULT_TIMINGS.grantDefaultMs` in
 * `src/config.ts` is the single place the default lives (invariant 27).
 */
const DEFAULT_GRANT_MAX_USES = 1;

// Active in-memory execution grants keyed by `${principalId}::${agentInstanceId}`.
// The device principal is shared by every terminal on a machine; the agent instance
// identifies one running terminal. Keying on the pair keeps one agent's approval from
// being silently consumed by a sibling agent on the same device.
const activeExecGrants = new Map<string, ExecGrant>();

// Capability required to accept an inbound application message, or "correlated" for
// response frames that are authorized by the pending request they answer.
export type RequiredCapability = keyof DevicePermissions | "correlated";

const CORRELATED_RESPONSE_TYPES: Partial<Record<ApplicationMessage["type"], true>> = {
  rpc_response: true,
  file_ack: true,
  compact_response: true,
};

/**
 * Response frames carry no standing capability requirement. A peer allowed to ask a
 * question must be able to receive the answer, and a peer whose capabilities were
 * revoked mid-flight must still be able to fail the caller fast rather than have its
 * response dropped by the capability gate (which hangs the caller until its timeout).
 *
 * INVARIANT: transport-level acceptance is NOT authorization. A true result here only
 * says "do not require a standing capability". The dispatcher MUST verify that the
 * frame matches a locally recorded pending request (by `id` / `transferId`) and that
 * the frame's authenticated origin equals that request's expected principal and agent
 * instance. An unmatched or mis-originated response MUST be dropped and audited.
 */
export function isCorrelatedResponse(message: ApplicationMessage): boolean {
  return CORRELATED_RESPONSE_TYPES[message.type] === true;
}

/**
 * Opt-in for hosts whose seats are unprivileged (`message` only): `AGENTLINX_FILES_VIA_MESSAGE=1`
 * on the hub and on the receiving seat lets a peer that holds `message` send a file, which then
 * obeys the same grants and holds as a message. Off by default: without it a file needs the
 * receiver's own `fileInbox` grant, as before. It never widens exec or reads, and the receiver
 * still quarantines, size-caps and hash-checks every transfer.
 */
export function filesViaMessage(): boolean {
  return getOption<boolean>("filesViaMessage");
}

export function requiredPermission(message: ApplicationMessage): RequiredCapability {
  if (isCorrelatedResponse(message)) return "correlated";

  switch (message.type) {
    case "chat":
    case "direct_message":
      return "message";
    case "compact_request":
      return "compact";
    case "file_offer":
    case "file_chunk":
      return filesViaMessage() ? "message" : "fileInbox";
    case "rpc_request": {
      switch (message.action) {
        case "exec":
          return "execRequest";
        case "system_status":
        case "presence_list":
        case "receipt_get":
          return "observe";
        // A member speaks for itself: its own presence, and the word that it read a message.
        case "presence_publish":
        case "receipt_update":
          return "message";
        case "thread_held":
        // Read snapshots (S5a): sibling-only at the owner gate, but a paired peer must
        // still clear a base capability first so a NO_PERMISSIONS caller is refused here and
        // the refusal is audited before the owner gate ever runs.
        case "snapshot_status":
        case "snapshot_peers":
        case "snapshot_presence":
        case "snapshot_receipt":
        case "snapshot_held":
        case "snapshot_devices":
          return "observe";
        case "thread_release":
        case "thread_deny":
        case "thread_resume":
        // S5b write verbs and S10b's pairing snapshot: identity decisions (invite minting,
        // pairing approval/denial and the read of the pending queue) and device revocation sit
        // with the thread decisions in the execRequest bucket; a paired peer that is not the
        // hub's own device must still clear a base capability, and the one that can send as
        // the owner needs message.
        case "pairing_accept":
        case "pairing_deny":
        case "snapshot_pairing":
        case "invite_create":
        case "device_revoke":
        case "device_permissions":
        case "device_rename":
          return "execRequest";
        case "message_send":
          return "message";
        case "git_status":
        case "git_log":
        case "list_dir":
          return "inspectMetadata";
        case "read_file":
        case "search_text":
          return "readContent";
        case "git_diff":
          return "readDiff";
        default:
          return "inspectMetadata";
      }
    }
    case "status_update":
    default:
      return "observe";
  }
}

export function isActionPermitted(
  permissions: DevicePermissions | undefined,
  message: ApplicationMessage,
): { permitted: boolean; required: RequiredCapability; reason?: string } {
  const req = requiredPermission(message);

  // Correlated responses are gated by the dispatcher's pending-request table, never by
  // a standing capability. See isCorrelatedResponse for the invariant this relies on.
  if (req === "correlated") {
    return { permitted: true, required: req };
  }

  if (!permissions) {
    return { permitted: false, required: req, reason: "No device permissions attached to connection" };
  }

  const granular = permissions[req];
  if (granular === true) {
    return { permitted: true, required: req };
  }

  // Denial wins over the legacy alias: an explicit `false` on the granular capability is
  // authoritative and can never be overridden by `inspect: true`.
  if (granular === false) {
    return {
      permitted: false,
      required: req,
      reason: `Permission denied: "${req}" is explicitly denied for this device`,
    };
  }

  // Legacy `inspect` alias, positive direction only: honored solely when the granular
  // capability is unset, i.e. a paired-device record predating granular capabilities.
  if (
    permissions.inspect === true &&
    (req === "inspectMetadata" || req === "readContent" || req === "readDiff")
  ) {
    return { permitted: true, required: req };
  }

  return {
    permitted: false,
    required: req,
    reason: `Permission denied: action requires "${req}" capability, which is not granted to this device`,
  };
}

export function bindMessageOrigin(
  message: ApplicationMessage,
  ctx: ConnectionContext,
): ApplicationMessage {
  // Enforce authoritative origin from authenticated TLS connection
  return {
    ...message,
    from: ctx.displayName,
    originPrincipalId: ctx.principalId,
    // `agentInstanceId`, not a hypothetical `agentId`: the hello handler writes
    // `ctx.agentInstanceId`, and a second near-identical field that nothing ever assigns is how
    // the agent-instance half of this attestation silently went out as `undefined`.
    originAgentId: ctx.agentInstanceId,
  };
}

export function createExecGrant(
  principalId: string,
  agentInstanceId: string,
  displayName: string,
  options: {
    workspaceId?: string;
    command?: string;
    durationMs?: number;
    maxUses?: number;
    onExpire?: (grant: ExecGrant) => void;
    /**
     * State root whose `link.json` supplies `grantDefaultMs` when `durationMs` is omitted.
     * Threaded exactly like `identity.ts`: a caller against a temp directory must not pick up
     * the operator's real `~/.omp`.
     */
    customOmpDir?: string;
    /**
     * Must be explicitly `true` to create a grant with NO command digest. An undigested grant
     * authorises any command the peer chooses, because `checkAndConsumeExecGrant` can only
     * compare a digest that exists. Callers that mean a bound grant pass `command`; callers
     * that knowingly mean "anything" pass `allowUnboundCommand: true`. Anything else is a
     * caller bug and throws rather than silently widening the grant.
     */
    allowUnboundCommand?: boolean;
  } = {},
): ExecGrant {
  if (!(typeof options.command === "string" && options.command.trim()) && options.allowUnboundCommand !== true) {
    throw new Error(
      "createExecGrant: a grant without a command digest authorises ANY command the peer "
      + "chooses for the grant's lifetime. Pass `command` for a bound grant, or "
      + "`allowUnboundCommand: true` to mean it.",
    );
  }
  // Trim before digesting, so a whitespace-only `command` is read as "no command" rather than
  // as a binding to the empty string — which would match nothing useful and say nothing true.
  const boundCommand = typeof options.command === "string" ? options.command.trim() : "";
  // Replace only this agent instance's grant; sibling terminals on the same device keep theirs.
  revokeGrantsForPrincipal(principalId, agentInstanceId, "Replaced by new grant");

  const key = `${principalId}::${agentInstanceId}`;
  const grantId = `grant-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  // Config, not a constant: `grantDefaultMs` is an operator tunable. Grant creation is a
  // human-paced event and `getTimings` is memoised per directory, so this is not a hot read.
  const durationMs = options.durationMs ?? getTimings(options.customOmpDir).grantDefaultMs;
  const maxUses = options.maxUses ?? DEFAULT_GRANT_MAX_USES;
  const commandDigest = boundCommand
    ? crypto.createHash("sha256").update(boundCommand).digest("hex")
    : undefined;

  const grant: ExecGrant = {
    grantId,
    principalId,
    agentInstanceId,
    displayName,
    workspaceId: options.workspaceId || "*",
    commandDigest,
    createdAt: Date.now(),
    expiresAt: Date.now() + durationMs,
    remainingUses: maxUses,
  };

  grant.timer = setTimeout(() => {
    // Only expire the grant still registered under this key; a replacement grant for the
    // same agent instance must never be torn down by its predecessor's timer.
    if (activeExecGrants.get(key) !== grant) return;
    activeExecGrants.delete(key);
    appendAuditLog({
      type: "grant_expired",
      timestamp: Date.now(),
      grantId,
      principalId,
      agentInstanceId,
    });
    if (options.onExpire) options.onExpire(grant);
  }, durationMs);

  activeExecGrants.set(key, grant);

  appendAuditLog({
    type: "grant_created",
    timestamp: Date.now(),
    grantId,
    principalId,
    agentInstanceId,
    displayName,
    workspaceId: grant.workspaceId,
    commandDigest,
    // Stated, not implied by a missing key: this grant authorises any command the peer chooses,
    // and both receipt renderers print it that way.
    unbound: commandDigest ? undefined : true,
    maxUses,
    expiresAt: grant.expiresAt,
  });

  return grant;
}

export function checkAndConsumeExecGrant(
  principalId: string,
  agentInstanceId: string,
  workspaceId?: string,
  command?: string,
): { allowed: boolean; reason?: string; grant?: ExecGrant } {
  const key = `${principalId}::${agentInstanceId}`;
  const grant = activeExecGrants.get(key);
  if (!grant) {
    return {
      allowed: false,
      reason: "No active execution grant found for this agent instance. Use /link grant to authorize execution.",
    };
  }

  if (Date.now() > grant.expiresAt) {
    clearTimeout(grant.timer);
    activeExecGrants.delete(key);
    appendAuditLog({
      type: "grant_expired",
      timestamp: Date.now(),
      grantId: grant.grantId,
      principalId,
      agentInstanceId,
    });
    return { allowed: false, reason: "Execution grant has expired" };
  }

  if (grant.remainingUses <= 0) {
    clearTimeout(grant.timer);
    activeExecGrants.delete(key);
    return { allowed: false, reason: "Execution grant has no remaining uses" };
  }

  // Strictly enforce workspace confinement if grant is confined to specific workspace
  if (grant.workspaceId !== "*") {
    if (!workspaceId || grant.workspaceId !== workspaceId) {
      return {
        allowed: false,
        reason: `Execution grant is confined to workspace "${grant.workspaceId}", requested "${workspaceId || "unspecified"}"`,
      };
    }
  }

  // Strictly enforce command digest matching if grant was bound to a specific command
  if (grant.commandDigest) {
    if (!command) {
      return { allowed: false, reason: "Execution grant is bound to a specific command, none provided" };
    }
    const digest = crypto.createHash("sha256").update(command.trim()).digest("hex");
    if (digest !== grant.commandDigest) {
      return {
        allowed: false,
        reason: "Command does not match the approved command bound to this execution grant",
      };
    }
  }

  grant.remainingUses--;

  appendAuditLog({
    type: "grant_used",
    timestamp: Date.now(),
    grantId: grant.grantId,
    principalId,
    agentInstanceId,
    remainingUses: grant.remainingUses,
    workspaceId,
    command: command ? sanitizePeerText(String(command).slice(0, 32)) : undefined,
  });

  if (grant.remainingUses <= 0) {
    clearTimeout(grant.timer);
    activeExecGrants.delete(key);
  }

  return { allowed: true, grant };
}

/**
 * Revokes grants for a device principal. Omitting `agentInstanceId` revokes every agent
 * instance of that principal (device-wide revocation, e.g. unpairing); passing one
 * revokes just that terminal and leaves sibling terminals on the same device intact.
 */
export function revokeGrantsForPrincipal(
  principalId: string,
  agentInstanceId?: string,
  reason = "Manual revocation",
): number {
  let revoked = 0;
  for (const [key, grant] of activeExecGrants) {
    if (grant.principalId !== principalId) continue;
    if (agentInstanceId !== undefined && grant.agentInstanceId !== agentInstanceId) continue;
    clearTimeout(grant.timer);
    activeExecGrants.delete(key);
    appendAuditLog({
      type: "grant_revoked",
      timestamp: Date.now(),
      grantId: grant.grantId,
      principalId,
      agentInstanceId: grant.agentInstanceId,
      reason,
    });
    revoked++;
  }
  return revoked;
}

export function revokeAllGrants(reason = "System revocation"): number {
  const count = activeExecGrants.size;
  for (const grant of activeExecGrants.values()) {
    clearTimeout(grant.timer);
    appendAuditLog({
      type: "grant_revoked",
      timestamp: Date.now(),
      grantId: grant.grantId,
      principalId: grant.principalId,
      agentInstanceId: grant.agentInstanceId,
      reason,
    });
  }
  activeExecGrants.clear();
  return count;
}

export function getActiveGrants(): ExecGrant[] {
  return Array.from(activeExecGrants.values());
}

export function updateDevicePermissions(
  fingerprint: string,
  updates: Partial<DevicePermissions>,
  customOmpDir?: string,
): boolean {
  const device = getPairedDevice(fingerprint, customOmpDir);
  if (!device) return false;
  device.permissions = {
    ...device.permissions,
    ...updates,
  };
  savePairedDevice(device, customOmpDir);
  return true;
}
