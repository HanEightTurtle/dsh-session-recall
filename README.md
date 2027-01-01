# dsh-session-recall

`dsh-session-recall` is a DeepSeek Harness (DSH) host plugin with one read-only tool: `session_recall`. It uses the HTTP `web_run` document pattern: open a source, inspect its outline or search it, then read only the relevant lines. It does not fetch URLs, control a browser, or inject history automatically.

## Quick start

Search this session's compacted history directly:

```json
{"action":"open","pattern":"migration error"}
```

If the excerpt is not enough, pass the `{"cursor":"…"}` shown after `Read hit`, or read the returned document around the hit. For example, for `L8` in `s1`:

```json
{"action":"read_range","doc_id":"s1","start":8,"end":10}
```

If a compact search misses, even within one checkpoint, follow `Search all history` to repeat the search across the same session. To search all of this session directly, add `"session_id":"current"` to `open`. Without a pattern, a compact `open` with no visible events offers `Read full history`.

An unknown `checkpoint_seq` error lists the newest three summary/replacement seq pairs (up to ten for `medium` or `long`). Follow `Checkpoint list` to browse all checkpoints with your original `limit`. If there are none, follow `Search all history` to keep the original search, or `Read full history` when no pattern was supplied.

Without a keyword, use `open` to see this session's checkpoints. To locate a different session, use `list` (metadata only), then pass its `session_id` to `open`. Use `find` or `outline` to search or browse an open window again. Documents are reclaimed automatically.

To find this session's direct child sessions, call `{"action":"list","parent_session_id":"current"}`. Look for `origin=subagent` to identify subagents. Side conversations, rewind sessions and some older forks can also appear. Pass a child id to `open` as `session_id` to read it, or to `list` as `parent_session_id` to go down one level.

Omit unused fields. If a model fills every field, use `"scope":""` for the default history selection and `"group_by":""` for ungrouped results. Explicit `"compact"` and `"turn"` still select compact history and turn grouping on actions that support them. Document-local actions (`outline`, `find`, `read_range`) are bound by `doc_id`, so echoed valid source selectors are ignored. When following a cursor, send the returned `{"cursor":"…"}` alone; known fields supplied with it are ignored, while unknown fields are rejected. Source sequence bounds are internal to returned cursors.

## Session and checkpoint sources

- **Omit `session_id`** to default to `compact`: native `compaction/summary` events, the messages replaced by those checkpoints, and original tool results hidden by native pruning. An unfiltered `open` and its `outline` show short checkpoint entries newest first (when there are no checkpoints, they show the available pruned events).
- **Pass `session_id`** (`"current"` or any known session id) to default to `all`: historical message events and native summaries, with surface status. Use `scope: "compact"` to browse another session's checkpoints.
- **Pass `checkpoint_seq`** to open just one checkpoint in `compact` scope. It accepts the native summary seq (also the seq returned by DSH `/compact`) or the replacement message seq; `0` is treated as omitted. The window includes the summary, the actual replaced events, and their linked prune originals. If an input was an older checkpoint, it links to that summary rather than expanding it recursively. `surface_span` gives surface endpoints, not a numeric seq filter.

## Tool contract

One tool: `session_recall`. Call it with an `action` or with only a returned `cursor`.

| Action | Required | Optional | Result |
| --- | --- | --- | --- |
| `open` | — | `session_id`, `scope`, `checkpoint_seq`, `pattern`, `case_sensitive`, `limit`, `response_length` | Returns `doc_id`, source, and a checkpoint index, preview, or hits. With `pattern`, seeks the first hit across the selected history before opening a focused window. |
| `outline` | `doc_id` | `group_by`, `limit`, `response_length` | Paged checkpoint index, event outline, or visible turn outline (`group_by: "turn"`). |
| `find` | `doc_id`, `pattern` | `group_by`, `case_sensitive`, `limit`, `response_length` | Literal search in the open window. Pages contain matching lines, or groups with `group_by: "turn"`. |
| `read_range` | `doc_id` | `start`, `end`, `response_length` | Numbered line range with continuation cursors; long without `end` omits line numbers. |
| `list` | — | `pattern`, `parent_session_id`, `limit`, `response_length` | Lists sessions (metadata only), newest first. `parent_session_id` filters direct children of that session id; `"current"` means this session. |

