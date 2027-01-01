// Host-owned output persistence. Provider notifications are observations; only
// a successful flush acknowledges durability. A final is never inferred.
import { createHash } from 'node:crypto';
const hashText = (text) => createHash('sha256').update(text).digest('hex');
const failure = (code, message) => Object.assign(new Error(message), { code });
const durableReceipt = value => value?.durable === true && Number.isSafeInteger(value.seq) && value.seq > 0 &&
  typeof value.hash === 'string' && value.hash.length === 64 && /^[a-f0-9]{64}$/u.test(value.hash);
const HIGH = code => code >= 0xD800 && code <= 0xDBFF;
const LOW = code => code >= 0xDC00 && code <= 0xDFFF;
const OUTPUT_LIMIT_BYTES = 16 * 1024 * 1024;
const FLUSH_TARGET_BYTES = 64 * 1024;
const QUEUED_BATCH_BYTES = 192 * 1024;
const PENDING_SURROGATE_BYTES = 3;
function splitUnicode(text, pendingHighSurrogate) {
  const combined = pendingHighSurrogate + text;
  let end = combined.length;
  const carriesHigh = end > 0 && HIGH(combined.charCodeAt(end - 1));
  if (carriesHigh) end--;
  for (let index = 0; index < end; index++) {
    const code = combined.charCodeAt(index);
    if (HIGH(code)) {
      if (index + 1 >= end || !LOW(combined.charCodeAt(index + 1)))
        throw failure('OUTPUT_INVALID', 'Output contains an unpaired UTF-16 surrogate');
      index++;
    } else if (LOW(code)) {
      throw failure('OUTPUT_INVALID', 'Output contains an unpaired UTF-16 surrogate');
    }
  }
  return { complete: combined.slice(0, end), pending: carriesHigh ? combined.slice(-1) : '' };
}
// Every streaming session writes to one journal behind one lock. Few streams
// keep the short interval. As more turns stream at once each one batches for
// longer, so their combined write rate stays below what the lock can serve.
// Only an uninterrupted stream uses the longer interval: once text pauses, the
// batch is written after the short one. A turn settles only after its output is
// durable, so its end must not wait for the longer interval.
export const OUTPUT_FLUSH_MIN_MS = 250;
export const OUTPUT_FLUSH_MAX_MS = 2_000;
const OUTPUT_FLUSH_PER_STREAM_MS = 50;
export function outputFlushIntervalMs(streams) {
  return Math.min(OUTPUT_FLUSH_MAX_MS, Math.max(OUTPUT_FLUSH_MIN_MS, streams * OUTPUT_FLUSH_PER_STREAM_MS));
}
export function createOutputSink({ childId, promptMessageId, jobId, persist, onDurableProgress,
  maxPendingBytes = 8 * 1024 * 1024, flushIntervalMs = OUTPUT_FLUSH_MIN_MS } = {}) {
  if (![childId,promptMessageId,jobId].every((value) => typeof value === 'string' && value.length > 0) || typeof persist !== 'function') throw new TypeError('Exact output sink identity and persistence callback required');
  let ordinal = 0, flushedThrough = 0, receivedBytes = 0, completeUnits = 0, pendingBytes = 0, queuedBytes = 0;
  let timer = null, tail = Promise.resolve(), error = null, state = 'open';
  let acceptedPushes = 0, flushRequested = false;
  let scheduledBatches = 0, durabilityGap = false, terminalDurable = false;
  let terminalComplete = false, lateOutput = false, outputRejection = null;
  let queued = []; const digest = createHash('sha256');
  // A bounded in-memory tail of the newest output. The durable journal keeps
  // everything, but only this window can be served live without a journal
  // scan, and it is the only window a bounded delta may carry.
  const TAIL_CAP_BYTES = 8 * 1024;
  const outputTail = []; let outputTailBytes = 0;
  // The newest bytes of `text` that fit `maxBytes`, cut on a UTF-8 boundary.
  function tailWithinBytes(text, maxBytes) {
    const buffer = Buffer.from(text, 'utf8');
    if (buffer.length <= maxBytes) return text;
    let start = buffer.length - maxBytes;
    while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
    return buffer.subarray(start).toString('utf8');
  }
  function rememberTail(ordinal, text) {
    outputTail.push({ ordinal, text });
    outputTailBytes += Buffer.byteLength(text);
    // Whole fragments are dropped oldest first. A single oversized fragment
    // keeps only its newest bytes, so the window never holds more than the cap
    // even when one turn produces a very large reply.
    while (outputTail.length > 1 && outputTailBytes > TAIL_CAP_BYTES)
      outputTailBytes -= Buffer.byteLength(outputTail.shift().text);
    if (outputTail.length === 1 && outputTailBytes > TAIL_CAP_BYTES) {
      const only = outputTail[0];
      only.text = tailWithinBytes(only.text, TAIL_CAP_BYTES);
      only.truncatedPrefix = true;
      outputTailBytes = Buffer.byteLength(only.text);
    }
  }
  // A provider may split a UTF-16 surrogate pair across notifications. Keep
  // the last high surrogate out of the digest and fragments until its low half
  // arrives; persist a separate pending record so a crash cannot lose it.
  let pendingHighSurrogate = '', pendingDurable = false;
  let batch = null;
  const batchPromise = () => {
    if (!batch) {
      let resolve, reject; const promise = new Promise((ok, bad) => { resolve = ok; reject = bad; });
      promise.catch(() => {}); batch = { promise, resolve, reject };
    }
    return batch;
  };
  let flushDeadline = null;
  function scheduleFlush() {
    const now = performance.now();
    flushDeadline ??= now + (typeof flushIntervalMs === 'function' ? flushIntervalMs() : flushIntervalMs);
    const remaining = Math.max(0, flushDeadline - now);
    if (timer && remaining <= OUTPUT_FLUSH_MIN_MS) return;
    clearTimeout(timer);
    timer = setTimeout(() => flushBatch(), Math.min(remaining, OUTPUT_FLUSH_MIN_MS));
  }
  function flushBatch(force = false) {
    clearTimeout(timer); timer = null; flushDeadline = null;
    if (!queued.length) return tail;
    // A timer or the soft size target can request the next write without
    // sealing its batch behind a slow predecessor. A hard size boundary or
    // an explicit flush still seals the exact set of events it observed.
    if (!force && scheduledBatches > 0) {
      flushRequested = true;
      return tail;
    }
    flushRequested = false;
    const events = queued; const bytes = queuedBytes; const completion = batch;
    queued = []; queuedBytes = 0; batch = null;
    const compact = [];
    for (const event of events) {
      const previous = compact.at(-1);
      if (event.kind === 'chunk' && previous?.kind === 'chunk' &&
          previous.fragments.length + event.fragments.length <= 8192) {
        previous.fragments.push(...event.fragments);
        previous.resolvesPending ||= event.resolvesPending;
      } else if (event.kind === 'chunk') {
        compact.push({ ...event, fragments: [...event.fragments] });
      } else compact.push(event);
    }
    scheduledBatches++;
    tail = tail.then(async () => {
      if (error) throw error;
      for (const event of compact) {
        const payload = event.kind === 'chunk'
          ? { childId, kind: 'chunk', promptMessageId, jobId, fragments: event.fragments }
          : { childId, kind: 'output-pending', promptMessageId, jobId,
              ordinal: event.ordinal, text: event.text, sha256: event.sha256 };
        const acknowledgement = await persist(payload);
        if (!durableReceipt(acknowledgement)) {
          throw failure('OUTPUT_DURABILITY_UNCONFIRMED', 'Output fragments lack durable acknowledgement');
        }
        if (event.kind === 'chunk') {
          if (event.fragments[0].ordinal !== flushedThrough) {
            throw failure('OUTPUT_DURABILITY_UNCONFIRMED', 'Output fragments lack durable acknowledgement');
          }
          flushedThrough = event.fragments.at(-1).ordinal + 1;
          if (event.resolvesPending) pendingDurable = false;
          // A store notification may precede this local acknowledgement.
          // Wake live observers again after the durable tail is visible.
          try { onDurableProgress?.(); } catch { /* observation cannot fail the durable write */ }
        } else {
          pendingDurable = true;
        }
      }
      pendingBytes -= bytes; completion.resolve();
    }).catch((cause) => { error ??= cause; durabilityGap = true; completion.reject(error); throw error; })
      .finally(() => {
        scheduledBatches--;
        if (scheduledBatches === 0 && flushRequested) flushBatch();
      });
    tail.catch(() => {});
    return tail;
  }
  function push(text, observedJobId, resolvesPending = pendingHighSurrogate !== '') {
    if (error) throw error;
    if (state !== 'open') {
      lateOutput = true;
      throw failure('OUTPUT_CLOSED', 'Output arrived after finalization began');
    }
    if (outputRejection) throw outputRejection;
    const reject = (code, message) => { outputRejection = failure(code, message); throw outputRejection; };
    if (observedJobId !== jobId) reject('OUTPUT_IDENTITY_MISMATCH', 'Output is outside its exact active prompt');
    if (typeof text !== 'string') reject('OUTPUT_INVALID', 'Output chunk must be text');
    if (!text.length) return Promise.resolve();
    let split;
    try { split = splitUnicode(text, pendingHighSurrogate); }
    catch (cause) { outputRejection = cause; throw cause; }
    const completeBytes = Buffer.byteLength(split.complete);
    const provisionalBytes = split.pending ? PENDING_SURROGATE_BYTES : 0;
    if (receivedBytes + completeBytes + provisionalBytes > OUTPUT_LIMIT_BYTES)
      reject('OUTPUT_LIMIT', 'Turn output exceeds 16 MiB');
    // Bound the encoded queue, including adversarial control characters and
    // the separate durable pending-character record.
    const encoded = Buffer.byteLength(JSON.stringify(text)) + 128 * Math.ceil(text.length / 8000) +
      (pendingHighSurrogate || split.pending ? 256 : 0);
    if (pendingBytes + encoded > maxPendingBytes)
      reject('OUTPUT_BACKPRESSURE', 'Undurable output backlog is full');
    acceptedPushes++;
    receivedBytes += completeBytes; completeUnits += split.complete.length;
    if (split.complete) digest.update(split.complete);
    pendingHighSurrogate = split.pending;
    const events = [];
    if (split.complete.length) {
      let fragments = [], fragmentBytes = 0;
      for (let offset = 0; offset < split.complete.length;) {
        let end = Math.min(offset + 8000, split.complete.length);
        if (end < split.complete.length && HIGH(split.complete.charCodeAt(end - 1))) end--;
        const fragment = split.complete.slice(offset, end); offset = end;
        const entry = { ordinal: ordinal++, text: fragment, sha256: hashText(fragment) };
        rememberTail(entry.ordinal, entry.text);
        const size = Buffer.byteLength(JSON.stringify(entry));
        if (fragments.length && fragmentBytes + size > QUEUED_BATCH_BYTES) {
          events.push({ kind: 'chunk', fragments, resolvesPending: resolvesPending && events.length === 0 });
          fragments = []; fragmentBytes = 0;
        }
        fragments.push(entry); fragmentBytes += size;
      }
      if (fragments.length)
        events.push({ kind: 'chunk', fragments, resolvesPending: resolvesPending && events.length === 0 });
    }
    if (split.pending) {
      events.push({ kind: 'output-pending', ordinal, text: split.pending, sha256: hashText(split.pending) });
    }
    const promises = [];
    for (const event of events) {
      const size = Buffer.byteLength(JSON.stringify(event));
      if (queuedBytes + size > QUEUED_BATCH_BYTES) flushBatch(true);
      queued.push(event); queuedBytes += size; pendingBytes += size;
      promises.push(batchPromise().promise);
    }
    if (!flushRequested) {
      if (queuedBytes >= FLUSH_TARGET_BYTES) flushBatch();
      else scheduleFlush();
    }
    return Promise.all(promises);
  }
  async function flushQueued() { await flushBatch(true); if (error) throw error; }
  async function flush() {
    const acceptedAtStart = acceptedPushes;
    if (outputRejection) {
      await flushQueued().catch(() => {});
      throw outputRejection;
    }
    await flushQueued();
    if (outputRejection) throw outputRejection;
    // Chunk persistence alone cannot acknowledge a checkpoint while the
    // terminal output record is still being written by finalize().
    if (state === 'finalizing') throw failure('OUTPUT_FINALIZATION_PENDING', 'Final output persistence is pending');
    // A producer may have queued another fragment while persistence yielded.
    // This flush did not include it, so its caller must retry or hold.
    if (acceptedAtStart !== acceptedPushes || queued.length || scheduledBatches || flushedThrough !== ordinal ||
        (pendingHighSurrogate && !pendingDurable))
      throw failure('OUTPUT_PENDING', 'Output arrived while the flush was in progress');
  }
  async function finalize(text, { complete = false } = {}) {
    if (error) throw error;
    if (state !== 'open') throw failure('OUTPUT_CLOSED', 'Output sink is already finalizing or finalized');
    if (typeof text !== 'string') throw failure('OUTPUT_INVALID', 'Final output must be text');
    if (outputRejection) {
      await flushQueued().catch(() => {});
      error ??= outputRejection;
      state = 'failed';
      throw outputRejection;
    }
    let completionPush = null;
    try {
      if (pendingHighSurrogate) {
        const prefixDigest = digest.copy().digest('hex');
        if (text.slice(completeUnits) === pendingHighSurrogate)
          throw failure('OUTPUT_INVALID', 'Final output ends with an unpaired UTF-16 surrogate');
        if (text.length !== completeUnits + 2 ||
            text.slice(completeUnits, completeUnits + 1) !== pendingHighSurrogate ||
            !LOW(text.charCodeAt(completeUnits + 1)) ||
            hashText(text.slice(0, completeUnits)) !== prefixDigest) {
          throw failure('OUTPUT_DIGEST_MISMATCH', 'Final text does not complete the durable pending character');
        }
        const suffix = text.slice(completeUnits);
        pendingHighSurrogate = '';
        completionPush = push(suffix, jobId, true);
      } else if (!outputRejection && !ordinal && text.length) {
        completionPush = push(text, jobId);
      }
    } catch (cause) {
      // Preserve any already-observed pending character before failing the
      // sink, and settle its producer promise instead of leaving it pending.
      // Fence callbacks before the flush yields, even when the final is bad.
      state = 'finalizing';
      await flushQueued().catch(() => {});
      error ??= cause; state = 'failed'; throw cause;
    }
    completionPush?.catch(() => {});
    state = 'finalizing';
    try {
      await flushQueued();
      if (completionPush) await completionPush;
      if (outputRejection) throw outputRejection;
      if (lateOutput) throw failure('OUTPUT_LATE', 'Output arrived while finalization was in progress');
      if (durabilityGap || flushedThrough !== ordinal || (pendingHighSurrogate && !pendingDurable)) {
        throw failure('OUTPUT_DURABILITY_UNCONFIRMED', 'Output fragments lack durable acknowledgement');
      }
      if (pendingHighSurrogate) throw failure('OUTPUT_INVALID', 'Final output ends with an unpaired UTF-16 surrogate');
      const observedDigest = digest.copy().digest('hex');
      if (Buffer.byteLength(text) !== receivedBytes || hashText(text) !== observedDigest)
        throw failure('OUTPUT_DIGEST_MISMATCH', 'Final text differs from persisted chunks');
      const result = { childId, kind: 'turn-final', promptMessageId, jobId,
        complete, fragments: ordinal, bytes: Buffer.byteLength(text), sha256: hashText(text),
        finalMessageId: `m_${hashText(`${childId}\0${promptMessageId}\0final`).slice(0, 40)}` };
      const acknowledgement = await persist(result);
      terminalDurable = durableReceipt(acknowledgement);
      if (lateOutput) throw failure('OUTPUT_LATE', 'Output arrived while finalization was in progress');
      if (!terminalDurable) throw failure('OUTPUT_DURABILITY_UNCONFIRMED', 'Final output lacks durable acknowledgement');
      terminalComplete = complete === true;
      state = 'closed';
      return result;
    } catch (cause) {
      error ??= cause;
      state = 'failed';
      throw cause;
    }
  }
  function noteLateOutput(observedJobId) {
    if (observedJobId !== jobId) throw failure('OUTPUT_IDENTITY_MISMATCH', 'Late output is outside its exact prompt');
    lateOutput = true;
  }
  return Object.freeze({ push, flush, finalize, noteLateOutput,
    // The exact prompt this sink belongs to. A reader must not mix the output
    // of one prompt with the observation of another.
    promptMessageId, jobId,
    // These are process-local observations, not an authority or a closed
    // producer fence. A future release owner must bind the scope generation,
    // account for late callbacks and revalidate after restart.
    snapshot: () => ({ childId, promptMessageId, jobId, fragments: ordinal, receivedBytes, pendingBytes,
      pendingCharacter: pendingHighSurrogate !== '', pendingDurable,
      acceptedThrough: ordinal, flushedThrough, pendingWrites: scheduledBatches + (queued.length ? 1 : 0) +
        (state === 'finalizing' ? 1 : 0), durabilityGap, terminalDurable, lateOutput,
      rejectedOutput: outputRejection?.code ?? null,
      closed: state === 'closed', partial: state !== 'closed' || !terminalComplete,
      authoritative: false, failureCode: error?.code ?? outputRejection?.code ?? null }),
    // The output from `nextOrdinal` onward, newest bytes last, bounded by
    // `maxBytes`. `ordinal` is the next fragment ordinal to ask for, so a
    // caller that passes it back receives only what it has not seen yet.
    // `truncated` reports that the window no longer holds everything the
    // caller asked for, either because the byte cap cut it or because the
    // baseline had already fallen out of the window.
    tailSince: (nextOrdinal, maxBytes, snapshotThrough = flushedThrough) => {
      const from = Number.isSafeInteger(nextOrdinal) && nextOrdinal >= 0 ? nextOrdinal : 0;
      const through = Number.isSafeInteger(snapshotThrough) && snapshotThrough >= 0
        ? Math.min(flushedThrough, snapshotThrough) : 0;
      const selected = outputTail.filter((entry) => entry.ordinal >= from && entry.ordinal < through);
      const retainedFrom = outputTail[0]?.ordinal ?? null;
      const gap = retainedFrom !== null && from < Math.min(retainedFrom, through);
      let text = ''; let bytes = 0; let served = null;
      let dropped = selected.some((entry) => entry.truncatedPrefix === true);
      for (let index = selected.length - 1; index >= 0; index -= 1) {
        const entry = selected[index];
        const size = Buffer.byteLength(entry.text);
        if (bytes + size > maxBytes) {
          const room = maxBytes - bytes;
          const slice = room > 0 ? tailWithinBytes(entry.text, room) : '';
          if (slice) {
            text = slice + text;
            bytes += Buffer.byteLength(slice);
            // The newest fragment decides the served ordinal. An older
            // fragment that only partly fits is delivered as a tail, and its
            // unseen head is reported by `truncated` rather than replayed.
            if (served === null) served = entry.ordinal;
          }
          dropped = true;
          break;
        }
        text = entry.text + text; bytes += size;
        if (served === null) served = entry.ordinal;
      }
      return { ordinal: served === null ? from : served + 1, text, bytes, truncated: gap || dropped };
    } });
}
