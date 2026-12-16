import { useTheme, type ThemePalette } from "../shared/colors.js";
import { ThemedRule } from "./ThemedRule.js";
import { Box, Text } from "ink";
import { terminalLink } from "../core/system/links.js";
import stringWidth from "string-width";
import { wrapDisplayRuns } from "./display-wrap.js";

type MarkdownRun = { text: string; color?: string; bold?: boolean; italic?: boolean; underline?: boolean; dimColor?: boolean; code?: boolean; url?: string };

type Table = { header: string[]; rows: string[][]; align: ("left" | "center" | "right")[] };

export function trimBlankLines(source: string): string {
  return source.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").replace(/(?:\n[ \t]*)+$/, "");
}

function markdownRuns(source: string, theme?: ThemePalette): MarkdownRun[] {
  const runs: MarkdownRun[] = [];
  const pattern = /(`[^`]+`|\*\*(?!\s)(?:[^*]|\*(?!\*))+?(?<!\s)\*\*|(?<![\p{L}\p{N}_])__(?!\s)(?:[^_]|_(?!_))+?(?<!\s)__(?![\p{L}\p{N}_])|~~(?!\s)(?:[^~]|~(?!~))+?(?<!\s)~~|(?<!\*)\*(?!\*|\s)[^*]+?(?<!\s)\*(?!\*)|(?<![\p{L}\p{N}_])_(?!_|\s)[^_]+?(?<!\s)_(?![\p{L}\p{N}_])|\[[^\]]+\]\((?:<[^>]+>|(?:[^()]|\([^()]*\))+?)\))/gu;
  let offset = 0;
  for (const match of source.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > offset) runs.push({ text: source.slice(offset, index) });
    const token = match[0];
    if (token.startsWith("`")) runs.push({ text: token.slice(1, -1), code: true, color: theme?.warning });
    else if (token.startsWith("**") || token.startsWith("__")) runs.push({ text: token.slice(2, -2), bold: true });
    else if (token.startsWith("~~")) runs.push({ text: token.slice(2, -2), dimColor: true });
    else if (token.startsWith("*") || token.startsWith("_")) runs.push({ text: token.slice(1, -1), italic: true });
    else {
      const link = /^\[([^\]]+)\]\((.+)\)$/.exec(token)!;
      runs.push({ text: link[1]!, color: theme?.primary, underline: true, url: link[2] });
    }
    offset = index + token.length;
  }
  if (offset < source.length) runs.push({ text: source.slice(offset) });
  return runs.length ? runs : [{ text: source }];
}

