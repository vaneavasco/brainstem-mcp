import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { normalizeVaultPath } from '../storage/path-policy.ts';
import { VaultError } from '../storage/types.ts';
import { assertExpectedHash } from '../storage/write-gate.ts';
import {
  addEdge,
  addNode,
  type Canvas,
  CanvasEdgeInputSchema,
  CanvasNodeInputSchema,
  CanvasNodePatchSchema,
  parseCanvas,
  removeNodesAndEdges,
  serializeCanvas,
  updateNode,
} from '../vault/canvas.ts';
import { APPEND_ONLY, OVERWRITE, READ_ONLY } from './annotations.ts';
import { ExpectedHashArg } from './args.ts';
import { applyNote, locked, type ToolContext } from './register.ts';
import { guarded, okJson } from './results.ts';

function requireCanvasPath(input: string): string {
  const p = normalizeVaultPath(input);
  if (!p.toLowerCase().endsWith('.canvas')) {
    throw new VaultError('INVALID_INPUT', `${p || '(root)'} is not a .canvas file.`);
  }
  return p;
}

export function registerCanvasTools(server: McpServer, tc: ToolContext): void {
  const { adapter } = tc.runtime;

  /** The canvas and the hash of the text it was parsed from (null: the file does not exist). */
  async function readCanvasOrEmpty(p: string): Promise<{ canvas: Canvas; hash: string | null }> {
    try {
      const file = await adapter.read(p);
      return { canvas: parseCanvas(file.content), hash: file.hash };
    } catch (error) {
      if (error instanceof VaultError && error.code === 'NOT_FOUND')
        return { canvas: { nodes: [], edges: [] }, hash: null };
      throw error;
    }
  }

  /** Reads an existing canvas: what each read-modify-write below writes back, with its hash. */
  async function readCanvas(p: string): Promise<{ canvas: Canvas; hash: string }> {
    const file = await adapter.read(p);
    return { canvas: parseCanvas(file.content), hash: file.hash };
  }

  server.registerTool(
    'vault_canvas_read',
    {
      title: 'Read canvas',
      description: 'Read an Obsidian .canvas file (JSON Canvas) and return its nodes and edges.',
      inputSchema: z.strictObject({ path: z.string() }),
      outputSchema: z.looseObject({
        path: z.string(),
        nodes: z.array(z.record(z.string(), z.unknown())),
        edges: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: READ_ONLY,
    },
    ({ path }) =>
      guarded(tc.log, async () => {
        const p = requireCanvasPath(path);
        const canvas = parseCanvas((await adapter.read(p)).content);
        return okJson({ path: p, nodes: canvas.nodes, edges: canvas.edges });
      }),
  );

  server.registerTool(
    'vault_canvas_add_node',
    {
      title: 'Add canvas node',
      description:
        'Append a node (text, file, link or group) to a .canvas file. Creates the canvas file when it does not exist yet — there is intentionally no separate vault_canvas_create. The id is generated when omitted.',
      inputSchema: z.strictObject({
        path: z.string(),
        node: CanvasNodeInputSchema,
        expectedHash: ExpectedHashArg,
      }),
      outputSchema: z.looseObject({
        path: z.string(),
        node: z.record(z.string(), z.unknown()),
        hash: z.string(),
      }),
      annotations: APPEND_ONLY,
    },
    ({ path, node, expectedHash }) =>
      guarded(tc.log, async () => {
        const p = requireCanvasPath(path);
        return locked(tc, [p], async () => {
          // The caller's hash is compared with the hash of what this tool read, before anything is
          // computed: a file that changed to something else and back is not what the caller saw.
          const read = await readCanvasOrEmpty(p);
          assertExpectedHash(p, read.hash, expectedHash);
          const { canvas, node: added } = addNode(read.canvas, node);
          // Every write below carries the hash of the text it was computed from when the caller
          // gave none: another program's edit in between is a CONFLICT, not overwritten. (A canvas
          // that did not exist yet has no hash to carry: see the report on creating files.)
          const written = await adapter.write(p, serializeCanvas(canvas), {
            expectedHash: read.hash ?? undefined,
          });
          // Also registers a freshly created canvas as an asset right away, so `[[x.canvas]]`
          // resolves without waiting for the filesystem watcher.
          applyNote(tc, written);
          return okJson(
            { path: p, node: added, hash: written.hash },
            `Added node ${added.id} to ${p}.`,
          );
        });
      }),
  );

  server.registerTool(
    'vault_canvas_add_edge',
    {
      title: 'Add canvas edge',
      description:
        'Append an edge between two existing nodes of a .canvas file. Both fromNode and toNode must exist.',
      inputSchema: z.strictObject({
        path: z.string(),
        edge: CanvasEdgeInputSchema,
        expectedHash: ExpectedHashArg,
      }),
      outputSchema: z.looseObject({
        path: z.string(),
        edge: z.record(z.string(), z.unknown()),
        hash: z.string(),
      }),
      annotations: APPEND_ONLY,
    },
    ({ path, edge, expectedHash }) =>
      guarded(tc.log, async () => {
        const p = requireCanvasPath(path);
        return locked(tc, [p], async () => {
          const read = await readCanvas(p);
          assertExpectedHash(p, read.hash, expectedHash);
          const { canvas, edge: added } = addEdge(read.canvas, edge);
          const written = await adapter.write(p, serializeCanvas(canvas), {
            expectedHash: read.hash,
          });
          applyNote(tc, written);
          return okJson(
            { path: p, edge: added, hash: written.hash },
            `Added edge ${added.id} to ${p}.`,
          );
        });
      }),
  );

  server.registerTool(
    'vault_canvas_update_node',
    {
      title: 'Update canvas node',
      description:
        'Partially update one node of a .canvas file (position, size, color, or a type-specific field like text/file/url/label). Only fields belonging to the node\'s existing type may be patched — e.g. patching "text" on a file node fails with INVALID_INPUT. Unknown id fails with NOT_FOUND.',
      inputSchema: z.strictObject({
        path: z.string(),
        id: z.string(),
        patch: CanvasNodePatchSchema,
        expectedHash: ExpectedHashArg,
      }),
      outputSchema: z.looseObject({
        path: z.string(),
        node: z.record(z.string(), z.unknown()),
        hash: z.string(),
      }),
      annotations: OVERWRITE,
    },
    ({ path, id, patch, expectedHash }) =>
      guarded(tc.log, async () => {
        const p = requireCanvasPath(path);
        return locked(tc, [p], async () => {
          const read = await readCanvas(p);
          assertExpectedHash(p, read.hash, expectedHash);
          const { canvas, node } = updateNode(read.canvas, id, patch);
          const written = await adapter.write(p, serializeCanvas(canvas), {
            expectedHash: read.hash,
          });
          applyNote(tc, written);
          return okJson({ path: p, node, hash: written.hash }, `Updated node ${id} in ${p}.`);
        });
      }),
  );

  server.registerTool(
    'vault_canvas_remove',
    {
      title: 'Remove canvas nodes/edges',
      description:
        'Remove nodes and/or edges from a .canvas file. Removing a node also removes every edge attached to it. Pass at least one of nodeIds or edgeIds. Unknown ids are reported in "missing", not fatal.',
      inputSchema: z.strictObject({
        path: z.string(),
        nodeIds: z.array(z.string()).optional(),
        edgeIds: z.array(z.string()).optional(),
        expectedHash: ExpectedHashArg,
      }),
      outputSchema: z.looseObject({
        path: z.string(),
        removedNodes: z.array(z.string()),
        removedEdges: z.array(z.string()),
        missing: z.array(z.string()),
        hash: z.string(),
      }),
      annotations: OVERWRITE,
    },
    ({ path, nodeIds, edgeIds, expectedHash }) =>
      guarded(tc.log, async () => {
        if ((nodeIds?.length ?? 0) === 0 && (edgeIds?.length ?? 0) === 0) {
          throw new VaultError('INVALID_INPUT', 'At least one of nodeIds or edgeIds is required.');
        }
        const p = requireCanvasPath(path);
        return locked(tc, [p], async () => {
          const read = await readCanvas(p);
          assertExpectedHash(p, read.hash, expectedHash);
          const { canvas, removedNodes, removedEdges, missing } = removeNodesAndEdges(
            read.canvas,
            nodeIds ?? [],
            edgeIds ?? [],
          );
          const written = await adapter.write(p, serializeCanvas(canvas), {
            expectedHash: read.hash,
          });
          applyNote(tc, written);
          return okJson(
            { path: p, removedNodes, removedEdges, missing, hash: written.hash },
            `Removed ${removedNodes.length} node(s) and ${removedEdges.length} edge(s) from ${p}.`,
          );
        });
      }),
  );
}
