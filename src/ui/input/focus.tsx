import React, { createContext, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { useInput, useStdin } from "ink";
import { parseRawFunctionKey, type KeybindingScope, type ScopedKey } from "./keybindings.js";

export type FocusRegion = "composer" | "dock" | "review" | "modal" | "manager" | "setup";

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

interface FocusManagerContextValue {
  registerHandler: (entry: Omit<HandlerEntry, "order">) => () => void;
  updateHandler: (entry: Omit<HandlerEntry, "order">) => void;
  pushScope: (id: string, region: FocusRegion) => void;
  popScope: (id: string) => void;
  activeRegion: FocusRegion;
  setActiveRegion: (region: FocusRegion) => void;
  dispatchKey: (input: string, key: ScopedKey) => void;
}

const SCOPE_DEFAULT_PRIORITY: Record<KeybindingScope, number> = {
  modal: 100,
  manager: 90,
  setup: 90,
  global: 50,
  review: 45,
  dock: 42,
  composer: 40,
  transcript: 30,
};

const FocusContext = createContext<FocusManagerContextValue | undefined>(undefined);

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
  const handlersRef = useRef<HandlerEntry[]>([]);
  const scopeStackRef = useRef<FocusScopeEntry[]>([]);
  const orderCounterRef = useRef(0);
  const pendingFnKeyRef = useRef<Pick<ScopedKey, "f1" | "f6" | "fn"> | undefined>(undefined);

  // Register on internal_eventEmitter BEFORE useInput below so raw F1/F6 escape
  // sequences are captured right before Ink parses them and blanks `input`.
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
    const sorted = [...active].sort((a, b) => (b.priority - a.priority) || (a.order - b.order));
    const trapped = sorted.filter(entry => entry.trap);
    if (trapped.length) {
      const highestPriority = trapped[0]!.priority;
      const topTrapped = trapped
        .filter(entry => entry.priority === highestPriority)
        .sort((a, b) => b.order - a.order);
      topTrapped[0]!.handler(input, key);
      return;
    }
    for (const entry of sorted) {
      const handled = entry.handler(input, key);
      if (handled === true) return;
    }
  };

  useInput((input, key) => {
    const fnKey = pendingFnKeyRef.current;
    pendingFnKeyRef.current = undefined;
    const scopedKey: ScopedKey = fnKey ? { ...key, ...fnKey } : key;
    dispatchKey(input, scopedKey);
  });

  const value = useMemo<FocusManagerContextValue>(() => ({
    registerHandler: (entry) => {
      const fullEntry: HandlerEntry = { ...entry, order: ++orderCounterRef.current };
      handlersRef.current = [...handlersRef.current.filter(item => item.id !== entry.id), fullEntry];
      return () => {
        handlersRef.current = handlersRef.current.filter(item => item.id !== entry.id);
      };
    },
    updateHandler: (entry) => {
      const index = handlersRef.current.findIndex(item => item.id === entry.id);
      if (index === -1) {
        handlersRef.current = [...handlersRef.current, { ...entry, order: ++orderCounterRef.current }];
        return;
      }
      const existing = handlersRef.current[index]!;
      handlersRef.current[index] = { ...entry, order: existing.order };
    },
    pushScope: (id, region) => {
      const next = [...scopeStackRef.current.filter(item => item.id !== id), { id, region, order: ++orderCounterRef.current }];
      scopeStackRef.current = next;
      setTopStackedRegion(next[next.length - 1]?.region);
    },
    popScope: (id) => {
      const next = scopeStackRef.current.filter(item => item.id !== id);
      scopeStackRef.current = next;
      setTopStackedRegion(next[next.length - 1]?.region);
    },
    activeRegion: topStackedRegion ?? explicitRegion,
    setActiveRegion: setExplicitRegion,
    dispatchKey,
  }), [topStackedRegion, explicitRegion]);

  return <FocusContext.Provider value={value}>{children}</FocusContext.Provider>;
}

export function useFocusManager() {
  return useContext(FocusContext);
}

export function useFocusScope(region: FocusRegion, active = true) {
  const id = useId();
  const focus = useContext(FocusContext);
  useEffect(() => {
    if (!focus || !active) return;
    focus.pushScope(id, region);
    return () => {
      focus.popScope(id);
    };
  }, [focus, id, region, active]);
}

/**
 * Route keyboard input through the nearest FocusProvider when mounted, falling
 * back directly to Ink's useInput when a component is tested standalone.
 */
export function useScopedInput(
  handler: ScopedInputHandler,
  options: ScopedInputOptions = {},
): void {
  const focus = useContext(FocusContext);
  const id = useId();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  const isActive = options.isActive ?? true;
  const scope = options.scope ?? "global";
  const priority = options.priority ?? SCOPE_DEFAULT_PRIORITY[scope];
  const trap = options.trap ?? false;

  useEffect(() => {
    if (!focus) return;
    return focus.registerHandler({
      id,
      handler: (input, key) => handlerRef.current(input, key),
      isActive,
      scope,
      priority,
      trap,
    });
  }, [focus, id]);

  useEffect(() => {
    if (!focus) return;
    focus.updateHandler({
      id,
      handler: (input, key) => handlerRef.current(input, key),
      isActive,
      scope,
      priority,
      trap,
    });
  }, [focus, id, isActive, scope, priority, trap]);

  useInput(
    (input, key) => {
      handlerRef.current(input, key);
    },
    { isActive: !focus && isActive },
  );
}
