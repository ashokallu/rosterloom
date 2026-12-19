// Canonical resource identity, aliasing and overlap (Phase 4 design, section 4).
//
// Canonical resources are JSON-serializable private store data: fs identities
// carry path segments, so never display them. Errors never carry input values.
// Anything that cannot be identified is treated as conflicting.

import { createHash } from "node:crypto";
import * as nodeFs from "node:fs/promises";

export const RESOURCE_CLASSES = Object.freeze(["fs", "git-ref", "output", "test", "ext", "provider"]);
export const ACCESS_MODES = Object.freeze(["ordinary-read", "stable-read", "write"]);

const CANONICAL = 1;
const MAX_LINK_HOPS = 40;
const DEFAULT_MAX_ENTRIES = 200_000;
const WALK_BATCH = 64;
// Filesystems whose mount-table location identifies an object. Everything else
// (overlay, fuse, network, pseudo) has no reliable translation.
const TRANSLATABLE = new Set([
  "bcachefs", "btrfs", "devtmpfs", "exfat", "ext2", "ext3", "ext4", "f2fs",
  "ntfs3", "ramfs", "tmpfs", "vfat", "xfs", "zfs",
]);

export class ResourceIdentityError extends Error {
  constructor(message) {
    super(message);
    this.name = "ResourceIdentityError";
    this.code = "resource-invalid";
  }
}

function reject(message) {
  throw new ResourceIdentityError(message);
}

function digest(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// Case and Unicode behaviour of the target filesystem is unknown, so names are
// compared folded.
function fold(name) {
  return name.normalize("NFD").toUpperCase().toLowerCase().normalize("NFC");
}

function text(value, label) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) reject(`${label} is required`);
  return value;
}

function seal(body) {
  return { canonical: CANONICAL, ...body, fingerprint: digest(body) };
}

function segments(value) {
  return value.split("/").filter((part) => part !== "" && part !== ".");
}

function within(prefix, target) {
  return prefix === "/" || target === prefix || target.startsWith(`${prefix}/`);
}

