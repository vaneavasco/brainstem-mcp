import { promises as fs, type Stats } from 'node:fs';
import path from 'node:path';

/**
 * What every connecting client learns about this server before its first tool
 * call — the MCP `instructions` field of the initialize result. Kept short: it
 * is sent on every connection and competes with the conversation for context.
 */
export const DEFAULT_INSTRUCTIONS = `brainstem-mcp gives you read/write access to the owner's personal Obsidian vault (notes, canvases, bases, attachments).
- If this text reaches you cut short (some clients cut long instructions), brainstem_guide returns all of it, the owner's instructions for this vault included: call it before your first search or edit.
- Paths are vault-relative, forward slashes, with extension (\`projects/alpha.md\`).
- Find, don't scan: vault_search, vault_query for structured filters over frontmatter (\`countOnly\` to count), vault_recent for what changed lately, vault_tags for tag lookups, vault_links for a note's backlinks and outgoing links.
- Understand before you edit: vault_outline for headings/tags/word count, vault_read with \`section\` / \`sections\` for just those headings. vault_batch_read takes \`sections\` too (notes share one budget).
- \`truncated: true\` on a read: the text was cut, read by section, never write it back. On a query: rows were cut, the \`hint\` says why.
- Edit surgically: vault_edit (exact text replacement) or vault_append (optionally at a \`heading\`) instead of rewriting with vault_write; vault_frontmatter_update and vault_batch_frontmatter_update change metadata only.
- Concurrency: reads return a \`hash\`. Pass it back as \`expectedHash\` on the write; a stale hash fails with CONFLICT (and the current hash) instead of overwriting silently, so re-read and retry. Several notes together: vault_transaction applies every op, or none.
- Notes start with YAML frontmatter; keep existing keys. Link with [[wikilinks]]. vault_move rewrites every link that points at the moved note, by default.
- \`.base\` and \`.canvas\` files are plain YAML/JSON; edit \`.canvas\` structurally with vault_canvas_read, vault_canvas_add_node, vault_canvas_update_node, vault_canvas_remove; edit \`.base\` as text.
- vault_create_from_template renders {{title}}/{{date}}/{{time}}/{{var}} placeholders into a new note.
- Daily notes: vault_daily_note_read, vault_daily_note_append, vault_daily_note_path.
- Deleting needs confirm=true and only moves the note to .trash/ — say so when you do.
- _brainstem/ is the server's own folder and is invisible to every tool; never try to write there.
- Owner instructions below, if any, describe how this particular vault is organised — follow them over general habits.`;

/**
 * Sent after `DEFAULT_INSTRUCTIONS` whenever the owner has written no `_brainstem/instructions.md`
 * of their own (see `compose` below) — the vault may belong to someone new to Obsidian, so this
 * spells out plain-words behaviour and a starter layout instead of assuming familiarity with the
 * words note, frontmatter, tag or link. Dropped the moment the owner's own text takes its place.
 */
export const NO_OWNER_INSTRUCTIONS_SECTION = `## Vault without owner instructions
Nobody has told you how this vault is organised, and the owner may be new to Obsidian: do not assume they know the words note, frontmatter, tag or link. Say what you do in plain terms, offer what you can do for them (find and summarise, capture new notes, a daily journal, review what changed, keep things linked and tidy) and use the vault's features on their behalf instead of asking them to learn them. If the vault is empty or nearly so, propose and keep to: \`inbox/\` for quick captures, \`projects/<name>.md\`, \`people/<name>.md\`, \`attachments/\` for files, daily notes where vault_daily_note_path says; every note starts with frontmatter \`type\`, \`created\` (YYYY-MM-DD) and \`tags\`; one note per topic, named in plain words, linked with [[wikilinks]] so that vault_links, vault_query and vault_tags pay off later. If notes exist already, follow their layout instead. Once conventions settle, draft them and ask the owner to paste the text into \`_brainstem/instructions.md\` in the vault folder (any text editor): it reaches you on every new connection and replaces this section.`;

/** `DEFAULT_INSTRUCTIONS` plus `NO_OWNER_INSTRUCTIONS_SECTION` — what a connection gets before
 *  the owner has written anything. Shared by `compose` and by tests/the factory so the two never
 *  drift apart. */
export function defaultInstructionsWithoutOwner(): string {
  return `${DEFAULT_INSTRUCTIONS}\n\n${NO_OWNER_INSTRUCTIONS_SECTION}`;
}

/**
 * One extra sentence, appended to the instructions sent at `initialize`, telling the model which
 * regex syntax `vault_search({ regex: true })` actually accepts on THIS connection — needed only
 * when ripgrep is not on PATH (the builtin engine's syntax is a reduced subset; see
 * `src/vault/safe-regex.ts` and `brainstem_ping`'s `search.regexEngine`). Not every client shows
 * a model its tool descriptions before the first call, so this is the one place a model is told
 * up front rather than discovering it from an INVALID_INPUT error.
 */
export function ripgrepAbsentInstructionsNote(nativeSearch: boolean): string {
  return nativeSearch
    ? ''
    : '\n\nripgrep is not installed: vault_search regex:true runs on the builtin engine, a ' +
        'reduced syntax (literals, ., character classes, quantifiers, alternation, grouping — ' +
        'no anchors, lookaround or backreferences); see the tool description for the exact list.';
}

