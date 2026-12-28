import React, { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useInput, useStdin } from "ink";
import { parseRawFunctionKey, type KeybindingScope, type ScopedKey } from "./keybindings.js";
import { SGR_MOUSE_ANY_RE, stripSgrMouseSequences } from "./mouse.js";

export type FocusRegion = "composer" | "transcript" | "dock" | "review" | "modal" | "manager" | "setup";

export type ScopedInputHandler = (input: string, key: ScopedKey) => boolean | void;

export interface ScopedInputOptions {
  isActive?: boolean;
  scope?: KeybindingScope;
  priority?: number;
  trap?: boolean;
}

interface HandlerEntry {
  id: string;
  order: number;
  handler: ScopedInputHandler;
  isActive: boolean;
  scope: KeybindingScope;
  priority: number;
  trap: boolean;
}

interface FocusScopeEntry {
  id: string;
  region: FocusRegion;
  order: number;
}

interface FocusActionsValue {
  registerHandler: (entry: Omit<HandlerEntry, "order">) => () => void;
  updateHandler: (entry: Omit<HandlerEntry, "order">) => void;
  pushScope: (id: string, region: FocusRegion) => void;
  popScope: (id: string) => void;
  setActiveRegion: (region: FocusRegion) => void;
  dispatchKey: (input: string, key: ScopedKey) => void;
}

interface FocusStateValue {
  activeRegion: FocusRegion;
  trapped: boolean;
}

const SCOPE_DEFAULT_PRIORITY: Record<KeybindingScope, number> = {
  modal: 100,
  manager: 90,
  setup: 90,
  global: 50,
  review: 45,
  dock: 42,
  composer: 40,
  transcript: 38,
};

const FocusActionsContext = createContext<FocusActionsValue | undefined>(undefined);
const FocusStateContext = createContext<FocusStateValue | undefined>(undefined);

export function FocusProvider({
  children,
  initialRegion = "composer",
}: {
  children: React.ReactNode;
  initialRegion?: FocusRegion;
}) {
  const stdinContext = (typeof useStdin === "function" ? useStdin() : undefined) as
    | {
        internal_eventEmitter?: {
          on?: (event: string, listener: (data: unknown) => void) => void;
          off?: (event: string, listener: (data: unknown) => void) => void;
          removeListener?: (event: string, listener: (data: unknown) => void) => void;
        };
      }
    | undefined;
  const internal_eventEmitter = stdinContext?.internal_eventEmitter;
  const [explicitRegion, setExplicitRegion] = useState<FocusRegion>(initialRegion);
  const [topStackedRegion, setTopStackedRegion] = useState<FocusRegion | undefined>(undefined);
  const [trapped, setTrapped] = useState(false);

  const explicitRegionRef = useRef<FocusRegion>(initialRegion);
  const activeRegion = topStackedRegion ?? explicitRegion;
  const activeRegionRef = useRef<FocusRegion>(activeRegion);
  activeRegionRef.current = activeRegion;

  const handlersRef = useRef<HandlerEntry[]>([]);
  const scopeStackRef = useRef<FocusScopeEntry[]>([]);
  const orderCounterRef = useRef(0);
  const pendingFnKeyRef = useRef<Pick<ScopedKey, "f1" | "f6" | "fn"> | undefined>(undefined);

  const syncTrappedState = () => {
    const hasTrap = handlersRef.current.some(entry => entry.isActive && entry.trap);
    setTrapped(prev => (prev === hasTrap ? prev : hasTrap));
  };

  /**
   * Ink 7 parses ANSI F1-F12 sequences inside `parseKeypress` and blanks `input`
   * (since function keys are in Ink's `nonAlphanumericKeys`) without exposing `.f1`/`.f6` on `Key`.
   * Ink emits complete parsed input tokens on `internal_eventEmitter` ("input") synchronously
   * before invoking `useInput` callbacks, so registering first captures F1-F12 for the next dispatch.
   */
  useEffect(() => {
    if (!internal_eventEmitter || typeof internal_eventEmitter.on !== "function") return;
    const onRawInput = (data: unknown) => {
      pendingFnKeyRef.current = typeof data === "string" ? parseRawFunctionKey(data) : undefined;
    };
    internal_eventEmitter.on("input", onRawInput);
    return () => {
      if (typeof internal_eventEmitter.off === "function") {
        internal_eventEmitter.off("input", onRawInput);
      } else if (typeof internal_eventEmitter.removeListener === "function") {
        internal_eventEmitter.removeListener("input", onRawInput);
      }
    };
  }, [internal_eventEmitter]);

  const dispatchKey = (input: string, key: ScopedKey) => {
    const active = handlersRef.current.filter(entry => entry.isActive);
    if (!active.length) return;

    const trappedHandlers = active
      .filter(entry => entry.trap)
      .sort((a, b) => (b.priority - a.priority) || (b.order - a.order));
    if (trappedHandlers.length) {
      trappedHandlers[0]!.handler(input, key);
      return;
    }

    const region = activeRegionRef.current;
    const eligible = active.filter(
      entry => entry.scope === region || entry.scope === "global",
    );
    const sorted = [...eligible].sort((a, b) => (b.priority - a.priority) || (a.order - b.order));
    for (const entry of sorted) {
      if (entry.handler(input, key) === true) return;
    }
  };

  useInput((input, key) => {
    const fnKey = pendingFnKeyRef.current;
    pendingFnKeyRef.current = undefined;
    if (SGR_MOUSE_ANY_RE.test(input)) {
      const cleaned = stripSgrMouseSequences(input);
      if (!cleaned) return;
      const scopedKey: ScopedKey = fnKey ? { ...key, ...fnKey } : key;
      dispatchKey(cleaned, scopedKey);
      return;
    }
    const scopedKey: ScopedKey = fnKey ? { ...key, ...fnKey } : key;
    dispatchKey(input, scopedKey);
  });

  // Keep action callbacks identity-stable so focus transitions never churn handler registrations.
  const actions = useMemo<FocusActionsValue>(() => ({
    registerHandler: (entry) => {
      const fullEntry: HandlerEntry = { ...entry, order: ++orderCounterRef.current };
      handlersRef.current = [...handlersRef.current.filter(item => item.id !== entry.id), fullEntry];
      syncTrappedState();
      return () => {
        handlersRef.current = handlersRef.current.filter(item => item.id !== entry.id);
        syncTrappedState();
      };
    },
    updateHandler: (entry) => {
      const index = handlersRef.current.findIndex(item => item.id === entry.id);
      if (index === -1) {
        handlersRef.current = [...handlersRef.current, { ...entry, order: ++orderCounterRef.current }];
      } else {
        const existing = handlersRef.current[index]!;
        handlersRef.current[index] = { ...entry, order: existing.order };
      }
      syncTrappedState();
    },
    pushScope: (id, region) => {
      const next = [...scopeStackRef.current.filter(item => item.id !== id), { id, region, order: ++orderCounterRef.current }];
      scopeStackRef.current = next;
      const top = next[next.length - 1]?.region;
      activeRegionRef.current = top ?? explicitRegionRef.current;
      setTopStackedRegion(top);
    },
    popScope: (id) => {
      const next = scopeStackRef.current.filter(item => item.id !== id);
      scopeStackRef.current = next;
      const top = next[next.length - 1]?.region;
      activeRegionRef.current = top ?? explicitRegionRef.current;
      setTopStackedRegion(top);
    },
    setActiveRegion: (region) => {
      explicitRegionRef.current = region;
      if (!scopeStackRef.current.length) activeRegionRef.current = region;
      setExplicitRegion(region);
    },
    dispatchKey,
  }), []);

  const stateValue = useMemo<FocusStateValue>(
    () => ({ activeRegion, trapped }),
    [activeRegion, trapped],
  );

  return (
    <FocusActionsContext.Provider value={actions}>
      <FocusStateContext.Provider value={stateValue}>
        {children}
      </FocusStateContext.Provider>
    </FocusActionsContext.Provider>
  );
}

