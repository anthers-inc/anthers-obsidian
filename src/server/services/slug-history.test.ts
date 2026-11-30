// SPDX-License-Identifier: Apache-2.0
/**
 * Slug history's tests — a rename is inferred only when one removed document and one added
 * document carry the same unique fingerprint, a current slug always beats a stale one, and
 * the memory survives a new store instance because that is a server restart.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	SlugHistoryStore,
	emptySlugHistory,
	reconcileSlugHistory,
	resolveSlugRedirect,
	slugRedirectLocation,
} from "./slug-history.js";
import type { SlugMap } from "./slugs.js";

function map(entries: Array<[slug: string, path: string]>): SlugMap {
	const bySlug: Record<string, string> = {};
	const byPath: Record<string, string> = {};
	for (const [slug, path] of entries) {
		bySlug[slug] = path;
		byPath[path] = slug;
	}
	return { bySlug, byPath, redirects: {} };
}

const OLD = "10-19 What Anthers Is/10 Introduction/Old Title.md";
const NEW = "10-19 What Anthers Is/10 Introduction/New Title.md";

describe("reconcileSlugHistory", () => {
	test("the first snapshot records documents and invents no redirect", () => {
		const state = reconcileSlugHistory(emptySlugHistory(), map([["old-title", OLD]]), {
			[OLD]: "same-bytes",
		});
		expect(state.documents[OLD]).toEqual({ slug: "old-title", fingerprint: "same-bytes" });
		expect(state.redirects).toEqual({});
	});

	test("a slug change on the same path leaves the old address redirecting", () => {
		const previous = reconcileSlugHistory(emptySlugHistory(), map([["old-title", OLD]]), {
			[OLD]: "same-bytes",
		});
		const state = reconcileSlugHistory(previous, map([["new-title", OLD]]), {
			[OLD]: "same-bytes",
		});
		expect(state.redirects).toEqual({ "old-title": OLD });
	});

	test("a uniquely matching rename points the old slug at the new current path", () => {
		const previous = reconcileSlugHistory(emptySlugHistory(), map([["old-title", OLD]]), {
			[OLD]: "same-bytes",
		});
		const state = reconcileSlugHistory(previous, map([["new-title", NEW]]), {
			[NEW]: "same-bytes",
		});
		expect(state.redirects).toEqual({ "old-title": NEW });
		expect(state.documents[OLD]).toBeUndefined();
		expect(state.documents[NEW]).toEqual({ slug: "new-title", fingerprint: "same-bytes" });
	});

	test("a task moving from Active to Done redirects even when its body changed", () => {
		const ACTIVE = "00-09 Metafiles/01 Tasks/Active/Finish the thing.md";
		const DONE = "00-09 Metafiles/01 Tasks/Done/Finish the thing.md";
		const previous = reconcileSlugHistory(
			emptySlugHistory(),
			map([["tasks/active/finish-the-thing", ACTIVE]]),
			{ [ACTIVE]: "while-working" },
		);
		const state = reconcileSlugHistory(
			previous,
			map([["tasks/done/finish-the-thing", DONE]]),
			{ [DONE]: "completed-with-progress" },
		);
		expect(state.redirects).toEqual({ "tasks/active/finish-the-thing": DONE });
	});

	test("same filenames outside the task board still require matching content", () => {
		const A = "10-19 What Anthers Is/10 Introduction/Overview.md";
		const B = "20-29 User Guide/20 Getting Started/Overview.md";
		const previous = reconcileSlugHistory(emptySlugHistory(), map([["introduction/overview", A]]), {
			[A]: "first-page",
		});
		const state = reconcileSlugHistory(previous, map([["getting-started/overview", B]]), {
			[B]: "different-page",
		});
		expect(state.redirects).toEqual({});
	});

	test("a second move updates the first old address rather than leaving a chain", () => {
		const first = reconcileSlugHistory(emptySlugHistory(), map([["first-title", OLD]]), {
			[OLD]: "same-bytes",
		});
		const second = reconcileSlugHistory(first, map([["second-title", NEW]]), {
			[NEW]: "same-bytes",
		});
		const THIRD = "10-19 What Anthers Is/10 Introduction/Third Title.md";
		const third = reconcileSlugHistory(second, map([["third-title", THIRD]]), {
			[THIRD]: "same-bytes",
		});
		expect(third.redirects).toEqual({
			"first-title": THIRD,
			"second-title": THIRD,
		});
	});

	test("duplicate content never guesses which path a slug belonged to", () => {
		const A = "10-19 What Anthers Is/10 Introduction/A.md";
		const B = "10-19 What Anthers Is/10 Introduction/B.md";
		const previous = reconcileSlugHistory(emptySlugHistory(), map([["a", A], ["b", B]]), {
			[A]: "identical",
			[B]: "identical",
		});
		const C = "10-19 What Anthers Is/10 Introduction/C.md";
		const state = reconcileSlugHistory(previous, map([["c", C]]), {
			[C]: "identical",
		});
		expect(state.redirects).toEqual({});
	});

	test("a live slug wins over history for the same address", () => {
		const previous = {
			documents: {
				[OLD]: { slug: "old-title", fingerprint: "gone" },
			},
			redirects: { "old-title": OLD },
		};
		const state = reconcileSlugHistory(previous, map([["old-title", NEW]]), {
			[NEW]: "different-bytes",
		});
		expect(state.redirects).toEqual({});
	});
});

describe("resolveSlugRedirect", () => {
	const current = map([["new-title", NEW]]);
	current.redirects = { "old-title": NEW };

	test("an old slug resolves to its current slug", () => {
		expect(resolveSlugRedirect("/old-title/", current)).toBe("new-title");
	});

	test("a current slug is never redirected", () => {
		expect(resolveSlugRedirect("/new-title", current)).toBeNull();
	});

	test("an unknown slug and an unpublished target both answer null", () => {
		expect(resolveSlugRedirect("/missing", current)).toBeNull();
		const deleted = map([["new-title", NEW]]);
		deleted.redirects = { "old-title": "10-19 What Anthers Is/Deleted.md" };
		expect(resolveSlugRedirect("/old-title", deleted)).toBeNull();
	});

	test("the redirect keeps the query string and leaves API paths alone", () => {
		expect(slugRedirectLocation("/old-title", "?view=task", current)).toBe(
			"/new-title?view=task",
		);
		expect(slugRedirectLocation("/api/files/tree", "", current)).toBeNull();
	});
});

describe("SlugHistoryStore — persistence across a restart", () => {
	const directory = join(tmpdir(), `anthers-slug-history-${process.pid}`);
	const file = join(directory, "slug-history.json");

	afterAll(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	test("a second store instance serves the history written by the first", async () => {
		const first = new SlugHistoryStore(file);
		await first.reconcile(map([["old-title", OLD]]), { [OLD]: "same-bytes" });

		const renamed = map([["new-title", NEW]]);
		await first.reconcile(renamed, { [NEW]: "same-bytes" });

		const afterRestart = new SlugHistoryStore(file);
		const redirects = await afterRestart.reconcile(renamed, { [NEW]: "same-bytes" });
		expect(redirects).toEqual({ "old-title": NEW });
	});

	test("a corrupt state file fails loudly rather than silently resetting", async () => {
		await mkdir(directory, { recursive: true });
		const corrupt = join(directory, "corrupt.json");
		await writeFile(corrupt, "{not json", "utf8");
		await expect(
			new SlugHistoryStore(corrupt).reconcile(map([["new-title", NEW]]), { [NEW]: "same-bytes" }),
		).rejects.toThrow("is not valid JSON");
	});
});
