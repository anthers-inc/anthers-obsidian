// SPDX-License-Identifier: Apache-2.0
/**
 * Slug history — keeping an old public address alive after the note behind it moves.
 *
 * The slug map is derived from the vault's current tree, so a rename changes the URL and the
 * old one becomes indistinguishable from a missing page. This module remembers the previous
 * snapshot outside the read-only vault and infers a rename when one removed path and one added
 * path carry the same content fingerprint. The old slug then redirects to the document's
 * current slug.
 *
 * ⭐ **A live slug always wins.** A redirect exists only for a slug no current document claims,
 * so reclaiming a title does not inherit somebody else's history. Redirects are flattened when
 * their target moves again, and unresolved targets are kept in the state but never served.
 *
 * ⚠️ The fingerprint is content, not identity. A rename and an edit arriving in the same
 * rebuild may not match; the safe answer there is no redirect rather than a guessed one. Sync
 * delivers a move as delete-then-create inside one debounce window, which is the case this
 * handles.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SlugMap } from "./slugs.js";

export interface SlugDocument {
	slug: string;
	fingerprint: string;
}

export interface SlugHistoryState {
	/** Vault-relative path → the slug and content fingerprint observed last rebuild. */
	documents: Record<string, SlugDocument>;
	/** Old public slug → the vault path it should redirect to. */
	redirects: Record<string, string>;
}

export function emptySlugHistory(): SlugHistoryState {
	return { documents: {}, redirects: {} };
}

function uniqueByFingerprint(
	paths: string[],
	documents: Record<string, SlugDocument>,
): Map<string, string> {
	const grouped = new Map<string, string[]>();
	for (const path of paths) {
		const fingerprint = documents[path]?.fingerprint;
		if (!fingerprint) continue;
		const group = grouped.get(fingerprint) ?? [];
		group.push(path);
		grouped.set(fingerprint, group);
	}
	const unique = new Map<string, string>();
	for (const [fingerprint, group] of grouped) {
		if (group.length === 1) unique.set(fingerprint, group[0]);
	}
	return unique;
}

function uniqueByBasename(paths: string[]): Map<string, string> {
	const grouped = new Map<string, string[]>();
	for (const path of paths) {
		const name = path.split("/").pop() ?? path;
		const group = grouped.get(name) ?? [];
		group.push(path);
		grouped.set(name, group);
	}
	const unique = new Map<string, string>();
	for (const [name, group] of grouped) {
		if (group.length === 1) unique.set(name, group[0]);
	}
	return unique;
}

function isTaskPath(path: string): boolean {
	return path.startsWith("00-09 Metafiles/01 Tasks/");
}

/**
 * Reconcile the previous snapshot with the current map, returning the state to persist.
 *
 * Paths present in both are the same document. A slug change there is recorded directly.
 * Paths that disappeared and appeared are paired only when their fingerprints are unique on
 * both sides, so duplicate content never produces an arbitrary redirect.
 */
export function reconcileSlugHistory(
	previous: SlugHistoryState,
	current: SlugMap,
	fingerprints: Record<string, string>,
): SlugHistoryState {
	const previousDocuments = previous.documents ?? {};
	const redirects = { ...(previous.redirects ?? {}) };
	const currentPaths = Object.keys(current.byPath).sort();
	const previousPaths = Object.keys(previousDocuments).sort();
	const currentSet = new Set(currentPaths);
	const previousSet = new Set(previousPaths);

	const removed = previousPaths.filter((path) => !currentSet.has(path));
	const added = currentPaths.filter((path) => !previousSet.has(path));

	// A slug algorithm or JD-prefix change can move the public address without moving the file.
	for (const path of currentPaths) {
		const previousDocument = previousDocuments[path];
		const slug = current.byPath[path];
		if (previousDocument && previousDocument.slug !== slug) {
			redirects[previousDocument.slug] = path;
		}
	}

	const pathRemap = new Map<string, string>();
	const matchedAdded = new Set<string>();
	const recordMove = (oldPath: string, newPath: string) => {
		pathRemap.set(oldPath, newPath);
		matchedAdded.add(newPath);
		redirects[previousDocuments[oldPath].slug] = newPath;
	};

	// A task changes folder when its status changes — Active to Done is the routine one — and
	// its body usually changes at the same moment. The filename is the stable identity there,
	// so a uniquely named task move does not depend on the content hash.
	const removedTasks = uniqueByBasename(removed.filter(isTaskPath));
	const addedTasks = uniqueByBasename(added.filter(isTaskPath));
	for (const [name, oldPath] of removedTasks) {
		const newPath = addedTasks.get(name);
		if (newPath) recordMove(oldPath, newPath);
	}

	const remainingRemoved = removed.filter((path) => !pathRemap.has(path));
	const remainingAdded = added.filter((path) => !matchedAdded.has(path));
	const removedByFingerprint = uniqueByFingerprint(remainingRemoved, previousDocuments);
	const addedByFingerprint = uniqueByFingerprint(
		remainingAdded,
		Object.fromEntries(
			remainingAdded.map((path) => [
				path,
				{ slug: current.byPath[path], fingerprint: fingerprints[path] ?? "" },
			]),
		),
	);

	for (const [fingerprint, oldPath] of removedByFingerprint) {
		const newPath = addedByFingerprint.get(fingerprint);
		if (newPath) recordMove(oldPath, newPath);
	}

	// A document may have moved more than once. Point every older address straight at where it
	// lives now rather than making the browser walk a chain.
	for (const [oldSlug, targetPath] of Object.entries(redirects)) {
		let target = targetPath;
		const seen = new Set([target]);
		while (pathRemap.has(target)) {
			const next = pathRemap.get(target)!;
			if (seen.has(next)) break;
			seen.add(next);
			target = next;
		}
		if (target !== targetPath) redirects[oldSlug] = target;
	}

	// A current document claiming a slug retires any history for that address. This is the rule
	// that lets a title be reused without the new page inheriting old redirects.
	for (const slug of Object.keys(current.bySlug)) {
		delete redirects[slug];
	}
	for (const [oldSlug, targetPath] of Object.entries(redirects)) {
		if (current.byPath[targetPath] === oldSlug) delete redirects[oldSlug];
	}

	const documents = Object.fromEntries(
		currentPaths.map((path) => [
			path,
			{ slug: current.byPath[path], fingerprint: fingerprints[path] ?? "" },
		]),
	);

	return { documents, redirects };
}

