// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Hono } from "hono";
import {
	getTree,
	getMarkdownContent,
	getBinaryFile,
	getStructuredContent,
	resolveVaultPath,
	resolvePublishedPath,
	listPublishedFiles,
	isMarkdown,
	isStructured,
} from "../services/vault.js";
import type { ResolveMap, ParsedNote } from "../services/parser.js";
import { buildSlugMap, type SlugMap } from "../services/slugs.js";
import { SlugHistoryStore, defaultSlugHistoryPath } from "../services/slug-history.js";
import { evaluateBase } from "../services/base-evaluator.js";

let resolveMap: ResolveMap = {};
let parsedNotes: ParsedNote[] = [];
let slugMap: SlugMap = { bySlug: {}, byPath: {}, redirects: {} };
const slugHistory = new SlugHistoryStore(defaultSlugHistoryPath());

export function setResolveMap(map: ResolveMap) {
	resolveMap = map;
}

export function setParsedNotes(notes: ParsedNote[]) {
	parsedNotes = notes;
}

/** A SHA-256 over the exact text a rename comparison treats as the document's identity. */
function fingerprintText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

export async function setSlugMapFromVault() {
	// The slug map comes from the publishable file list (markdown + structured), not the
	// parsed notes — a .base or .canvas publishes a slug too.
	const paths = await listPublishedFiles();
	const current = buildSlugMap(paths);

	// Markdown comes from the parse pass that already ran, hashing its body without frontmatter:
	// status and dates change independently of what the page says. Structured files are few and
	// hash their own bytes.
	const bodies = new Map(parsedNotes.map((note) => [note.path, note.content]));
	const fingerprints: Record<string, string> = {};
	for (const path of paths) {
		if (path.endsWith(".md")) {
			const body = bodies.get(path);
			if (body !== undefined) fingerprints[path] = fingerprintText(body);
			continue;
		}
		const raw = await readFile(await resolvePublishedPath(path), "utf8");
		fingerprints[path] = fingerprintText(raw);
	}

	const redirects = await slugHistory.reconcile(current, fingerprints);
	slugMap = { ...current, redirects };
}

export function getSlugMap(): SlugMap {
	return slugMap;
}

/** Replace the map directly — the build owns it in production; tests drive it here. */
export function setSlugMap(map: SlugMap) {
	slugMap = map;
}

export const filesRoute = new Hono()
	.get("/tree", async (c) => {
		const tree = await getTree();
		return c.json(tree);
	})
	.get("/resolve-map", (c) => {
		return c.json(resolveMap);
	})
	.get("/slug-map", (c) => {
		return c.json(slugMap);
	})
	.get("/*", async (c) => {
		const relativePath = c.req.path.replace(/^\/api\/files\//, "");
		const decoded = decodeURIComponent(relativePath);

		if (!decoded) {
			return c.json({ error: "No file path provided" }, 400);
		}

		try {
			// Validate the path doesn't escape the vault
			resolveVaultPath(decoded);

			if (isMarkdown(decoded)) {
				const content = await getMarkdownContent(decoded);
				return c.json(content);
			} else if (isStructured(decoded)) {
				const { path, raw, modified } = await getStructuredContent(decoded);

				if (decoded.endsWith(".canvas")) {
					const canvas = JSON.parse(raw);
					return c.json({ path, type: "canvas", data: canvas, modified });
				} else if (decoded.endsWith(".base")) {
					const baseData = evaluateBase(raw, path, parsedNotes);
					return c.json({ path, type: "base", data: baseData, modified });
				}

				return c.json({ path, type: "unknown", raw, modified });
			} else {
				const { data, mimeType } = await getBinaryFile(decoded);
				return new Response(data, {
					headers: { "Content-Type": mimeType },
				});
			}
		} catch (err: any) {
			if (err.message === "Path traversal detected") {
				return c.json({ error: "Invalid path" }, 403);
			}
			if (err.code === "ENOENT") {
				return c.json({ error: "File not found" }, 404);
			}
			throw err;
		}
	});
