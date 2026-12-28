// SPDX-License-Identifier: Apache-2.0
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import matter from "gray-matter";
import { isPublishedPath, canContainPublished } from "./boundary.js";

export interface TreeNode {
  name: string;
  type: "file" | "directory";
  path: string;
  modified?: string;
  size?: number;
  children?: TreeNode[];
}

export interface FileContent {
  path: string;
  content: string;
  frontmatter: Record<string, unknown>;
  modified: string;
}

const VAULT_PATH = resolve(process.env.VAULT_PATH ?? "./vault");
const HIDE_FOLDERS = new Set(
  (process.env.HIDE_FOLDERS ?? ".obsidian,.git,.trash,.stversions,.stfolder,.claude,.venv")
    .split(",")
    .map((s) => s.trim()),
);

const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

/** File extensions that are structured data (not markdown, not binary). */
const STRUCTURED_EXTENSIONS = new Set([".base", ".canvas"]);

let cachedTree: TreeNode | null = null;

/**
 * Resolve a vault-relative path and verify it doesn't escape the vault root.
 *
 * The separator in the prefix check is load-bearing: without it a sibling directory whose
 * name begins with the vault root (`/srv/vault-evil` beside `/srv/vault`) passes.
 */
export function resolveVaultPath(relativePath: string): string {
  const root = resolve(VAULT_PATH);
  const resolved = resolve(root, relativePath);
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    throw new Error("Path traversal detected");
  }
  return resolved;
}

function enoent(): NodeJS.ErrnoException {
  const err = new Error("ENOENT") as NodeJS.ErrnoException;
  err.code = "ENOENT";
  return err;
}

/**
 * Follow symlinks to the real path and require it to stay inside the vault's real root
 * AND inside the publish boundary. Without the realpath check a symlink placed in the
 * synced vault could read any file the `bun` user can see — the app's environment included.
 * The boundary is re-checked on the real relative path so a symlink inside the vault cannot
 * point a published name at an unpublished page.
 */
async function resolveRealPath(resolved: string): Promise<string> {
  const root = await realpath(VAULT_PATH);
  const real = await realpath(resolved);
  if (!real.startsWith(root + sep)) {
    throw new Error("Path traversal detected");
  }
  const realRelative = relative(root, real).split(sep).join("/");
  if (!isPublishedPath(realRelative)) {
    throw enoent();
  }
  return real;
}

/**
 * The publish-boundary read guard: resolve the traversal check first, then the boundary,
 * then the real path (following symlinks and refusing an escape).
 * Throws a synthetic ENOENT for an unpublished path — identical to the missing-file answer,
 * so the 404 never confirms an unpublished path exists.
 */
export async function resolvePublishedPath(relativePath: string): Promise<string> {
  const resolved = resolveVaultPath(relativePath);
  if (!isPublishedPath(relativePath)) {
    throw enoent();
  }
  return resolveRealPath(resolved);
}

/**
 * Recursively build the directory tree for the vault.
 */
async function buildTree(dirPath: string, relDir: string): Promise<TreeNode[]> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const nodes: TreeNode[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".") && HIDE_FOLDERS.has(entry.name)) continue;
    if (HIDE_FOLDERS.has(entry.name)) continue;

    const fullPath = join(dirPath, entry.name);
    const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
    const entryStat = await lstat(fullPath).catch(() => null);
    if (!entryStat || entryStat.isSymbolicLink()) continue;

    if (entryStat.isDirectory()) {
      // Publish boundary: prune the subtree entirely when nothing under it can publish.
      if (!canContainPublished(relPath)) continue;
      const children = await buildTree(fullPath, relPath);
      nodes.push({
        name: entry.name,
        type: "directory",
        path: relPath,
        children,
      });
    } else if (entryStat.isFile()) {
      // Publish boundary at the file level: a file the boundary excludes is not in the tree.
      if (!isPublishedPath(relPath)) continue;
      nodes.push({
        name: entry.name,
        type: "file",
        path: relPath,
        modified: entryStat.mtime.toISOString(),
        size: entryStat.size,
      });
    }
  }

  // Sort: directories first, then alphabetically
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  return nodes;
}

/**
 * Get the full vault directory tree. Cached after first call.
 */
export async function getTree(): Promise<TreeNode> {
  if (cachedTree) return cachedTree;

  const children = await buildTree(VAULT_PATH, "");
  cachedTree = {
    name: "vault",
    type: "directory",
    path: "",
    children,
  };
  return cachedTree;
}

/**
 * Invalidate the cached tree (call when files change).
 */
