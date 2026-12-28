# Markdown renderer comparison

The four `markdown-render-*.png` images show the same [fixture](markdown-render-fixture.md) at 70 and 100 columns. The `before` images use `TranscriptMarkdown.tsx` from the parent of commit `35403b8`; the `after` images use the current renderer. Both use Ink's `renderToString` with the default theme and forced true color. The resulting ANSI text was rasterized using DejaVu Sans Mono, with Noto Sans CJK for wide characters.

These are static component render images. They make the inline code, link color, headings, lists, tables and wrapping reviewable; they are not screenshots of the full application, do not exercise fullscreen or inline scrolling, and cannot replace comparison with the owner's screenshots.
