# Architecture

`dsh-session-recall` is a host-only DSH bundle. `index.js` registers one tool definition and creates one runtime object; the plugin imports no host package and has no runtime dependencies.

## Module split

| File | Role |
| --- | --- |
| `index.js` | Reads config, constructs the runtime, registers `session_recall`, clears caches on plugin disposal. |
| `lib/config.js` | Defaults, strict config validation and `response_length` budget profiles. |
| `lib/source.js` | Validated live/persisted snapshots, active-step cutoff, and session metadata filtering and paging. |
| `lib/surface.js` | Replays `append`/`replace` and records native summary links and prune predecessors. |
| `lib/render.js` | Projects message events and native summaries into line-addressable text. |
| `lib/document.js` | Filters exact source events, locates the first search hit, and builds a bounded window with a source cursor. |
| `lib/cursors.js` | Issues opaque, bounded, expiring links to internal requests for each Agent and caller session. |
| `lib/turns.js` | Folds native turn boundaries and maps prompt, answer and tool provenance onto the window's visible lines. |
| `lib/actions.js` | Formats previews, outline pages, literal find results, read ranges, list pages and headers. |
| `lib/runtime.js` | Per-agent document store (capacity, TTL), action dispatch and `open` orchestration. |
| `lib/tool.js` | Model-facing tool schema, description and output renderer. |
| `lib/text.js` | Surrogate-safe cuts, line splitting, previews, and literal matching. |
| `lib/services.js` | Optional Cordis service lookup without imports. |

## Scope selection

DSH owns the append-only log and its compaction records. `replaySessionSurface` follows positional `append`/`replace` operations only on surface-eligible message events; it rejects a replacement range absent from the current surface. Ignorable extension records do not change the surface, even if their opaque metadata contains a `surfaceOp` field. The plugin persists no index and never compacts or summarizes on its own.

An event is a **native compaction replacement** only when all hold:

- it is a `user/message` with `surfaceOp: { op: 'replace', startSeq, endSeq }`;
- `data.source.kind === 'compact-checkpoint'`;
- `sourceEventSeqs` cites a previously seen `compaction/summary` event whose `data.compactionId` equals `data.source.compactionId`.

The removed nodes join `compactShadowed`. A tool-result replacement preceded by a matching `compaction/prune` and citing the removed result records a prune predecessor; unrelated rewrites only affect surface status.

`compact` selects native summaries, checkpoint inputs, and prune originals. `all` selects surface message history plus native summaries and is the default when an explicit `session_id` is given; `scope: "compact"` selects the compact view explicitly. `checkpoint_seq` selects one summary and its actual input set, following prune predecessors but not recursing into older checkpoints. Transcript windows use log order; the compact index lists checkpoints newest first and retains stable summary/replacement seqs even when a summary falls outside the line window. Internal continuation requests may carry inclusive source sequence bounds (`seq_from`/`seq_to`); they are not model-facing call arguments.

## Rendering and windowing

`renderEvent` emits a short header plus text. A known replacement checkpoint references the native summary instead of duplicating it. For rewritten results, tool attribution follows source links and falls back to the call before the oldest linked result, not the rewrite. This keeps historical recall calls and results out even when a call ID is reused. Rendering defaults are in the [document format](../README.md#document-format).

The [recovery cursors](../README.md#quick-start) reuse the target session and snapshot cutoff, not the checkpoint selector. A compact `open` offers a wider read after a missed search or an empty rendered window, unless sequence bounds mark a continuation. A wider search retains the pattern, case and limit even when the requested checkpoint is absent and the session has none. It runs only when the caller follows the cursor. A checkpoint-list cursor uses the requested page size, independent of the detail-dependent error preview cap.

`open(pattern)` seeks the first literal hit across the filtered source before applying the window budget, then opens at the matching event. If needed it starts inside that event to include a deep hit. Hit counts and line coordinates are local to the new document. Subsequent `find` and `read_range` operate on the fixed lines. Event outline and selected-checkpoint previews use those same lines. The unfiltered checkpoint outline is a source index: entries outside the stored window can have a preview and a seq, but no line locator.

The window builder prefers whole events. A later event that does not fit starts the next window; an oversized first event returns an in-event body cursor. Clipped lines and checkpoint previews are copied so cached strings do not retain oversized source bodies. Source coordinates use an event seq and UTF-16 body offset; document-local reads use a line and UTF-16 line offset. Cached requests contain no document bodies.

History links retain `snapshot_end`, the exclusive log cutoff after removing the invoking step's assistant message and subsequent events. A source continuation reads exactly that prefix before surface replay and turn grouping, without applying the active-step cutoff again. This is separate from the inclusive sequence filters: a later checkpoint inside the prefix may select inputs from an earlier range. Document-local cursors use the same stored lines.

`validateRequest` strips empty defaults (including `scope: ""` and `group_by: ""`) before action validation. Nonempty `compact` and `turn` are ignored only when the action does not use that field. Document-local actions also ignore valid source selectors because `doc_id` fixes the document, and a nonempty cursor ignores known companion fields. Other non-default unused fields and unknown fields are rejected. Hidden cursor fields (`seq_from`, `seq_to`, `event_offset`, `char_offset`, `snapshot_end`, `after`, and `start` outside `read_range`) are accepted only inside issued cursors.

## Turn navigation

The turn fold runs on the same active-step-bounded event prefix, not a separate whole-log client projection. Native `turn/start` anchors identity; matching `turn/end` determines state. Human steering stays in its native turn. Native compaction summaries and their replacements stay independent of turns, while native prune replacements follow their original result's turn. A turn may therefore have noncontiguous visible evidence.

Only turns with a visible event enter the document index. For title and answer excerpts, rendered block spans are intersected with actual visible lines after source filtering, search focus and body cursors. Missing or split renderable turn content is marked partial; the fold does not store raw events or off-window preview text. Both search views share literal line matching. Grouped search counts all matching lines in the window before paging groups, and its suggested reads still point to unmodified document lines.

## Reading and access

All reads are read-only snapshots:

- Current session: read the live log up to the active step's invoking assistant message, including any earlier overflow compaction. Closed, inherited, or restored steps do not cut the current view.
- Other sessions: live `ctx.sessions.get(id)` first, else `ctx.sessionPersistence.open(id, 'read')` and a `finally` close. Require contiguous seqs from 0.

Any known session id is readable, regardless of project or permission mode; the plugin does not consult `SessionHeader.cwd` or the sandbox policy. `open` checks the source header id before reading a stored session and checks the header of the selected live session or read handle before requesting events. Cached read actions revalidate the target by id. Resolving a cursor dispatches through the same checks. The plugin uses the same rule for live and cold sessions.

`list` merges stored and live metadata by ID, letting the live header win. It applies the [parent filter](../README.md#access-and-scope) to the merged headers before sorting by descending creation time and ascending ID, so unrelated sessions need neither sorting nor title reads. Without a pattern only page titles are fetched; with a pattern all remaining rows are checked to count matches. Cold titles use the `title` projection cache. List cursors retain both filters and an `after` key (createdAt/id), not a row number. An unavailable persistence listing is reported rather than treated as an empty corpus.

Unexpected storage failures log the operation, session ID when available, error type and safe code, never raw backend messages. Close failures warn without replacing the read outcome. Cancellation propagates separately from the [public access error](../README.md#access-and-scope).