export function invalidateTreeCache(): void {
  cachedTree = null;
}

/**
 * Read a markdown file, parsing frontmatter and returning structured content.
 */
export async function getMarkdownContent(relativePath: string): Promise<FileContent> {
  const fullPath = await resolvePublishedPath(relativePath);
  const fileStat = await stat(fullPath);
  const raw = await Bun.file(fullPath).text();
  const { data, content } = matter(raw);

  // 🚨 `task-hours` is stripped by the thing that publishes, never trusted to a folder
  // rule: Anthers tracks no hours (it is client-work machinery from other projects), and
  // if the field ever appears in a synced copy it must not survive into a public response.
  delete data["task-hours"];

  return {
    path: relativePath,
    content,
    frontmatter: data,
    modified: fileStat.mtime.toISOString(),
  };
}

/**
 * Read a binary file and return it with the appropriate MIME type.
 */
export async function getBinaryFile(relativePath: string): Promise<{ data: ArrayBuffer; mimeType: string }> {
  const fullPath = await resolvePublishedPath(relativePath);
  const ext = extname(fullPath).toLowerCase();
  const mimeType = MIME_TYPES[ext] ?? "application/octet-stream";
  const data = await Bun.file(fullPath).arrayBuffer();
  return { data, mimeType };
}

/**
 * Get a flat list of all markdown file paths in the vault.
 */
export async function listAllMarkdownFiles(): Promise<string[]> {
  const files: string[] = [];

  async function walk(dirPath: string, relDir: string) {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (HIDE_FOLDERS.has(entry.name)) continue;
      const fullPath = join(dirPath, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const entryStat = await lstat(fullPath).catch(() => null);
      if (!entryStat || entryStat.isSymbolicLink()) continue;

      if (entryStat.isDirectory()) {
        // Publish boundary: excluded subtrees are not even walked.
        if (!canContainPublished(relPath)) continue;
        await walk(fullPath, relPath);
      } else if (entryStat.isFile() && entry.name.endsWith(".md") && isPublishedPath(relPath)) {
        files.push(relPath);
      }
    }
  }

  await walk(VAULT_PATH, "");
  return files;
}

/**
 * Get a flat list of every publishable path — markdown AND structured (.base/.canvas) —
 * the input the slug map is built from. Same walk listAllMarkdownFiles makes, keeping
 * structured files too.
 */
export async function listPublishedFiles(): Promise<string[]> {
  const files: string[] = [];

  async function walk(dirPath: string, relDir: string) {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (HIDE_FOLDERS.has(entry.name)) continue;
      const fullPath = join(dirPath, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const entryStat = await lstat(fullPath).catch(() => null);
      if (!entryStat || entryStat.isSymbolicLink()) continue;

      if (entryStat.isDirectory()) {
        if (!canContainPublished(relPath)) continue;
        await walk(fullPath, relPath);
      } else if (
        entryStat.isFile() &&
        (isStructured(relPath) || entry.name.endsWith(".md")) &&
        isPublishedPath(relPath)
      ) {
        files.push(relPath);
      }
    }
  }

  await walk(VAULT_PATH, "");
  return files;
}

/**
 * Check if the vault path exists and is accessible.
 */
export async function validateVault(): Promise<void> {
  try {
    const s = await stat(VAULT_PATH);
    if (!s.isDirectory()) {
      throw new Error(`VAULT_PATH is not a directory: ${VAULT_PATH}`);
    }
  } catch (err: any) {
    if (err.code === "ENOENT") {
      throw new Error(`VAULT_PATH does not exist: ${VAULT_PATH}`);
    }
    throw err;
  }
  console.log(`Vault path: ${VAULT_PATH}`);
}

export function getVaultPath(): string {
  return VAULT_PATH;
}

/**
 * Check whether a vault-relative path points to a markdown file.
 */
export function isMarkdown(relativePath: string): boolean {
  return relativePath.endsWith(".md");
}

/**
 * Check whether a vault-relative path points to a structured data file (.base, .canvas).
 */
export function isStructured(relativePath: string): boolean {
  const ext = extname(relativePath).toLowerCase();
  return STRUCTURED_EXTENSIONS.has(ext);
}

/**
 * Read a structured file (.base or .canvas) and return its raw text content.
 */
export async function getStructuredContent(relativePath: string): Promise<{ path: string; raw: string; modified: string }> {
  const fullPath = await resolvePublishedPath(relativePath);
  const fileStat = await stat(fullPath);
  const raw = await Bun.file(fullPath).text();
  return {
    path: relativePath,
    raw,
    modified: fileStat.mtime.toISOString(),
  };
}
