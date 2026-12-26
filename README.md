# dsh-memory-v2

File-based long-term memory for DeepSeek Harness agents. Each memory is one Markdown file with top-level frontmatter; every prompt receives the always-on rule layers and a compact recall list of on-demand memories, and the model reads full bodies on demand with the `memory` tool.

## Before you enable

Disable the old `@dyxang/dsh-memory` plugin first. Running both at once injects two memory layers into the same prompt and lets two pipelines write the same storage root.

## Install

This is a zero-dependency DSH bundle. Clone the repository and add the local directory to a profile, or use **Plugins → Add plugin** in the Web UI:

```text
git clone https://github.com/dyxang/dsh-memory-v2.git
dsh plugin --profile web add /absolute/path/to/dsh-memory-v2
```

The bundle inserts one Loader row, `dsh-memory`, and serves the Web settings page at **Settings → Memory**.

## Features

- User memory shared across workspaces (`<storageRoot>/user/memory/`) and project memory per workspace (`<storageRoot>/projects/<workspace-key>/memory/`).
- Two injection layers: `always-on.md` injects its rule lines into every prompt; on-file memories contribute one compact recall line (name, description, tags) derived from their metadata, while `MEMORY.md` remains the host-maintained storage index, and the model reads the body when the topic comes up.
- Three orthogonal dimensions per memory: `type` (`semantic` / `episodic` / `procedural`), `scope` (`user` / `project`), and `layer` (`always-on` / `on-file`).
- Relationships are computed live from files: shared tags (undirected tag edge), `[[name]]` links (directed link edge), and `supersedes` (new to old). The settings graph draws tags shared by at least two memories as hubs and leaves single-use tags out so isolated memories stay isolated.
- The `memory` tool offers `list`, `read`, `add`, `update`, `search`, and `discard`; versions stay host-side and structural audits run in the Maintenance panel.
- Manual maintenance produces proposals from the model; nothing changes until you select and apply them.
- Entry-level consolidation deduplicates exact facts, compacts process narration, proposes similar merges, and abstracts repeated preferences or decisions. Automatic operations are deterministic and never rewrite procedural memories; originals are tombstoned with `archived_at` and remain restorable.
- A settings page at **Settings → Memory** browses and edits everything from the browser.

## Entry point

Open **Settings → Memory**. The page provides:

1. Root selector (`user`, each project workspace, each active session) and refresh.
2. Memory list with filters for scope, status, type, layer, and tag, plus free-text search.
3. Detail view with metadata, body lines, and a per-line delete button (for `always-on.md`, deleting a line removes that rule).
4. Metadata and body editing (title, description, tags, body) with optimistic conflict checks; discard, restore, and delete to trash.
5. Interactive SVG relationship graph with tag hubs, link and supersedes edges, deterministic force layout, drag to pin, pan, zoom, fit, re-layout, filter, and label focus; positions are stored per view.
6. Maintenance panel: choose the maintenance model and default reasoning effort (follow DSH default or pick a provider/model route), run the structural audit, generate proposals (calls the model once when there are active memories to review, plus at most one automatic repair call if the response has no usable proposals; the panel reports the reviewed scope, model route, and why no proposals were produced), tick proposals and apply them, with rationale, targets, change summaries, skipped and failed items, and backup paths. Only low-risk proposals (`update`, `retag`, `link`) are ticked by default; destructive or scope-changing proposals (`discard`, `delete`, `merge`, `move-scope`) must be ticked explicitly, and the apply button stays disabled while nothing is selected. The same panel offers an entry-level consolidation dry-run: automatic operations (`dedup_exact`, `compact`, conflict and stale flags) are ticked by default, while `merge_similar` and `abstract` must be ticked explicitly. Originals are archived with `status: invalid` and `archived_at`, never deleted by consolidation.
7. Trash panel: list batches, restore one file, or empty a batch or the whole trash.

## Configuration

The `cordis.patch.yml` row `dsh-memory` writes every key with its default. All keys are read at call time except the startup wiring; edit the patch and recompose to change them.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch. When `false`, only the settings routes stay available. |
| `storageRoot` | `''` | Memory root directory. Empty uses `$DSH_HOME/memories`, then `~/.dsh/memories`. |
| `injectRules` | `true` | Control the always-on rule layer. When `false`, the always-on rules are omitted from prompts. |
| `injectIndex` | `true` | Control the on-demand index layer. When `false`, the compact recall list derived from on-demand memories is omitted from prompts. |
| `allowMemoryWrites` | `true` | Allow the agent to write memory files under the memory roots. |
| `maintenanceProvider` | `''` | LLM provider id for maintenance proposals. Must be set with `maintenanceModel`. |
| `maintenanceModel` | `''` | Model id for maintenance proposals. Empty follows the DSH default model. |
| `maintenanceReasoningEffort` | `''` | Reasoning effort id for the maintenance model. Empty uses the model's default effort. |
| `alwaysOnUserLines` | `40` | User always-on line budget. |
| `alwaysOnUserChars` | `4000` | User always-on character budget. |
| `alwaysOnProjectLines` | `20` | Project always-on line budget. |
| `alwaysOnProjectChars` | `1600` | Project always-on character budget. |
| `indexLines` | `200` | Merged index line budget. |
| `indexChars` | `25000` | Merged index character budget. |
| `bodyChars` | `2000` | Maximum body length for one on-file memory. |
| `maxActivePerScope` | `100` | Maximum active on-file memories per scope. |

Budget overruns on tool writes are rejected with the current usage; direct file writes are caught by the audit in the Maintenance panel; over-budget injections are truncated with a notice.

Injection layout: when the plugin is enabled, the `Memory` instruction section is always injected into the system prompt, regardless of `injectRules` and `injectIndex`. `MemoryIndex` is registered as a required runtime context (`required: true`) so an optional runtime-context switch cannot drop it; its content carries the always-on rule layer when `injectRules` is true and the on-demand recall layer when `injectIndex` is true.

## Data format

The authoritative format and tool specification is [docs/memory-format.md](docs/memory-format.md). In short:

- Each memory is `<name>.md`, where `name` is a lowercase hyphenated slug; `always-on.md` is the fixed always-on file per scope.
- Frontmatter fields: `name`, `title`, `description`, `type`, `scope`, `layer`, `tags`, `status`, `created`, `updated`, plus optional `source` and `supersedes`.
- `MEMORY.md` is the index, maintained by the host; do not write it by hand.
- Discard sets `status: invalid` and keeps the file in place. Delete moves the file to `<root>/.trash/<timestamp>/` and is done only by you in the settings page.
- Maintenance backups go to `<root>/.backup/<timestamp>-maintenance/`.

## Limitations

- Model maintenance is manual. The model is called only when you click generate proposals in the Maintenance panel and there are active on-file memories to review. A response with no usable proposals may trigger one automatic repair call as part of the same action.
- Entry-level deterministic consolidation may run after a memory write, or when a caller requests index-pressure consolidation; it applies only automatic operations and never applies `merge_similar` or `abstract` without explicit selection.
- The model can only discard a memory (`status: invalid`). It cannot delete a memory; deletion is reserved for the user in the settings page.
- Applying proposals compares each target against the snapshot taken when the plan was generated; proposals whose target changed in the meantime are skipped and reported.
- The settings page requires the host's loopback HTTP routes; the agent tool and prompt injection keep working without opening the page.
