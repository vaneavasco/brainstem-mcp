export function norm(p: string): string {
  return p.toLowerCase();
}

export function stripMd(p: string): string {
  return p.toLowerCase().endsWith('.md') ? p.slice(0, -3) : p;
}

/** Extension of a bare (no-slash) target, lowercased, including the dot; null when there is none. */
function extensionOf(name: string): string | null {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : null;
}

/** What resolving one link target reads: the one place that decides it. */
export interface LinkLookup {
  /** An empty target: the link points at its own source (an anchor-only link). */
  self: boolean;
  /** True: looked up by vault path (`notesByPath`/`assetsByPath`); false: by base name. */
  byPath: boolean;
  /** Key into the note maps (meaningless for a self link). */
  noteKey: string;
  /** Key into the asset maps; null when the target can never name an asset. */
  assetKey: string | null;
}

export function lookupOf(target: string): LinkLookup {
  const t = target.trim();
  if (t === '') return { self: true, byPath: false, noteKey: '', assetKey: null };
  if (t.includes('/')) {
    const stripped = t.startsWith('./') ? t.slice(2) : t;
    return {
      self: false,
      byPath: true,
      noteKey: norm(stripMd(stripped)),
      assetKey: norm(stripped),
    };
  }
  const ext = extensionOf(t);
  return {
    self: false,
    byPath: false,
    noteKey: norm(stripMd(t)),
    assetKey: ext && ext !== '.md' ? norm(t) : null,
  };
}

/** The distinct lookup tokens a link depends on; a path-set change dirties every source whose
 *  record holds one of the tokens that change produces (`noteTokens`, `assetTokens`). */
export function tokensOf(lk: LinkLookup): string[] {
  if (lk.self) return [];
  const out = [lk.byPath ? `p:${lk.noteKey}` : `b:${lk.noteKey}`];
  if (lk.assetKey !== null) out.push(lk.byPath ? `ap:${lk.assetKey}` : `ab:${lk.assetKey}`);
  return out;
}

/** Tokens a note appearing or disappearing at `path` can change the resolution of. */
export function noteTokens(path: string, base: string): string[] {
  return [`p:${norm(stripMd(path))}`, `b:${norm(stripMd(base))}`];
}

/** Tokens an asset appearing or disappearing at `path` can change the resolution of. */
export function assetTokens(path: string, base: string): string[] {
  return [`ap:${norm(path)}`, `ab:${norm(base)}`];
}