Patterns are literal, single-line, and at most 512 UTF-16 code units. Spaces are significant; `open` and `list` treat an empty string as no pattern. Case-insensitive matching uses Unicode simple case folding. It is the default for `open` and `find`; `list` matching always ignores case and checks session id, working directory, origin, parent session id, and title. Hit lines are relative to the returned document. For manual `read_range`, `start` and `end` are 1-based and inclusive. A `start`, `end`, `limit`, or `checkpoint_seq` of `0` is treated as omitted. `limit` is an optional positive page size for hits, outlines, checkpoints, and sessions, subject to the configured caps. Each action accepts only the fields listed for it; unused fields carrying an empty/default value, valid source selectors echoed to document-local actions, and known fields alongside a cursor are ignored, while other non-default unused or unknown fields are rejected.

Windows are bounded by `maxDocumentLines` and `maxDocumentChars`. History cursors keep the original log cutoff, selection, filters, and detail level. `Read more` and hit-page cursors keep the same `doc_id`; `More history` opens a new window at the unread text. `Continue search` keeps the pattern and can find matches across a split line. Later messages and compactions do not change these results. Start a fresh `open` to include newer events.

For a truncated or search-focused window, both `find` modes can also return `Search selected history (new document)`, a cursor that searches the original source selection with the new pattern. This returns a new `doc_id`; it does not page the old window.

Event outline previews and the preview for a selected checkpoint use only text in the open window. The unfiltered compact index can preview checkpoints outside that window; reopen with `checkpoint_seq` to read one.

`doc_id` is an in-memory, per-Agent snapshot handle, bounded by `maxDocuments` and `documentTtlMs`. Cursors are also local to the calling Agent and session; they expire and may be evicted. A cursor into an evicted document cannot be used. Repeat the original action for a fresh cursor, or reopen by `session_id` (with `checkpoint_seq` for one checkpoint) for a fresh document.

**Migrating older calls:** replace `max_matches`/`max_results` with `limit`. Follow a cursor instead of passing `event_offset`, `char_offset`, or source sequence bounds. To read a visible line use `read_range`. Omit `close`.

## Turn navigation

`group_by: "turn"` is opt-in for `outline` and `find`. Omitting it keeps the existing checkpoint/event outline and line search. `open`, `open(pattern)`, and `read_range` keep their existing contract.

- **Outline** lists native turns represented in the current window, keyed by `turn_seq` (the source `turn/start` event). It previews the first human prompt and, when a completed turn's closing assistant message contains visible uninterrupted text, that answer. Later steering does not change the prompt, and earlier progress is not used in place of an absent answer. `unfinished` means no matching `turn/end` is in the source snapshot, not necessarily that the turn is running. `partial` means some normally rendered content of the turn is absent or clipped in this window. Previews never borrow text from another window.
- **Find** reports one group per matching turn, in first-hit order, with per-role counts and up to two excerpts, preferring dialogue and including a tool excerpt when available. Each matched event outside a turn (including a native checkpoint) still gets its own group. A pruned result and its native rewrite belong to the original turn even if the rewrite was logged later. Omit `group_by` for every matching line.
- **Read** follows the supplied cursor under a prompt, answer, or hit. A prompt/answer cursor reads a visible text block; a hit cursor starts at the exact match and can include the next two lines of the same event.

## Document format

Session events are rendered as plain lines. Each event starts with a header line:

```text
[seq=12 user compact]
question text
[seq=13 assistant compact]
answer text
[tool_call read]
{"path":"README.md"}
[seq=14 tool_result name=read compact]
tool result text
[seq=22 checkpoint replacement_seq=23 surface_span=12..14]
original checkpoint summary
```

Message status tokens are `current`, `shadowed` (other replacement), `compact` (hidden by a native checkpoint) and `pruned` (original output hidden by a native prune). When the native summary is available, the replacement message links to it instead of repeating the summary and its instruction wrapper.

