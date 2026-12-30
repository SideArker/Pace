import { useTheme, type ThemePalette } from "../shared/colors.js";
import { ThemedRule } from "./ThemedRule.js";
import { Box, Text } from "ink";
import { terminalLink } from "../core/system/links.js";
import stringWidth from "string-width";
import { wrapDisplayRuns } from "./display-wrap.js";
import { codeBlockRows, isCodeFenceClose, matchCodeFence } from "./markdown/code-block.js";
import {
  selectionSpanForRow,
  sliceGraphemesByColumns,
  type BlockSelection,
  type RowSelectionSpan,
} from "../ui/features/selection-range.js";

type MarkdownRun = { text: string; color?: keyof ThemePalette; bold?: boolean; italic?: boolean; underline?: boolean; dimColor?: boolean; code?: boolean; url?: string };

type Table = { header: string[]; rows: string[][]; align: ("left" | "center" | "right")[] };

export function trimBlankLines(source: string): string {
  return source.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").replace(/(?:\n[ \t]*)+$/, "");
}

function markdownRuns(source: string): MarkdownRun[] {
  const runs: MarkdownRun[] = [];
  const pattern = /(`[^`]+`|\*\*(?!\s)(?:[^*]|\*(?!\*))+?(?<!\s)\*\*|(?<![\p{L}\p{N}_])__(?!\s)(?:[^_]|_(?!_))+?(?<!\s)__(?![\p{L}\p{N}_])|~~(?!\s)(?:[^~]|~(?!~))+?(?<!\s)~~|(?<!\*)\*(?!\*|\s)[^*]+?(?<!\s)\*(?!\*)|(?<![\p{L}\p{N}_])_(?!_|\s)[^_]+?(?<!\s)_(?![\p{L}\p{N}_])|\[[^\]]+\]\((?:<[^>]+>|(?:[^()]|\([^()]*\))+?)\))/gu;
  let offset = 0;
  for (const match of source.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > offset) runs.push({ text: source.slice(offset, index) });
    const token = match[0];
    if (token.startsWith("`")) runs.push({ text: token.slice(1, -1), code: true, color: "foreground" });
    else if (token.startsWith("**") || token.startsWith("__")) runs.push({ text: token.slice(2, -2), bold: true });
    else if (token.startsWith("~~")) runs.push({ text: token.slice(2, -2), dimColor: true });
    else if (token.startsWith("*") || token.startsWith("_")) runs.push({ text: token.slice(1, -1), italic: true });
    else {
      const link = /^\[([^\]]+)\]\((.+)\)$/.exec(token)!;
      runs.push({ text: link[1]!, color: "secondary", underline: true, url: link[2] });
    }
    offset = index + token.length;
  }
  if (offset < source.length) runs.push({ text: source.slice(offset) });
  return runs.length ? runs : [{ text: source }];
}

function tableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  const cells: string[] = [];
  let cell = "";
  let code = false;
  for (let i = 0; i < trimmed.length; i++) {
    const char = trimmed[i]!;
    if (char === "\\" && trimmed[i + 1] === "|") { cell += "|"; i++; }
    else if (char === "`") { code = !code; cell += char; }
    else if (char === "|" && !code) { cells.push(cell.trim()); cell = ""; }
    else cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

function tableAt(lines: string[], index: number): Table | undefined {
  const headerLine = lines[index];
  const ruleLine = lines[index + 1];
  if (!headerLine || !ruleLine || (!headerLine.includes("|") && !ruleLine.includes("|"))) return undefined;
  const header = tableCells(headerLine);
  const rules = tableCells(ruleLine);
  if (header.length !== rules.length || !rules.every(cell => /^:?-{3,}:?$/.test(cell))) return undefined;
  const align = rules.map(cell => cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : "left");
  const rows: string[][] = [];
  for (let i = index + 2; i < lines.length && lines[i]?.includes("|"); i++) rows.push(tableCells(lines[i]!));
  return { header, rows, align };
}

function displayedText(source: string): string {
  return markdownRuns(source).map(run => run.text).join("");
}

function columnWidths(table: Table, available: number): number[] {
  const widths = table.header.map((cell, index) => Math.max(3, ...[cell, ...table.rows.map(row => row[index] ?? "")].map(value => stringWidth(displayedText(value)))));
  const room = Math.max(table.header.length, available - (table.header.length * 3 + 1));
  while (widths.reduce((sum, width) => sum + width, 0) > room) {
    const widest = Math.max(...widths);
    const index = widths.findIndex(width => width === widest);
    if (widest <= 1) break;
    widths[index]!--;
  }
  return widths;
}

function Runs({
  runs,
  color,
  bold = false,
  gutterWidth = 0,
  selectionSpan,
  highlightColor,
}: {
  runs: MarkdownRun[];
  color?: string;
  bold?: boolean;
  gutterWidth?: number;
  selectionSpan?: RowSelectionSpan;
  highlightColor?: string;
}) {
  const theme = useTheme();
  if (!selectionSpan) {
    return (
      <Text color={color} bold={bold}>
        {runs.map((run, index) => (
          <Text
            key={index}
            color={run.color ? theme[run.color] : color}
            backgroundColor={run.code ? theme.codeBg : undefined}
            bold={bold || run.bold}
            italic={run.italic}
            underline={run.underline}
            dimColor={run.dimColor}
          >
            {run.url ? terminalLink(run.text, run.url) : run.text}
          </Text>
        ))}
      </Text>
    );
  }
  const selStart = gutterWidth + selectionSpan.startCol;
  const selEnd = selectionSpan.endCol === Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : gutterWidth + selectionSpan.endCol;
  const activeHighlight = highlightColor ?? theme.focus ?? theme.primary;
  let col = 0;
  return (
    <Text color={color} bold={bold}>
      {runs.map((run, index) => {
        const runColor = run.color ? theme[run.color] : color;
        const runBg = run.code ? theme.codeBg : undefined;
        const runBold = bold || run.bold;
        const runWidth = stringWidth(run.text);
        const runStart = col;
        const runEnd = col + runWidth;
        col = runEnd;
        const overlapStart = Math.max(runStart, selStart);
        const overlapEnd = Math.min(runEnd, selEnd);
        if (overlapEnd <= overlapStart) {
          return (
            <Text key={index} color={runColor} backgroundColor={runBg} bold={runBold} italic={run.italic} underline={run.underline} dimColor={run.dimColor}>
              {run.url ? terminalLink(run.text, run.url) : run.text}
            </Text>
          );
        }
        const { before, selected, after } = sliceGraphemesByColumns(run.text, overlapStart - runStart, overlapEnd - runStart);
        return (
          <Text key={index}>
            {before ? <Text color={runColor} backgroundColor={runBg} bold={runBold} italic={run.italic} underline={run.underline} dimColor={run.dimColor}>{before}</Text> : null}
            {selected ? <Text inverse color={activeHighlight} bold={runBold} italic={run.italic} underline={run.underline}>{selected}</Text> : null}
            {after ? <Text color={runColor} backgroundColor={runBg} bold={runBold} italic={run.italic} underline={run.underline} dimColor={run.dimColor}>{after}</Text> : null}
          </Text>
        );
      })}
    </Text>
  );
}
export type MarkdownRow = {
  runs: MarkdownRun[];
  rule?: number;
  codeBlock?: boolean;
  /** Sanitized plain text without leading decorative gutter (for clean copy/selection). */
  rawText?: string;
  gutterWidth?: number;
  hardBreak?: boolean;
  /** True when a soft wrap dropped whitespace between words (rejoin with a space). */
  wrapSpace?: boolean;
  visualPad?: boolean;
};
const layouts = new WeakMap<object, { source: string; width: number; rows: MarkdownRow[] }>();

/** Parse before windowing, so fences, links and table geometry survive scrolling. */
export function markdownRows(source: string, width: number, owner?: object): readonly MarkdownRow[] {
  width = Math.max(1, width);
  source = trimBlankLines(source).replace(/\t/g, '  ');
  const cached = owner ? layouts.get(owner) : undefined;
  if (cached?.source === source && cached.width === width) return cached.rows;
  const rows: MarkdownRow[] = [];
  const push = (runs: MarkdownRun[], meta?: Pick<MarkdownRow, "rawText" | "gutterWidth" | "hardBreak" | "visualPad">) =>
    rows.push({ runs, ...meta });
  const inline = (text: string, indent = 0, prefix: MarkdownRun[] = [], style: Partial<MarkdownRun> = {}, repeat = false, stripPrefix = false) => {
    const prefixWidth = stringWidth(prefix.map(run => run.text).join(''));
    const wrapped = wrapDisplayRuns(markdownRuns(text.replace(/\t/g, '  ')).map(run => ({ ...style, ...run })), Math.max(1, width - indent - prefixWidth), { allowOverflow: true });
    wrapped.forEach((runs, i) => {
      const lead = ' '.repeat(indent);
      const shownPrefix = i === 0 || repeat ? prefix : [{ text: ' '.repeat(prefixWidth) }];
      const bodyRuns = runs.length ? runs : [{ text: ' ' }];
      const bodyText = runs.map(run => run.text).join('');
      const prefixText = shownPrefix.map(run => run.text).join('');
      const isLast = i === wrapped.length - 1;
      const nextText = isLast ? '' : wrapped[i + 1]!.map(run => run.text).join('');
      const wrapSpace = !isLast && !/\s$/.test(bodyText) && !/^\s/.test(nextText)
        && text.includes(`${bodyText.slice(-1)} ${nextText.slice(0, 1)}`);
      push(
        [{ text: lead }, ...shownPrefix, ...bodyRuns],
        {
          rawText: stripPrefix ? `${lead}${bodyText}` : `${lead}${prefixText}${bodyText}`,
          gutterWidth: stripPrefix ? indent + prefixWidth : 0,
          hardBreak: isLast,
          ...(wrapSpace ? { wrapSpace: true } : {}),
        },
      );
    });
  };
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = matchCodeFence(line);
    if (fence) {
      const start = ++i;
      // Literal code never passes through the inline Markdown parser.
      while (i < lines.length && !isCodeFenceClose(lines[i]!, fence.marker)) i++;
      rows.push(...codeBlockRows(lines.slice(start, i), fence.lang, width));
      continue;
    }
    const table = tableAt(lines, i);
    if (table) {
      const widths = columnWidths(table, width);
      let wrapped: MarkdownRun[][][][] = [];
      try { wrapped = [table.header, ...table.rows].map(cells => widths.map((size, index) => wrapDisplayRuns(markdownRuns(cells[index] ?? ''), size))); }
      catch { /* Wide graphemes use the existing stacked fallback. */ }
      if (width <= table.header.length * 6 + 1 || !wrapped.length) {
        for (const cells of table.rows.length ? table.rows : [table.header.map(() => '')]) {
          table.header.forEach((heading, index) => {
            const runs = [...markdownRuns(heading).map(run => ({ ...run, bold: true, color: run.color ?? 'foreground' as const })), { text: table.rows.length ? ': ' : '' }, ...markdownRuns(cells[index] ?? '')];
            const wrappedRuns = wrapDisplayRuns(runs, Math.max(2, width - 2));
            wrappedRuns.forEach((row, rowIdx) => push(
              [{ text: '│ ', color: 'dim' }, ...row],
              { rawText: row.map(r => r.text).join(''), gutterWidth: 2, hardBreak: rowIdx === wrappedRuns.length - 1 },
            ));
          });
        }
      } else {
        const border = (left: string, middle: string, right: string) =>
          push([{ text: left + widths.map(size => '─'.repeat(size + 2)).join(middle) + right, color: 'dim' }], { rawText: "", gutterWidth: 0, hardBreak: true, visualPad: true });
        border('┌', '┬', '┐');
        wrapped.forEach((cells, rowIndex) => {
          if (rowIndex) border('├', '┼', '┤');
          for (let y = 0; y < Math.max(...cells.map(cell => cell.length)); y++) {
            const row: MarkdownRun[] = [{ text: '│ ', color: 'dim' }];
            const plainCells: string[] = [];
            widths.forEach((size, index) => {
              const runs = cells[index]?.[y] ?? [];
              plainCells.push(runs.map(run => run.text).join(''));
              const padding = Math.max(0, size - stringWidth(runs.map(run => run.text).join('')));
              const left = table.align[index] === 'right' ? padding : table.align[index] === 'center' ? Math.floor(padding / 2) : 0;
              row.push({ text: ' '.repeat(left) }, ...runs.map(run => rowIndex === 0 ? { ...run, bold: true, color: run.color ?? 'foreground' as const } : run), { text: ' '.repeat(padding - left) }, { text: index === widths.length - 1 ? ' │' : ' │ ', color: 'dim' });
            });
            push(row, { rawText: plainCells.join('\t'), gutterWidth: 2, hardBreak: true });
          }
        });
        border('└', '┴', '┘');
      }
      i += 1 + table.rows.length;
      continue;
    }
    if (/^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)) {
      rows.push({ runs: [], rule: Math.max(3, Math.min(width, 56)), rawText: "", gutterWidth: 0, hardBreak: true, visualPad: true });
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      if (width >= 40 && i > 0 && lines[i - 1]?.trim()) push([{ text: ' ' }], { rawText: "", gutterWidth: 0, hardBreak: true });
      const markerColor = level === 1 ? 'primary' : level === 2 ? 'secondary' : 'muted';
      const textColor = level <= 3 ? 'foreground' : 'muted';
      inline(heading[2]!, 0, [{ text: level === 3 ? '▎ ' : level < 3 ? '◆ ' : '• ', color: markerColor, bold: true }], { color: textColor, bold: true }, false, true);
      continue;
    }
    const list = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (list) {
      const indent = Math.min(12, list[1]!.replace(/\t/g, '  ').length, Math.max(0, width - 4));
      const task = /^\[([ xX])\]\s+(.*)$/.exec(list[3]!);
      const checked = task && task[1]!.toLowerCase() === 'x';
      const marker = task ? checked ? '☑ ' : '☐ ' : /^\d/.test(list[2]!) ? `${list[2]} ` : '• ';
      inline(task?.[2] ?? list[3]!, indent, [{ text: marker, color: checked ? 'success' : 'muted' }]);
      continue;
    }
    const quote = /^ {0,3}>\s?(.*)$/.exec(line);
    if (quote) { inline(quote[1]!, 0, [{ text: '│ ', color: 'dim' }], { color: 'muted' }, true, true); continue; }
    const expanded = line.replace(/\t/g, '  ');
    const leading = expanded.trim() ? /^ */.exec(expanded)![0].length : 0;
    const indent = leading >= 2 ? Math.min(12, leading, Math.max(0, width - 4)) : 0;
    inline(indent ? expanded.slice(leading) : expanded, indent);
  }
  if (owner) layouts.set(owner, { source, width, rows });
  return rows;
}