/**
 * Resolve an old public slug to its current slug, or null when the address is either live or
 * unknown. Unpublished paths, deleted targets and self-references all answer null.
 */
export function resolveSlugRedirect(pathname: string, map: SlugMap): string | null {
	let slug: string;
	try {
		slug = decodeURIComponent(pathname).replace(/\/+$/, "").replace(/^\//, "");
	} catch {
		return null;
	}
	if (slug === "") slug = "overview";
	if (Object.prototype.hasOwnProperty.call(map.bySlug, slug)) return null;

	const targetPath = map.redirects?.[slug];
	if (!targetPath) return null;
	const targetSlug = map.byPath[targetPath];
	if (!targetSlug || targetSlug === slug) return null;
	return targetSlug;
}

/** The permanent redirect location for a request path, preserving any query string. */
export function slugRedirectLocation(
	pathname: string,
	search: string,
	map: SlugMap,
): string | null {
	// API paths are routes, never published slugs, even if an old title kebabs to one.
	if (pathname.startsWith("/api/")) return null;
	const target = resolveSlugRedirect(pathname, map);
	if (!target) return null;
	return `/${target}${search.startsWith("?") ? search : ""}`;
}

function parseState(raw: string, filePath: string): SlugHistoryState {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new Error(`Slug history at ${filePath} is not valid JSON`, { cause: err });
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		Array.isArray(parsed) ||
		typeof (parsed as SlugHistoryState).documents !== "object" ||
		(parsed as SlugHistoryState).documents === null ||
		Array.isArray((parsed as SlugHistoryState).documents) ||
		typeof (parsed as SlugHistoryState).redirects !== "object" ||
		(parsed as SlugHistoryState).redirects === null ||
		Array.isArray((parsed as SlugHistoryState).redirects)
	) {
		throw new Error(`Slug history at ${filePath} does not have documents and redirects maps`);
	}
	const state = parsed as SlugHistoryState;
	for (const [path, document] of Object.entries(state.documents)) {
		if (
			typeof path !== "string" ||
			typeof document !== "object" ||
			document === null ||
			typeof document.slug !== "string" ||
			typeof document.fingerprint !== "string"
		) {
			throw new Error(`Slug history at ${filePath} has an invalid document entry`);
		}
	}
	for (const [slug, path] of Object.entries(state.redirects)) {
		if (typeof slug !== "string" || typeof path !== "string") {
			throw new Error(`Slug history at ${filePath} has an invalid redirect entry`);
		}
	}
	return state;
}

/**
 * The state file's owner. It reads once, reconciles every rebuild, and writes atomically.
 * A corrupt file fails loudly rather than silently discarding the redirects it held.
 */
export class SlugHistoryStore {
	private state: SlugHistoryState | null = null;

	constructor(private readonly filePath: string) {}

	async reconcile(
		current: SlugMap,
		fingerprints: Record<string, string>,
	): Promise<Record<string, string>> {
		const previous = await this.load();
		const next = reconcileSlugHistory(previous, current, fingerprints);
		if (JSON.stringify(previous) !== JSON.stringify(next)) {
			await this.save(next);
		}
		this.state = next;
		return next.redirects;
	}

	private async load(): Promise<SlugHistoryState> {
		if (this.state) return this.state;
		try {
			const raw = await readFile(this.filePath, "utf8");
			this.state = parseState(raw, this.filePath);
		} catch (err: any) {
			if (err?.code !== "ENOENT") throw err;
			this.state = emptySlugHistory();
		}
		return this.state;
	}

	private async save(state: SlugHistoryState): Promise<void> {
		await mkdir(dirname(this.filePath), { recursive: true });
		const temporary = `${this.filePath}.${process.pid}.tmp`;
		await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
		await rename(temporary, this.filePath);
	}
}

export function defaultSlugHistoryPath(): string {
	return process.env.SLUG_HISTORY_PATH ?? "./.tmp/slug-history.json";
}
