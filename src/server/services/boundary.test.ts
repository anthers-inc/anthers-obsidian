// SPDX-License-Identifier: Apache-2.0
/**
 * The publish-boundary tests — the suite that fails on purpose before anyone trusts the boundary.
 *
 * The rule being tested (Anthers' publish boundary by location): everything outside the excluded
 * roots publishes, `Internal Wiki/` NEVER does and the answer for an unpublished path is the same
 * 404 a missing file gets, the public task board under `00-09 Metafiles/01 Tasks/` publishes
 * despite its excluded parent, attachments beside it do not, and `.base` files need their
 * allowlist entry because a base view enumerates.
 *
 * ⭐ Each case below is written from a real shape in the Anthers vault, not invented paths — the
 * internal-root task note, the attachments paste store, the board base, the certified-AOI PDF's
 * folder — because the boundary is only proven when it answers for the actual tree it will face.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPublishedPath, canContainPublished, normalizePath, DEFAULT_PUBLISH_INCLUDE } from "./boundary.js";

describe("boundary — the default publish shape", () => {
	test("a public reference page publishes", () => {
		expect(isPublishedPath("Anthers Overview.md")).toBe(true);
		expect(isPublishedPath("10-19 What Anthers Is/10 Introduction/10.01 What Anthers Is.md")).toBe(true);
	});

	test("a public task note publishes through its excluded ancestor", () => {
		expect(isPublishedPath("00-09 Metafiles/01 Tasks/Active/Some Task.md")).toBe(true);
		expect(isPublishedPath("00-09 Metafiles/01 Tasks/Done/Some Task.md")).toBe(true);
	});

	test("a task template inside 01 Tasks publishes with the board", () => {
		expect(isPublishedPath("00-09 Metafiles/01 Tasks/Templates/(T) Task.md")).toBe(true);
	});

	test("vault machinery beside the task roots does not publish", () => {
		expect(isPublishedPath("00-09 Metafiles/00 Attachments/Pasted image 20260917192658.png")).toBe(false);
	});

	test("a published attachment publishes from inside the excluded attachment store", () => {
		expect(
			isPublishedPath("00-09 Metafiles/00 Attachments/Published/First Light — Released.png"),
		).toBe(true);
		expect(canContainPublished("00-09 Metafiles/00 Attachments")).toBe(true);
		expect(canContainPublished("00-09 Metafiles/00 Attachments/Published")).toBe(true);
	});

	test("Internal Wiki never publishes, at any depth, including its mirror-shaped task roots", () => {
		expect(isPublishedPath("Internal Wiki/10-19 Governance & Records/13 - Compliance Calendar.md")).toBe(false);
		expect(isPublishedPath("Internal Wiki/00-09 Metafiles/01 Tasks/Active/An Internal Task.md")).toBe(false);
	});

	test("agent machinery does not publish", () => {
		expect(isPublishedPath("90-99 Agents/Anthers Agents Hub.md")).toBe(false);
	});

	test("the board base publishes by allowlist; another base at vault root does not", () => {
		expect(isPublishedPath("Anthers Tasks.base")).toBe(true);
		expect(isPublishedPath("Some Other.base")).toBe(false);
	});

	test("canvas publishes under the folder rules — fixed drawing content, enumerates nothing", () => {
		expect(isPublishedPath("Some Canvas.canvas")).toBe(true);
	});

	test("dotfiles and dot-folders never publish, regardless of what they are", () => {
		expect(isPublishedPath(".stignore")).toBe(false);
		expect(isPublishedPath(".agents/audits/broken-links.md")).toBe(false);
		expect(isPublishedPath(".obsidian/app.json")).toBe(false);
		expect(isPublishedPath(".trash/something.md")).toBe(false);
		expect(canContainPublished(".agents")).toBe(false);
	});

	test("a public attachment folder's file publishes where the folder rules put it", () => {
		// The certified AOI PDF's home: a subject-area folder, inside the published set.
		expect(isPublishedPath("60-69 The Organization/62 Filings & Public Records/Certified AOI for Anthers 20260828.pdf")).toBe(true);
	});
});

describe("boundary — directory pruning", () => {
	test("an excluded root prunes whole", () => {
		expect(canContainPublished("Internal Wiki")).toBe(false);
		expect(canContainPublished("90-99 Agents")).toBe(false);
	});

	test("the mixed folders stay walkable; their unpublished children prune", () => {
		expect(canContainPublished("00-09 Metafiles")).toBe(true);
		expect(canContainPublished("00-09 Metafiles/00 Attachments")).toBe(true);
		expect(canContainPublished("00-09 Metafiles/00 Attachments/Drafts")).toBe(false);
		expect(canContainPublished("00-09 Metafiles/01 Tasks")).toBe(true);
	});

	test("a published band prunes nothing", () => {
		expect(canContainPublished("10-19 What Anthers Is")).toBe(true);
	});
});

describe("boundary — path normalization", () => {
	test("slashes and suffixes stop mattering", () => {
		expect(normalizePath("/Internal Wiki/")).toBe("Internal Wiki");
		expect(normalizePath("Internal\\Wiki")).toBe("Internal/Wiki");
		expect(isPublishedPath("/Internal Wiki/")).toBe(false);
	});
});

describe("boundary — through the actual routes", () => {
	let app: { fetch: (req: Request) => Promise<Response> };
	// The fixture lives in the OS temp dir, not the repository — the tests may run inside
	// the shipped image as an unprivileged user, where the repo root is not writable.
	const FIXTURE = join(tmpdir(), "anthers-obsidian-boundary-fixture");
	const OUTSIDE = join(tmpdir(), "anthers-obsidian-boundary-outside");

	beforeAll(async () => {
		process.env.VAULT_PATH = FIXTURE;
		process.env.SLUG_HISTORY_PATH = join(FIXTURE, "slug-history.json");
		await mkdir(join(FIXTURE, "00-09 Metafiles/01 Tasks/Active"), { recursive: true });
		await mkdir(join(FIXTURE, "00-09 Metafiles/00 Attachments/Published"), { recursive: true });
		await mkdir(join(FIXTURE, "Internal Wiki"), { recursive: true });
		await mkdir(OUTSIDE, { recursive: true });
		await writeFile(join(FIXTURE, "Anthers Overview.md"), "A public page");
		await writeFile(join(FIXTURE, "00-09 Metafiles/01 Tasks/Active/Public Task.md"), "A public task");
		await writeFile(join(FIXTURE, "00-09 Metafiles/notes-attachment.txt"), "machinery");
		await writeFile(join(FIXTURE, "00-09 Metafiles/00 Attachments/Published/screenshot.png"), "not a real png");
		await writeFile(join(FIXTURE, "Internal Wiki/Internal Doc.md"), "internal");
		await writeFile(join(FIXTURE, "Anthers Tasks.base"), "{}");
		// Symlinks a synced vault could carry: one escaping the vault (file and directory),
		// and one pointing a published name at an unpublished page inside the vault.
		await writeFile(join(OUTSIDE, "secret.md"), "outside secret");
		await writeFile(join(OUTSIDE, "secret.txt"), "outside secret");
		await symlink(join(OUTSIDE, "secret.md"), join(FIXTURE, "Escaped.md"));
		await symlink(
			join(OUTSIDE, "secret.txt"),
			join(FIXTURE, "00-09 Metafiles/01 Tasks/Active/Escaped Task.txt"),
		);
		await symlink(OUTSIDE, join(FIXTURE, "Escaped Dir"));
		await symlink(
			join(FIXTURE, "Internal Wiki/Internal Doc.md"),
			join(FIXTURE, "Published Internal.md"),
		);
		// Dynamic import after the env is set — vault.ts reads VAULT_PATH at module scope.
		// The default export carries { port, fetch }; fetch is what the tests drive.
		app = ((await import("../index.js")).default ?? (await import("../index.js"))) as {
			fetch: (req: Request) => Promise<Response>;
		};
	});

	afterAll(async () => {
		await rm(FIXTURE, { recursive: true, force: true });
		await rm(OUTSIDE, { recursive: true, force: true });
	});

	test("a public page answers 200", async () => {
		const res = await app.fetch(new Request("http://localhost/api/files/Anthers%20Overview.md"));
		expect(res.status).toBe(200);
	});

	test("an internal page answers the same 404 a missing file gets — never a forbidden, never a confirmation", async () => {
		const res = await app.fetch(new Request("http://localhost/api/files/Internal%20Wiki/Internal%20Doc.md"));
		expect(res.status).toBe(404);
	});

	test("an unpublished attachment answers 404 too", async () => {
		const res = await app.fetch(new Request("http://localhost/api/files/00-09%20Metafiles/notes-attachment.txt"));
		expect(res.status).toBe(404);
	});

	test("the tree carries the public task board and the board base, and neither excluded root", async () => {
		const res = await app.fetch(new Request("http://localhost/api/files/tree"));
		const tree = (await res.json()) as { children: Array<{ name: string }> };
		const names = JSON.stringify(tree.children);
		expect(names).toContain("01 Tasks");
		expect(names).toContain("Anthers Tasks.base");
		expect(names).not.toContain("Internal Wiki");
	});

	/**
	 * The tree is the sidebar's navigation, and it is cached. Syncthing can deliver a whole
	 * folder after the first read, and the watcher's rebuild has to make it appear without a
	 * restart — the failure is a folder whose pages answer at their own addresses but never
	 * show up in the tree.
	 */
	test("a folder that arrives after the tree was cached appears after a rebuild", async () => {
		const first = (await (await app.fetch(new Request("http://localhost/api/files/tree"))).json()) as {
			children: unknown[];
		};
		expect(JSON.stringify(first.children)).not.toContain("43 Monthly Reports");

		await mkdir(join(FIXTURE, "40-49 Financials/43 Monthly Reports"), { recursive: true });
		await writeFile(
			join(FIXTURE, "40-49 Financials/43 Monthly Reports/43.00 Monthly Reports.md"),
			"The monthly reports",
		);

		const { rebuildAll } = await import("../rebuild.js");
		await rebuildAll();

		const after = (await (await app.fetch(new Request("http://localhost/api/files/tree"))).json()) as {
			children: unknown[];
		};
		expect(JSON.stringify(after.children)).toContain("43 Monthly Reports");
	});

	test("a fully qualified attachment embed resolves by its own path", async () => {
		// The route's map is populated by the build, which `import.meta.main` skips in tests.
		const { rebuildAll } = await import("../rebuild.js");
		await rebuildAll();
		const res = await app.fetch(new Request("http://localhost/api/files/resolve-map"));
		const map = (await res.json()) as Record<string, string[]>;
		expect(map["00-09 metafiles/00 attachments/published/screenshot.png"]).toEqual([
			"00-09 Metafiles/00 Attachments/Published/screenshot.png",
		]);
	});

	test("path traversal is refused with the same 404 discipline", async () => {
		const res = await app.fetch(new Request("http://localhost/api/files/..%2F..%2Fetc%2Fpasswd"));
		expect([403, 404]).toContain(res.status);
	});

	test("a symlink inside the vault cannot serve a file outside it", async () => {
		for (const path of [
			"Escaped.md",
			"Escaped%20Dir/secret.md",
			"00-09%20Metafiles/01%20Tasks/Active/Escaped%20Task.txt",
		]) {
			const res = await app.fetch(new Request(`http://localhost/api/files/${path}`));
			expect(res.status, path).toBe(403);
			expect(await res.text(), path).not.toContain("outside secret");
		}
	});

	test("a symlink named published cannot point at an unpublished page inside the vault", async () => {
		const res = await app.fetch(new Request("http://localhost/api/files/Published%20Internal.md"));
		expect(res.status).toBe(404);
		expect(await res.text()).not.toContain("internal");
	});

	test("every vault walk skips symlinks", async () => {
		const { listAllMarkdownFiles, listPublishedFiles } = await import("./vault.js");
		for (const files of [await listAllMarkdownFiles(), await listPublishedFiles()]) {
			expect(files.some((f) => f.includes("Escaped"))).toBe(false);
		}
		const { rebuildAll } = await import("../rebuild.js");
		await rebuildAll();
		const tree = await (await app.fetch(new Request("http://localhost/api/files/tree"))).json();
		expect(JSON.stringify(tree)).not.toContain("Escaped");
		expect(JSON.stringify(tree)).not.toContain("Published Internal");
	});

	test("a sibling path sharing the vault root's prefix is not inside the vault", async () => {
		const { resolveVaultPath } = await import("./vault.js");
		const sibling = `${FIXTURE}-evil`;
		await mkdir(sibling, { recursive: true });
		await writeFile(join(sibling, "Evil.md"), "evil");
		try {
			expect(() => resolveVaultPath(`../${sibling.split("/").pop()}/Evil.md`)).toThrow(
				"Path traversal detected",
			);
			const res = await app.fetch(
				new Request(
					`http://localhost/api/files/..%2F${sibling.split("/").pop()}%2FEvil.md`,
				),
			);
			expect([403, 404]).toContain(res.status);
		} finally {
			await rm(sibling, { recursive: true, force: true });
		}
	});

	test("an old slug answers a real permanent redirect through the app", async () => {
		const { getSlugMap, setSlugMap } = await import("../routes/files.js");
		const original = getSlugMap();
		setSlugMap({
			...original,
			redirects: { ...original.redirects, "old-overview": "Anthers Overview.md" },
		});
		try {
			const res = await app.fetch(new Request("http://localhost/old-overview?from=test"));
			expect(res.status).toBe(308);
			expect(res.headers.get("Location")).toBe("/overview?from=test");
		} finally {
			setSlugMap(original);
		}
	});
});

describe("boundary — the sync ignore list stays in step", () => {
	/**
	 * 🚨 The failure this catches: the server added `00-09 Metafiles/00 Attachments/Published`
	 * to `PUBLISH_INCLUDE`, but the sync-side ignore list still excluded the whole attachment
	 * store. The server would have served the images; they never arrived, and every guide
	 * rendered without its screenshots. Every default include needs a negation for itself and
	 * for each ancestor below the excluded root, above the general exclude that would swallow it.
	 */
	test("every default include is re-included above the exclude that would swallow it", async () => {
		const ignore = await Bun.file(new URL("../../../vault-sync-ignore.example", import.meta.url)).text();
		const patterns = new Set(ignore.split("\n").map((line) => line.trim()));
		for (const include of DEFAULT_PUBLISH_INCLUDE.split(",")) {
			const prefix = include.trim();
			const segments = prefix.split("/");
			for (let depth = 2; depth <= segments.length; depth++) {
				const dir = segments.slice(0, depth).join("/");
				expect(patterns).toContain(`!/${dir}`);
			}
			expect(patterns).toContain(`!/${prefix}/**`);
		}
	});
});