/** Heading under which the owner's own text is appended to the defaults. */
export const OWNER_INSTRUCTIONS_HEADING = '## Owner instructions';

/** The owner's file, inside the reserved `_brainstem/` state dir. */
export const INSTRUCTIONS_FILE = 'instructions.md';

/**
 * Upper bound on the owner text that is forwarded. A vault-conventions note
 * longer than this is documentation, not instructions, and would crowd the
 * model's context on every connection.
 */
export const MAX_OWNER_INSTRUCTIONS_CHARS = 12_000;

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

/**
 * The note seeded at first boot. Everything explanatory lives in frontmatter
 * and HTML comments, both of which `stripPrivateParts` removes — so until the
 * owner writes something, Claude receives the defaults alone.
 */
export function renderInstructionsTemplate(): string {
  return `---
type: brainstem-instructions
description: How Claude should work in this vault. Sent to Claude on every connection.
---
<!--
Write, in plain markdown, how you want Claude to work in this vault:
where things live, which frontmatter keys you use, naming rules,
what it must never touch. Keep it short — this text is sent on every
connection. HTML comments like this one and the frontmatter above are
NOT sent. Changes apply to the next connection; no restart needed.
Until you write something here, Claude also gets a short "vault without
owner instructions" section that proposes a starter layout and helps
someone new to Obsidian.

Example:
- Projects live in 10-projects/<slug>/README.md; people in 20-people/.
- Every new note gets frontmatter: type, status (draft|active|done), created.
- Never edit anything under 90-archive/.
-->
`;
}

/** Owner text minus frontmatter and HTML comments, trimmed. */
export function stripPrivateParts(text: string): string {
  return text.replace(FRONTMATTER_RE, '').replace(HTML_COMMENT_RE, '').trim();
}

export interface InstructionsProvider {
  /** Defaults plus the owner's text when the file has any, or defaults plus
   *  `NO_OWNER_INSTRUCTIONS_SECTION` while it doesn't. Never throws. */
  get(): Promise<string>;
  /** How many times the file body was actually read — for tests. */
  readonly reads: number;
}

export interface InstructionsProviderOptions {
  stat?: (p: string) => Promise<Pick<Stats, 'mtimeMs' | 'size'>>;
  readFile?: (p: string) => Promise<string>;
}

/**
 * Reads `<stateDir>/instructions.md` with an mtime+size cache. A server is
 * built per request, so `get()` runs often; one `stat` per call is the price
 * of the owner's edits in Obsidian applying without a restart.
 */
export function createInstructionsProvider(
  stateDir: string,
  opts: InstructionsProviderOptions = {},
): InstructionsProvider {
  const file = path.join(stateDir, INSTRUCTIONS_FILE);
  const stat = opts.stat ?? ((p: string) => fs.stat(p));
  const readFile = opts.readFile ?? ((p: string) => fs.readFile(p, 'utf8'));
  let cachedKey: string | null = null;
  let cachedText = defaultInstructionsWithoutOwner();
  let reads = 0;

  return {
    get reads() {
      return reads;
    },
    async get() {
      let key: string;
      try {
        const s = await stat(file);
        key = `${s.mtimeMs}:${s.size}`;
      } catch {
        // Missing (the usual case) or unreadable: defaults + the novice section, and forget any
        // earlier owner text so a deleted file also takes effect.
        cachedKey = null;
        cachedText = defaultInstructionsWithoutOwner();
        return cachedText;
      }
      if (key === cachedKey) return cachedText;
      let owner: string;
      try {
        reads++;
        owner = stripPrivateParts(await readFile(file));
      } catch {
        return cachedText;
      }
      cachedKey = key;
      cachedText = compose(owner);
      return cachedText;
    },
  };
}

function compose(owner: string): string {
  if (owner === '') return defaultInstructionsWithoutOwner();
  // Code points, not UTF-16 units: a cut inside a surrogate pair would send a lone surrogate.
  const chars = Array.from(owner);
  const body =
    chars.length > MAX_OWNER_INSTRUCTIONS_CHARS
      ? `${chars.slice(0, MAX_OWNER_INSTRUCTIONS_CHARS).join('')}\n\n[owner instructions truncated at ${MAX_OWNER_INSTRUCTIONS_CHARS} characters]`
      : owner;
  return `${DEFAULT_INSTRUCTIONS}\n\n${OWNER_INSTRUCTIONS_HEADING}\n${body}`;
}

/**
 * Seeds the template at first boot so the owner discovers the feature in
 * Obsidian next to `connection.md`. `wx` makes create-if-missing atomic: an
 * existing file — the owner's text — is never touched. Returns whether it wrote.
 */
export async function writeInstructionsTemplateIfMissing(stateDir: string): Promise<boolean> {
  await fs.mkdir(stateDir, { recursive: true });
  try {
    await fs.writeFile(path.join(stateDir, INSTRUCTIONS_FILE), renderInstructionsTemplate(), {
      flag: 'wx',
    });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}
