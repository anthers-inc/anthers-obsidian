// SPDX-License-Identifier: Apache-2.0
import { useRef, useEffect, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { createMarkdownRenderer, renderMarkdown, type ResolveMap } from "../../lib/markdown";

interface MarkdownRendererProps {
  content: string;
  resolveMap: ResolveMap;
  slugByPath?: Record<string, string>;
}

export default function MarkdownRenderer({
  content,
  resolveMap,
  slugByPath,
}: MarkdownRendererProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  const html = useMemo(() => {
    const md = createMarkdownRenderer(resolveMap, slugByPath);
    return renderMarkdown(md, content);
  }, [content, resolveMap, slugByPath]);

  // Intercept clicks on internal links for client-side navigation
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    function handleClick(e: MouseEvent) {
      const target = (e.target as HTMLElement).closest("a");
      if (!target) return;

      const href = target.getAttribute("href");
      if (!href) return;

      // Internal-only: the site's own slugs. External URLs, mailto and the API are untouched,
      // and an inert (href-less) wikilink never reaches this branch at all.
      if (href.startsWith("/") && !href.startsWith("/api") && !href.startsWith("/graph")) {
        e.preventDefault();
        navigate(href);
      }
    }

    container.addEventListener("click", handleClick);
    return () => container.removeEventListener("click", handleClick);
  }, [navigate]);

  /**
   * Mermaid fences arrive as a wrapper around their ordinary code block. Pele replaces the
   * fallback with an SVG and loads the diagram type on demand; the fallback stays in place
   * if the renderer's chunk cannot be fetched, so the source is never lost. The effect runs
   * after every render because `dangerouslySetInnerHTML` replaces the wrappers wholesale.
   */
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const diagrams = container.querySelectorAll<HTMLElement>(".mermaid-diagram[data-mermaid]");
    if (diagrams.length === 0) return;

    let cancelled = false;
    const mounted: Array<{ destroy: () => void }> = [];

    void (async () => {
      const pele = await import("pele/lazy").catch(() => null);
      if (!pele) return;

      for (const diagram of diagrams) {
        if (cancelled) return;
        const source = diagram.querySelector("code")?.textContent ?? "";
        if (!source) continue;

        diagram.replaceChildren();
        const instance = await pele.mountAsync(diagram, source);
        if (cancelled) {
          instance.destroy();
          return;
        }
        mounted.push(instance);
      }
    })();

    return () => {
      cancelled = true;
      for (const instance of mounted) instance.destroy();
    };
  }, [html]);

  return (
    <div
      ref={containerRef}
      className="markdown-rendered"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
