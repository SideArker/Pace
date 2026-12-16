import { Divider } from "../ui/primitives/Divider.js";

export function ThemedRule({ width, char = "─" }: { width: number; char?: string }) {
  return <Divider width={width} char={char} />;
}