function unescapeMount(value) {
  return value.replace(/\\([0-7]{3})/g, (_match, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
}

function parseMountInfo(source) {
  const mounts = [];
  for (const line of source.split("\n")) {
    if (line === "") continue;
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    if (separator < 0 || fields.length <= separator + 1) return null;
    mounts.push({
      id: fields[0],
      parent: fields[1],
      device: fields[2],
      root: unescapeMount(fields[3]),
      point: unescapeMount(fields[4]),
      type: fields[separator + 1],
    });
  }
  return mounts.length ? mounts : null;
}

// Follow the mount tree the way path lookup does, so stacked and shadowed
// mounts resolve to the visible one. Returns null when ambiguous.
function visibleMount(mounts, target) {
  const slash = mounts.filter((mount) => mount.point === "/");
  const roots = slash.filter((mount) => !slash.some((other) => other !== mount && other.id === mount.parent));
  if (roots.length !== 1) return null;
  let current = roots[0];
  for (let step = 0; step <= mounts.length; step += 1) {
    const children = mounts.filter(
      (mount) => mount !== current && mount.parent === current.id && within(mount.point, target),
    );
    if (!children.length) return current;
    const shortest = Math.min(...children.map((mount) => mount.point.length));
    const next = children.filter((mount) => mount.point.length === shortest);
    if (next.length !== 1) return null;
    current = next[0];
  }
  return null;
}

function translate(mount, target) {
  const rest = mount.point === "/" ? target : target.slice(mount.point.length);
  return { device: mount.device, path: [...segments(mount.root), ...segments(rest)].map(fold) };
}

class Unidentified extends Error {}

function statFailure(error) {
  if (error?.code === "ENOTDIR") reject("path traverses a non-directory");
  if (error?.code === "ENAMETOOLONG") reject("path name is too long");
  throw new Unidentified();
}

// Physical resolution, one component at a time, including dangling links.
async function resolvePath(input, io) {
  const queue = segments(input);
  const names = [];
  const stats = [await io.lstat("/", { bigint: true }).catch(statFailure)];
  const missing = [];
  let hops = 0;
  while (queue.length) {
    const name = queue.shift();
    if (name === "..") {
      if (missing.length) reject("path traverses a missing directory");
      if (names.length) {
        names.pop();
        stats.pop();
      }
      continue;
    }
    if (missing.length) {
      missing.push(name);
      continue;
    }
    const next = `/${[...names, name].join("/")}`;
    let stat;
    try {
      stat = await io.lstat(next, { bigint: true });
    } catch (error) {
      if (error?.code !== "ENOENT") statFailure(error);
      missing.push(name);
      continue;
    }
    if (stat.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_LINK_HOPS) reject("path has too many symbolic links");
      const target = await io.readlink(next).catch(statFailure);
      if (target.startsWith("/")) {
        names.length = 0;
        stats.length = 1;
      }
      queue.unshift(...segments(target));
      continue;
    }
    if (!stat.isDirectory() && queue.length) reject("path traverses a non-directory");
    names.push(name);
    stats.push(stat);
  }
  return { resolved: `/${names.join("/")}`, stats, missing };
}

// Record every multiply linked file below a directory claim.
async function hardLinks(root, io, maxEntries) {
  const linked = new Set();
  const visited = new Set();
  const pending = [root];
  let entries = 0;
  let complete = true;
  while (pending.length) {
    const directory = pending.pop();
    let children;
    try {
      const stat = await io.lstat(directory, { bigint: true });
      const object = `${stat.dev}:${stat.ino}`;
      if (visited.has(object)) continue;
      visited.add(object);
      children = await io.readdir(directory, { withFileTypes: true });
    } catch {
      complete = false;
      continue;
    }
    entries += children.length;
    if (entries > maxEntries) {
      complete = false;
      break;
    }
    const files = [];
    for (const child of children) {
      const full = `${directory === "/" ? "" : directory}/${child.name}`;
      if (child.isDirectory()) pending.push(full);
      else if (!child.isSymbolicLink()) files.push(full);
    }
    for (let start = 0; start < files.length; start += WALK_BATCH) {
      await Promise.all(files.slice(start, start + WALK_BATCH).map(async (file) => {
        try {
          const stat = await io.lstat(file, { bigint: true });
          if (stat.nlink > 1n) linked.add(`${stat.dev}:${stat.ino}`);
        } catch {
          complete = false;
        }
      }));
    }
  }
  return { linked: [...linked].sort(), complete };
}

async function fsIdentity(input, context, { walk = true } = {}) {
  text(input, "path");
  if (!input.startsWith("/")) reject("path must be absolute");
  const unknown = () => seal({ class: "fs", unknown: true, request: digest(input) });
  let found;
  try {
    found = await resolvePath(input, context.io);
  } catch (error) {
    if (error instanceof Unidentified) return unknown();
    throw error;
  }
  const { resolved, stats, missing } = found;
  const mounts = await context.mounts();
  const mount = mounts && visibleMount(mounts, resolved);
  if (!mount || !TRANSLATABLE.has(mount.type)) return unknown();

  const last = stats.at(-1);
  const kind = missing.length ? "missing" : last.isDirectory() ? "directory" : last.isFile() ? "file" : "other";
  const primary = translate(mount, resolved);
  primary.path.push(...missing.map(fold));
  const locations = [primary];
  let links = { linked: [], complete: true };
  if (kind === "directory") {
    // A subtree mounted below the claim is part of it.
    for (const nested of mounts) {
      if (nested.point === resolved || !within(resolved, nested.point)) continue;
      if (!TRANSLATABLE.has(nested.type)) return unknown();
      locations.push(translate(nested, nested.point));
    }
    if (walk) links = await hardLinks(resolved, context.io, context.maxEntries);
  }
  const chain = stats.map((stat) => `${stat.dev}:${stat.ino}`);
  return seal({
    class: "fs",
    kind,
    object: chain.at(-1),
    chain,
    missing: missing.map(fold),
    locations,
    multiplyLinked: kind !== "directory" && kind !== "missing" && last.nlink > 1n,
    linked: links.linked,
    linksComplete: links.complete,
  });
}

async function gitRefIdentity(resource, context) {
  const ref = text(resource.ref, "ref");
  if (ref !== "*") {
    const parts = ref.split("/");
    if (parts[0] !== "refs" || parts.length < 2 || parts.some((part) => part === "" || part === "." || part === "..")
      || /[\s~^:?*[\\]/.test(ref)) reject("ref is not a full ref name");
  }
  const gitDir = await fsIdentity(resource.gitDir, context, { walk: false });
  if (!gitDir.unknown) {
    if (gitDir.kind !== "directory") reject("git directory is not a directory");
    // A linked worktree's private directory would split one repository in two.
    const marker = await context.io.lstat(`${resource.gitDir}/commondir`).then(() => true, () => false);
    if (marker) reject("git directory is not the shared directory");
  }
  return seal({ class: "git-ref", gitDir, ref: ref === "*" ? ref : fold(ref) });
}

async function targetIdentities(targets, context) {
  if (!Array.isArray(targets)) reject("targets must be a list");
  const identities = [];
  for (const target of targets) identities.push(await fsIdentity(target, context));
  return identities;
}

async function outputIdentity(resource, context) {
  const producer = text(resource.producer, "producer");
  const artifact = text(resource.artifact, "artifact");
  const targets = await targetIdentities(resource.targets, context);
  if (!targets.length) reject("output targets are required");
  return seal({ class: "output", producer, artifact, targets });
}

function testSlot(slot) {
  const { type, value } = slot ?? {};
  if (type === "port") {
    const port = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    if (!Number.isInteger(port) || port < 1 || port > 65535) reject("port is invalid");
    return { slot: { type, key: String(port) }, paths: [] };
  }
  if (type === "display") {
    const name = fold(text(value, "display"));
    const local = /^(?:unix|localhost)?:(\d+)(?:\.\d+)?$/.exec(name);
    return { slot: { type, key: local ? `:${Number(local[1])}` : name }, paths: [] };
  }
  if (type === "database") return { slot: { type, key: fold(text(value, "database")) }, paths: [] };
  // A profile is identified by its directory, not by the spelling of its path.
  if (type === "browser-profile") return { slot: { type, key: null }, paths: [text(value, "profile path")] };
  return reject("test slot type is unsupported");
}

async function testIdentity(resource, context) {
  const environment = fold(text(resource.environment, "environment"));
  const declared = resource.slot === undefined || resource.slot === null ? null : testSlot(resource.slot);
  const extra = resource.targets ?? [];
  if (!Array.isArray(extra)) reject("targets must be a list");
  const targets = await targetIdentities([...(declared?.paths ?? []), ...extra], context);
  return seal({ class: "test", environment, slot: declared?.slot ?? null, targets });
}

async function externalIdentity(resource, context) {
  const service = fold(text(resource.service, "service"));
  const request = {
    service,
    account: text(resource.account, "account"),
    project: resource.project === undefined ? null : text(resource.project, "project"),
    resource: text(resource.resource, "resource"),
  };
  const version = resource.version === undefined || resource.version === null ? null : String(resource.version);
  let objectDigest = null;
  if (context.resolveExternal) {
    try {
      const found = await context.resolveExternal({ ...request });
      if (typeof found?.objectId === "string" && found.objectId) objectDigest = digest("ext", service, found.objectId);
    } catch {
      objectDigest = null;
    }
  }
  return seal({
    class: "ext",
    service,
    accountDigest: digest("account", service, request.account),
    requestDigest: digest("request", service, request.project, request.resource),
    objectDigest,
    version,
  });
}

function providerIdentity(resource) {
  const slot = resource.slot ?? null;
  if (slot !== null && (!Number.isInteger(slot) || slot < 0)) reject("provider slot is invalid");
  return seal({
    class: "provider",
    accountDigest: digest("account", "provider", text(resource.account, "account")),
    group: fold(text(resource.group, "serialization group")),
    slot,
  });
}

/**
 * Resolve a declared resource to its canonical identity.
 *
 * Call it again at every commitment point and compare with identityChanged().
 *
 * dependencies: { fs, readMountInfo, resolveExternal, maxEntries }, all optional.
 */
export async function canonicalize(resource, dependencies = {}) {
  if (!resource || typeof resource !== "object" || "canonical" in resource) reject("resource declaration is required");
  const io = dependencies.fs ?? nodeFs;
  const readMountInfo = dependencies.readMountInfo ?? (() => nodeFs.readFile("/proc/self/mountinfo", "utf8"));
  let table;
  const context = {
    io,
    maxEntries: dependencies.maxEntries ?? DEFAULT_MAX_ENTRIES,
    resolveExternal: dependencies.resolveExternal,
    mounts() {
      table ??= Promise.resolve().then(readMountInfo).then(parseMountInfo).catch(() => null);
      return table;
    },
  };
  switch (resource.class) {
    case "fs": return fsIdentity(resource.path, context);
    case "git-ref": return gitRefIdentity(resource, context);
    case "output": return outputIdentity(resource, context);
    case "test": return testIdentity(resource, context);
    case "ext": return externalIdentity(resource, context);
    case "provider": return providerIdentity(resource);
    default: return reject("resource class is unsupported");
  }
}

function isFs(value) {
  if (value?.canonical !== CANONICAL || value.class !== "fs") return false;
  if (value.unknown === true) return true;
  return typeof value.object === "string" && Array.isArray(value.chain) && Array.isArray(value.missing)
    && Array.isArray(value.linked) && typeof value.linksComplete === "boolean" && Array.isArray(value.locations)
    && value.locations.length > 0
    && value.locations.every((location) => typeof location?.device === "string" && Array.isArray(location.path));
}

export function isCanonicalResource(value) {
  if (value?.canonical !== CANONICAL || typeof value.fingerprint !== "string") return false;
  switch (value.class) {
    case "fs": return isFs(value);
    case "git-ref": return typeof value.ref === "string" && isFs(value.gitDir);
    case "output": return typeof value.producer === "string" && typeof value.artifact === "string"
      && Array.isArray(value.targets) && value.targets.length > 0 && value.targets.every(isFs);
    case "test": return typeof value.environment === "string" && value.slot !== undefined
      && Array.isArray(value.targets) && value.targets.every(isFs);
    case "ext": return typeof value.service === "string" && value.objectDigest !== undefined;
    case "provider": return typeof value.accountDigest === "string" && typeof value.group === "string"
      && (value.slot === null || Number.isInteger(value.slot));
    default: return false;
  }
}

function related(left, right) {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function linkedObjects(value) {
  return value.multiplyLinked ? [value.object] : value.linked;
}

function hardLinkOverlap(left, right) {
  const rightObjects = new Set(linkedObjects(right));
  if (linkedObjects(left).some((object) => rightObjects.has(object))) return true;
  const devices = new Set(right.locations.map((location) => location.device));
  if (!left.locations.some((location) => devices.has(location.device))) return false;
  const exposed = (value) => !value.linksComplete || linkedObjects(value).length > 0;
  return (!left.linksComplete && exposed(right)) || (!right.linksComplete && exposed(left));
}

function fsOverlap(left, right) {
  if (left.unknown || right.unknown) return true;
  if (left.object === right.object && related(left.missing, right.missing)) return true;
  if (!left.missing.length && right.chain.includes(left.object)) return true;
  if (!right.missing.length && left.chain.includes(right.object)) return true;
  if (left.locations.some((a) => right.locations.some((b) => a.device === b.device && related(a.path, b.path)))) {
    return true;
  }
  return hardLinkOverlap(left, right);
}

function fileTargets(value) {
  if (value.class === "fs") return [value];
  if (value.class === "git-ref") return [value.gitDir];
  return value.targets ?? [];
}

function sameRepository(left, right) {
  return left.unknown || right.unknown || left.object === right.object;
}

/** Whether two canonical resources can affect one another. Invalid input conflicts. */
export function overlaps(a, b) {
  if (!isCanonicalResource(a) || !isCanonicalResource(b)) return true;
  if (a.class === b.class) {
    switch (a.class) {
      case "git-ref":
        return sameRepository(a.gitDir, b.gitDir) && (a.ref === "*" || b.ref === "*" || a.ref === b.ref
          // Git cannot hold a ref and another ref nested under it.
          || a.ref.startsWith(`${b.ref}/`) || b.ref.startsWith(`${a.ref}/`));
      case "output":
        if (a.producer === b.producer && a.artifact === b.artifact) return true;
        break;
      case "test":
        if (a.environment === b.environment) {
          if (!a.slot || !b.slot) return true;
          if (a.slot.type === b.slot.type && a.slot.key !== null && a.slot.key === b.slot.key) return true;
        }
        break;
      case "ext":
        if (a.service !== b.service) return false;
        // An unresolved name may be any object of the service.
        return a.objectDigest === null || b.objectDigest === null || a.objectDigest === b.objectDigest;
      case "provider":
        return a.accountDigest === b.accountDigest && a.group === b.group
          && (a.slot === null || b.slot === null || a.slot === b.slot);
      default:
        break;
    }
  }
  const right = fileTargets(b);
  return fileTargets(a).some((left) => right.some((other) => fsOverlap(left, other)));
}

/** True when a rechecked identity differs (S02.c:stale). Invalid input counts as changed. */
export function identityChanged(previous, current) {
  return !isCanonicalResource(previous) || !isCanonicalResource(current)
    || previous.fingerprint !== current.fingerprint;
}

/** Held-versus-requested compatibility (C7.2). Unrecognized modes count as write. */
export function compatible(held, requested) {
  const holder = ACCESS_MODES.includes(held) ? held : "write";
  const wanted = ACCESS_MODES.includes(requested) ? requested : "write";
  if (holder === "ordinary-read") return { allowed: true, unstable: false };
  if (holder === "stable-read") return { allowed: wanted !== "write", unstable: false };
  const allowed = wanted === "ordinary-read";
  return { allowed, unstable: allowed };
}

/** Capacity key of a canonical provider resource. */
export function providerKey(resource) {
  if (!isCanonicalResource(resource) || resource.class !== "provider") reject("provider resource is required");
  return `${resource.accountDigest}/${resource.group}`;
}