function Inline({ source, color, bold = false, width }: { source: string; color?: string; bold?: boolean; width: number }) {
  const theme = useTheme();
  const lines = source
    ? wrapDisplayRuns(markdownRuns(source.replace(/\t/g, "  "), theme), Math.max(1, width), { allowOverflow: true })
    : [[]];
  return (
    <Box flexDirection="column">
      {lines.map((runs, index) => (
        <Runs key={index} runs={runs.length ? runs : [{ text: " " }]} color={color} bold={bold} />
      ))}
    </Box>
  );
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

function Runs({ runs, color, bold = false }: { runs: MarkdownRun[]; color?: string; bold?: boolean }) {
  const theme = useTheme();
  return <Text color={color} bold={bold}>{runs.map((run, index) => <Text key={index} color={run.color ?? color} bold={bold || run.bold} italic={run.italic} underline={run.underline} dimColor={run.dimColor}>{run.code ? <Text backgroundColor={theme.codeBg}>{run.text}</Text> : run.url ? terminalLink(run.text, run.url) : run.text}</Text>)}</Text>;
}
function TableBlock({ table, color, width }: { table: Table; color?: string; width: number }) {
  const theme = useTheme();
  const widths = columnWidths(table, width);
  let wrapped: MarkdownRun[][][][] = [];
  try { wrapped = [table.header, ...table.rows].map(cells => widths.map((size, index) => wrapDisplayRuns(markdownRuns(cells[index] ?? "", theme), size))); }
  catch { /* A wide grapheme needs the stacked layout rather than a one-column cell. */ }
  if (width <= table.header.length * 6 + 1 || !wrapped.length) {
    const rows = table.rows.length ? table.rows : [table.header.map(() => "")];
    const room = Math.max(2, width - 2);
    return <Box flexDirection="column" width={width}>{rows.map((cells, rowIndex) => <Box key={rowIndex} flexDirection="column" width={width}>
      {table.header.flatMap((heading, index) => wrapDisplayRuns([
        ...markdownRuns(heading, theme).map(run => ({ ...run, bold: true, color: theme.secondary })),
        { text: table.rows.length ? ": " : "" }, ...markdownRuns(cells[index] ?? "", theme),
      ], room).map((runs, line) => <Box key={`${index}-${line}`}><Text color={theme.dim}>│ </Text><Runs runs={runs} color={color} /></Box>))}
    </Box>)}</Box>;
  }
  const border = (left: string, middle: string, right: string) => left + widths.map(size => "─".repeat(size + 2)).join(middle) + right;
  const row = (cells: MarkdownRun[][][], header: boolean, key: string) => <Box key={key} flexDirection="column">{Array.from({ length: Math.max(...cells.map(lines => lines.length)) }, (_, line) => <Box key={line} flexDirection="row">
    <Text color={theme.dim}>│ </Text>
    {widths.map((size, index) => {
      const runs = cells[index]?.[line] ?? [];
      const padding = Math.max(0, size - stringWidth(runs.map(run => run.text).join("")));
      const alignment = table.align[index];
      const left = alignment === "right" ? padding : alignment === "center" ? Math.floor(padding / 2) : 0;
      return <Box key={index} flexDirection="row" flexShrink={0}>
        <Text>{" ".repeat(left)}<Runs runs={runs} color={header ? theme.secondary : color} bold={header} />{" ".repeat(padding - left)}</Text>
        <Text color={theme.dim}> {index === widths.length - 1 ? "│" : "│ "}</Text>
      </Box>;
    })}
  </Box>)}</Box>;
  return <Box flexDirection="column" width={width}>
    <Text color={theme.dim}>{border("┌", "┬", "┐")}</Text>
    {wrapped.map((cells, index) => <Box key={index} flexDirection="column">
      {index > 0 ? <Text color={theme.dim}>{border("├", "┼", "┤")}</Text> : null}
      {row(cells, index === 0, `row-${index}`)}
    </Box>)}
    <Text color={theme.dim}>{border("└", "┴", "┘")}</Text>
  </Box>;
}

export function MarkdownText({ source, color, width = 72 }: { source: string; color?: string; width?: number }) {
  const theme = useTheme();
  const maxWidth = Math.max(1, width);
  const lines = trimBlankLines(source).split("\n");
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const language = fence[2]!.trim();
      const code: string[] = [];
      while (++i < lines.length && !new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`).test(lines[i]!)) code.push(lines[i]!);
      blocks.push(
        <Box key={i} flexDirection="column" paddingLeft={2} width={maxWidth}>
          {language ? <Text color={theme.dim}>{language}</Text> : null}
          <Text color={theme.warning}>{code.join("\n") || " "}</Text>
        </Box>,
      );
      continue;
    }
    const table = tableAt(lines, i);
    if (table) {
      blocks.push(<TableBlock key={i} table={table} color={color} width={maxWidth} />);
      i += 1 + table.rows.length;
      continue;
    }
    if (/^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)) {
      blocks.push(<ThemedRule key={i} width={Math.max(3, Math.min(maxWidth, 56))} />);
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const marker = level === 3 ? "▎ " : level < 3 ? "◆ " : "• ";
      const headingColor = level <= 3 ? theme.secondary : theme.muted;
      blocks.push(
        <Box key={i} flexDirection="row" width={maxWidth}>
          <Box flexShrink={0}><Text color={headingColor} bold>{marker}</Text></Box>
          <Box flexGrow={1} flexShrink={1}><Inline source={heading[2]!} color={headingColor} bold width={Math.max(1, maxWidth - stringWidth(marker))} /></Box>
        </Box>,
      );
      continue;
    }
    const list = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (list) {
      const indent = Math.min(12, list[1]!.replace(/\t/g, "  ").length, Math.max(0, maxWidth - 4));
      const task = /^\[([ xX])\]\s+(.*)$/.exec(list[3]!);
      const marker = task ? task[1]!.toLowerCase() === "x" ? "☑ " : "☐ " : /^\d/.test(list[2]!) ? `${list[2]} ` : "• ";
      const itemWidth = Math.max(1, maxWidth - indent);
      blocks.push(
        <Box key={i} marginLeft={indent} flexDirection="row" width={itemWidth}>
          <Box flexShrink={0}><Text color={theme.secondary}>{marker}</Text></Box>
          <Box flexGrow={1} flexShrink={1}><Inline source={task?.[2] ?? list[3]!} color={color} width={Math.max(1, itemWidth - stringWidth(marker))} /></Box>
        </Box>,
      );
      continue;
    }
    const quote = /^ {0,3}>\s?(.*)$/.exec(line);
    if (quote) {
      const wrapped = wrapDisplayRuns(markdownRuns(quote[1]!.replace(/\t/g, "  "), theme), Math.max(1, maxWidth - 2), { allowOverflow: true });
      blocks.push(
        <Box key={i} flexDirection="column" width={maxWidth}>
          {wrapped.map((runs, lineIndex) => (
            <Box key={lineIndex} flexDirection="row" width={maxWidth}>
              <Box flexShrink={0}><Text color={theme.dim}>│ </Text></Box>
              <Runs runs={runs.length ? runs : [{ text: " " }]} color={theme.muted} />
            </Box>
          ))}
        </Box>,
      );
      continue;
    }
    const expandedLine = line.replace(/\t/g, "  ");
    const leading = expandedLine.trim() ? (/^( +)/.exec(expandedLine)?.[1]!.length ?? 0) : 0;
    const indent = leading >= 2 ? Math.min(12, leading, Math.max(0, maxWidth - 4)) : 0;
    if (indent) {
      blocks.push(
        <Box key={i} marginLeft={indent} width={Math.max(1, maxWidth - indent)}>
          <Inline source={expandedLine.slice(leading)} color={color} width={Math.max(1, maxWidth - indent)} />
        </Box>,
      );
    } else {
      blocks.push(<Inline key={i} source={expandedLine} color={color} width={maxWidth} />);
    }
  }
  return <Box flexDirection="column">{blocks}</Box>;
}