export function useFocusManager() {
  const actions = useContext(FocusActionsContext);
  const state = useContext(FocusStateContext);
  if (!actions || !state) return undefined;
  return {
    activeRegion: state.activeRegion,
    trapped: state.trapped,
    setActiveRegion: actions.setActiveRegion,
    dispatchKey: actions.dispatchKey,
  };
}

export function useIsModalTrapped(): boolean {
  return useContext(FocusStateContext)?.trapped ?? false;
}

export function useFocusScope(region: FocusRegion, active = true) {
  const id = useId();
  const actions = useContext(FocusActionsContext);
  // Sync focus scopes during commit so keys arriving right after a rendered transition hit the visible region.
  useLayoutEffect(() => {
    if (!actions || !active) return;
    actions.pushScope(id, region);
    return () => {
      actions.popScope(id);
    };
  }, [actions, id, region, active]);
}

/**
 * Route keyboard input through the nearest FocusProvider when mounted, falling
 * back directly to Ink's useInput when a component is tested standalone.
 */
export function useScopedInput(
  handler: ScopedInputHandler,
  options: ScopedInputOptions = {},
): void {
  const actions = useContext(FocusActionsContext);
  const id = useId();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  const isActive = options.isActive ?? true;
  const scope = options.scope ?? "global";
  const priority = options.priority ?? SCOPE_DEFAULT_PRIORITY[scope];
  const trap = options.trap ?? false;

  useLayoutEffect(() => {
    if (!actions) return;
    return actions.registerHandler({
      id,
      handler: (input, key) => handlerRef.current(input, key),
      isActive,
      scope,
      priority,
      trap,
    });
  }, [actions, id]);

  useLayoutEffect(() => {
    if (!actions) return;
    actions.updateHandler({
      id,
      handler: (input, key) => handlerRef.current(input, key),
      isActive,
      scope,
      priority,
      trap,
    });
  }, [actions, id, isActive, scope, priority, trap]);

  useInput(
    (input, key) => {
      handlerRef.current(input, key);
    },
    { isActive: !actions && isActive },
  );
}
