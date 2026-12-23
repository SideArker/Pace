import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Box, Static } from 'ink';

const EMPTY_ITEMS: readonly never[] = Object.freeze([]);

/** Append-only history; callers remount with a new key when replacing history. */
export function BatchedStatic<T>({ items, children, width }: {
  items: readonly T[];
  children: (item: T, index: number) => ReactNode;
  width?: number;
}) {
  const state = useRef<{ seen: number; printed: number; batches: { start: number; items: readonly T[] }[] }>({ seen: 0, printed: 0, batches: [] });
  // Ink removes printed siblings with array splices. Bound each sibling list
  // so retiring a long initial history doesn't block the first keypress.
  if (items.length > state.current.seen) {
    const additions = [];
    for (let start = state.current.seen; start < items.length; start += 128) {
      additions.push({ start, items: items.slice(start, start + 128) });
    }
    state.current = { seen: items.length, printed: state.current.printed, batches: [...state.current.batches, ...additions] };
  }
  useLayoutEffect(() => {
    // Once <Static> has committed a batch, drop item references so old rendered history can be GC'd.
    if (state.current.printed >= state.current.batches.length) return;
    state.current.printed = state.current.batches.length;
    for (let i = 0; i < state.current.batches.length; i++) {
      state.current.batches[i]!.items = EMPTY_ITEMS;
    }
  });
  return <Static items={state.current.batches} style={{ width }}>
    {batch => <Box key={batch.start} flexDirection="column" width={width}>
      {batch.items.map((item, index) => children(item, batch.start + index))}
    </Box>}
  </Static>;
}
