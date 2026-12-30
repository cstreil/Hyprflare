import type { ShortcutDefinition } from "./types";

const MODIFIER_KEYS = new Set(["shift", "control", "alt", "meta"]);

export function isModifierKey(key: string): boolean {
  return MODIFIER_KEYS.has(key);
}

export function hasCommandModifier(
  e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey">,
): boolean {
  return e.metaKey || e.ctrlKey || e.altKey;
}

export function findSequenceMatch(
  buffer: string[],
  shortcuts: ShortcutDefinition[],
): ShortcutDefinition | undefined {
  for (let start = 0; start < buffer.length; start++) {
    if (buffer.length > 1 && start === buffer.length - 1) break;
    const sequence = buffer.slice(start).join(" ");
    // Sequences are bare-key combinations; shortcuts that need Cmd/Ctrl/Alt go through the modifier check.
    const match = shortcuts.find((shortcut) => !shortcut.modifiers?.length && shortcut.key.toLowerCase() === sequence);
    if (match) return match;
  }
  return undefined;
}