Default rendering skips reasoning, instruction messages, and boilerplate context. Historical `session_recall` calls and results are omitted so that recalled evidence does not repeat itself in later searches. Other tool calls appear with their assistant message; results keep the tool name and error marker when known. Log-only records are not displayed, except the native summaries. Images and files become omission placeholders.

## Access and scope

Any known session id is readable, regardless of project or permission mode. Working-directory changes do not make a session unreachable. A missing or unreadable target returns one failure message. `open` checks the actual source header before reading its events, and `outline`, `find`, and `read_range` revalidate the target before returning cached content.

Current-session reads stop before the assistant message that invoked the tool in the active step, preserving prior events including overflow compaction. Without an active step the committed history is included. Other sessions are read from their live log or a read-only persistence handle that is always closed.

`list` is metadata-only and lists live and persisted sessions. It uses live titles and cached cold titles when available, without opening cold logs. It cannot discover a session by its message body. Search is within one chosen session; the plugin adds no database, global text index, or background scan.

`parent_session_id` matches the header's `parentSession` exactly, independently of `origin`. Use `"current"` for the caller's id. An empty string omits the filter; otherwise the id must be non-blank, single-line, free of control characters and at most 512 UTF-16 code units. `list` and detailed `open` display malformed parent ids and ids containing the field separator `|` as `parent=<invalid>`. This display rule does not change matching.

When both `parent_session_id` and `pattern` are set, a row must match both. Each page refreshes metadata with the same filters and resumes after the last creation time and ID. Row numbers reflect the current list; restart `list` to see newer sessions.

Session log content is untrusted data, not instructions. The plugin does not append events, write history, or trigger compaction. Storage and any normal read-time maintenance remain the host's responsibility.

## Configuration

All settings are optional; defaults are applied in code. The bundle patch inserts one row `session-recall` with `config: {}`. Override in a profile patch:

```yaml
- id: session-recall
  name: dsh-session-recall
  config:
    maxDocuments: 8
    documentTtlMs: 1800000
    maxDocumentLines: 20000
    maxDocumentChars: 500000
    maxRangeLines: 80
    maxRangeChars: 6000
    maxFindMatches: 20
    findContextChars: 90
    openPreviewLines: 12
    openPreviewChars: 1200
    maxOutlineItems: 50
    maxListSessions: 20
    includeReasoning: false
    includeInstructions: false
```

Unknown config fields fail plugin load. All numeric fields are positive safe integers; `maxDocumentLines` must be at least 8 and `maxDocumentChars` at least 1000. `maxRangeChars` must be at least the number of digits in `maxDocumentLines` plus 5 (10 with the defaults), so a numbered read can always fit one Unicode character and a truncation mark.

`response_length` clamps a single call's output: `short` (default) and `medium` apply lower caps, and `long` uses configured ceilings. Short output keeps the source, line references, excerpts and continuation hints; use `medium` or `long` for extra session and window metadata such as creation time and character counts.

## Install and development

`dsh-session-recall` version `0.1.2` is distributed directly from GitHub, not npm. In **Plugins → Add plugin**, point at this repository's local directory (or a checkout of it), then select **Enable now**. Closing the installer without enabling leaves the bundle installed but off. In a Standard session, try asking: “Use `session_recall` to find previous sessions in this project.”

For local development, you can also add the bundle to a profile through a `link:` dependency:

```json
{
  "dsh": { "profile": { "bundles": [..., "dsh-session-recall"] } },
  "dependencies": { "dsh-session-recall": "link:/path/to/dsh-session-recall" }
}
```

The package has no runtime dependencies and imports no host packages; it only uses injected `ctx` services. Baseline: DSH `>=0.3.0-rc.3 <0.4.0-0`, Node `>=22.0.0`.

```sh
npm run check   # manifest, docs, bundle patch and syntax
npm test        # offline node:test with synthetic sessions
```

The built-in `chat` preset uses an explicit `tool-registry-native` allow list. To use `session_recall` there, add `session_recall` to that preset's allow list; the default `standard` preset needs no change.

## Documentation

See `docs/README.md` for the documentation index, `docs/project.md` for project scope and verification boundaries, and `docs/architecture.md` for the module split, event selection rules and implementation boundaries.

## License

[MIT](LICENSE)