function CodeRow({
  runs,
  width,
  color,
  gutterWidth = 0,
  selectionSpan,
  highlightColor,
}: {
  runs: MarkdownRun[];
  width: number;
  color?: string;
  gutterWidth?: number;
  selectionSpan?: RowSelectionSpan;
  highlightColor?: string;
}) {
  const theme = useTheme();
  return (
    <Box width={width} backgroundColor={theme.codeBg}>
      <Runs
        runs={runs}
        color={theme.foreground ?? color}
        gutterWidth={gutterWidth}
        selectionSpan={selectionSpan}
        highlightColor={highlightColor}
      />
    </Box>
  );
}

export function MarkdownText({
  source,
  color,
  width = 72,
  rowWindow,
  owner,
  selection,
  selectionRowOffset = 0,
}: {
  source: string;
  color?: string;
  width?: number;
  rowWindow?: { offset: number; rows: number };
  owner?: object;
  selection?: BlockSelection;
  selectionRowOffset?: number;
}) {
  const theme = useTheme();
  const rows = markdownRows(source, width, owner);
  const offset = rowWindow?.offset ?? 0;
  const visible = rowWindow ? rows.slice(offset, offset + rowWindow.rows) : rows;
  return (
    <Box flexDirection="column">
      {visible.map((row, i) => {
        const absoluteRow = offset + i;
        const selectionSpan = row.visualPad || row.rule
          ? undefined
          : selectionSpanForRow(selection, selectionRowOffset + absoluteRow);
        return row.rule
          ? <ThemedRule key={absoluteRow} width={row.rule} />
          : row.codeBlock
            ? (
              <CodeRow
                key={absoluteRow}
                width={width}
                runs={row.runs}
                color={color}
                gutterWidth={row.gutterWidth ?? 0}
                selectionSpan={selectionSpan}
                highlightColor={theme.focus}
              />
            )
            : (
              <Runs
                key={absoluteRow}
                runs={row.runs}
                color={color}
                gutterWidth={row.gutterWidth ?? 0}
                selectionSpan={selectionSpan}
                highlightColor={theme.focus}
              />
            );
      })}
    </Box>
  );
}
