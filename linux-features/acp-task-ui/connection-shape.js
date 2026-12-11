"use strict";

// Connection shape adapter.
//
// The Desktop app-server registry hands out one object per host id. Older
// Desktop builds registered the raw app-server connection itself; current
// builds register a public client facade that wraps it. The facade does not
// carry the raw connection's identity surface (`isLocalAppServerConnection()`,
// `disposed`, `connection`), so the task-list host can no longer read the raw
// shape straight out of the registry.
//
// `adaptConnection()` projects either shape onto the contract this feature
// needs, and refuses anything it cannot prove:
//
//   hostId                            the host id ("local")
//   hostConfig                        the host configuration
//   isLocalAppServerConnection()      true only for the local host
//   disposed                          true once the host is gone
//   connection                        transport identity, replaced on reconnect
//   captureRequestLifetime()          lease that throws once the transport retires
//   registerInternalNotificationHandler(handler, options)
//   readThread(id, options)
//   resumeThread(id, options, beforeSendRequest)
//   sendAppServerRequest(method, params, beforeSendRequest, options)
//   listThreadTurns(id, options)      only when the facade exposes it
//
// The adapter is idempotent: an already adapted connection is returned as is,
// so callers may adapt at every entry point without changing identity.

// The raw connection exposes its own identity surface.
function isRawConnection(connection) {
  return typeof connection.isLocalAppServerConnection === "function" &&
    typeof connection.captureRequestLifetime === "function" &&
    typeof connection.registerInternalNotificationHandler === "function";
}

// The public client facade exposes the connection lifecycle instead.
function isFacade(connection) {
  return typeof connection.getConnectionState === "function" &&
    typeof connection.captureRequestLifetime === "function" &&
    typeof connection.registerInternalNotificationHandler === "function";
}

function facadeIsLocal(facade) {
  if (typeof facade.isLocal === "boolean") return facade.isLocal;
  const config = facade.hostConfig;
  return !!config && typeof config === "object" && config.kind === "local";
}

function isCurrentLifetime(lifetime) {
  if (typeof lifetime !== "function") return false;
  try {
    const result = lifetime();
    if (result === undefined || result === true) return true;
    if (result != null && typeof result.then === "function") {
      Promise.resolve(result).catch(() => {});
    }
  } catch {}
  return false;
}

function adaptFacade(facade) {
  let lifetime = null;
  let transport = null;
  const shim = {
    hostId: facade.hostId,
    hostConfig: facade.hostConfig,
    get isLocal() { return facade.isLocal === true; },
    get disposed() {
      try { return facade.getConnectionState() === "disconnected"; } catch { return true; }
    },
    get connection() {
      // Keep the transport marker only while its captured request is current.
      if (isCurrentLifetime(lifetime)) return transport;
      try {
        lifetime = facade.captureRequestLifetime();
      } catch {
        lifetime = null;
      }
      transport = isCurrentLifetime(lifetime) ? {} : null;
      return transport;
    },
    captureRequestLifetime: () => facade.captureRequestLifetime(),
    registerInternalNotificationHandler: (handler, options) => facade.registerInternalNotificationHandler(handler, options),
    readThread: typeof facade.readThread === "function"
      ? (id, options) => facade.readThread(id, options)
      : undefined,
    resumeThread: typeof facade.resumeThread === "function"
      ? (id, options, beforeSendRequest) => facade.resumeThread(id, options, beforeSendRequest)
      : undefined,
    sendAppServerRequest: typeof facade.sendAppServerRequest === "function"
      ? (method, params, beforeSendRequest, options) => facade.sendAppServerRequest(method, params, beforeSendRequest, options)
      : undefined,
    listThreadTurns: typeof facade.listThreadTurns === "function"
      ? (id, options) => facade.listThreadTurns(id, options)
      : undefined,
    getLocalProcessId: () => (typeof facade.getLocalProcessId === "function" ? facade.getLocalProcessId() : null),
  };
  shim.isLocalAppServerConnection = () => shim.hostId === "local" && facadeIsLocal(facade);
  return shim;
}

function adaptConnection(connection) {
  if (!connection || typeof connection !== "object") return null;
  if (isRawConnection(connection)) return connection;
  if (!isFacade(connection)) return null;
  return adaptFacade(connection);
}

// True only for a proven local connection that is still live.
function isLocalConnection(connection) {
  const adapted = adaptConnection(connection);
  if (!adapted) return false;
  if (adapted.hostId !== "local") return false;
  if (typeof adapted.isLocalAppServerConnection !== "function") return false;
  if (adapted.isLocalAppServerConnection() !== true) return false;
  if (adapted.disposed) return false;
  return !!adapted.connection;
}

module.exports = { adaptConnection, isLocalConnection };
