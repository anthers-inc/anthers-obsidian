// SPDX-License-Identifier: Apache-2.0
const result = await Bun.build({
  entrypoints: ["./src/client/index.html"],
  outdir: "./build",
  publicPath: "/",
  minify: true,
  // The Mermaid renderer is a page-weight only pages with a diagram should pay. Pele's
  // lazy entry point imports each diagram type dynamically, and splitting turns those
  // imports into chunks fetched on first use rather than into the entry bundle.
  splitting: true,
});

if (!result.success) {
  console.error("Build failed:");
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

console.log(`Build complete: ${result.outputs.length} files`);
