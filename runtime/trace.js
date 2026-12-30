// trace.js — the structured execution-trace event bus.
//
// Every boundary in the runtime (compile, model call, tool call, remote
// fetch-and-run, REST call, stream chunk, error, retry) emits a span here. The
// bus powers the live graph, the chronological log, and the JSON export
// ("HAR for agents"). It is platform glue (an intrinsic), not kernel logic.

let SEQ = 0;
const MAX_SPANS = 500;
const MAX_STORED_CHUNK = 2000;

/* What a span keeps is capped, even though live listeners still get the
   full stream chunk as a delta. A finished span leaves the Map, and
   the Map itself is capped, so a long session cannot grow it forever. */
function cappedFields(fields) {
  if (!fields || typeof fields.streamChunk !== "string" || fields.streamChunk.length <= MAX_STORED_CHUNK) {
    return fields;
  }
  return { ...fields, streamChunk: fields.streamChunk.slice(0, MAX_STORED_CHUNK), streamChunkTruncated: true };
}

export class TraceBus extends EventTarget {
  constructor() {
    super();
    this.events = [];
    this.spans = new Map();
  }

  _emit(ev) {
    ev.seq = SEQ++;
    ev.t = performance.now();
    ev.wall = Date.now();
    /* Stored events are capped: ring of 2000, stream chunks truncated
       in storage. Live listeners still receive the full event. */
    const stored = { ...ev };
    if (typeof stored.streamChunk === "string" && stored.streamChunk.length > MAX_STORED_CHUNK) {
      stored.streamChunk = stored.streamChunk.slice(0, MAX_STORED_CHUNK);
      stored.streamChunkTruncated = true;
    }
    this.events.push(stored);
    if (this.events.length > 2000) this.events.splice(0, this.events.length - 2000);
    this.dispatchEvent(new CustomEvent("event", { detail: ev }));
  }

  // Open a span; returns an id used to close it.
  start(kind, fields = {}) {
    const id = `s${SEQ}`;
    const span = { id, kind, parent: fields.parent ?? null, status: "running", ...cappedFields(fields) };
    span.startedAt = performance.now();
    this.spans.set(id, span);
    while (this.spans.size > MAX_SPANS) {
      const oldest = this.spans.keys().next().value;
      if (oldest === id) break;
      this.spans.delete(oldest);
    }
    this._emit({ phase: "start", ...span });
    return id;
  }

  // Attach incremental info to a running span (e.g. a stream chunk).
  // Emits the full merged span so each event is self-contained for the UI.
  update(id, fields = {}) {
    const span = this.spans.get(id);
    if (!span) return;
    Object.assign(span, cappedFields(fields));
    /* Live listeners get the full chunk; the span and the stored
       event keep only the capped copy. */
    this._emit({ phase: "update", ...span, ...fields });
  }

  end(id, fields = {}) {
    const span = this.spans.get(id);
    if (!span) return;
    Object.assign(span, cappedFields(fields), { status: fields.status || "ok" });
    span.durationMs = performance.now() - (span.startedAt ?? performance.now());
    this._emit({ phase: "end", ...span });
    this.spans.delete(id);
  }

  fail(id, error) {
    this.end(id, { status: "error", error: String(error && error.message ? error.message : error) });
  }

  // A point-in-time event with no duration (e.g. progress, info).
  note(kind, fields = {}) {
    this._emit({ phase: "note", kind, ...fields });
  }

  export() {
    return {
      version: 1,
      generatedAt: new Date().toISOString(),
      events: this.events,
    };
  }
}
