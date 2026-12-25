// The mouse and the keyboard of a page, for whoever has it.
import { SIZE } from "./page-scripts.ts";
import { RefusalError } from "./refusal.ts";
import type { Tab } from "./tab.ts";
import { number, record } from "./values.ts";

const MOST_SCROLL = 3000;

interface Key {
  code: string;
  key: string;
  text?: string;
  windowsVirtualKeyCode: number;
}

const named = (key: string, windowsVirtualKeyCode: number): Key => ({
  code: key,
  key,
  windowsVirtualKeyCode,
});

const KEYS: ReadonlyMap<string, Key> = new Map([
  ["arrowdown", named("ArrowDown", 40)],
  ["arrowleft", named("ArrowLeft", 37)],
  ["arrowright", named("ArrowRight", 39)],
  ["arrowup", named("ArrowUp", 38)],
  ["backspace", named("Backspace", 8)],
  ["delete", named("Delete", 46)],
  ["end", named("End", 35)],
  ["enter", { ...named("Enter", 13), text: "\r" }],
  ["escape", named("Escape", 27)],
  ["home", named("Home", 36)],
  ["pagedown", named("PageDown", 34)],
  ["pageup", named("PageUp", 33)],
  ["space", { code: "Space", key: " ", text: " ", windowsVirtualKeyCode: 32 }],
  ["tab", named("Tab", 9)],
]);

const mouse = async (
  tab: Tab,
  type: string,
  params: Record<string, unknown>
): Promise<void> => {
  await tab.call("Input.dispatchMouseEvent", { ...params, type });
};

export async function click(tab: Tab, x: number, y: number): Promise<void> {
  const at = { button: "left", clickCount: 1, x, y };
  await mouse(tab, "mouseMoved", { x, y });
  await mouse(tab, "mousePressed", at);
  await mouse(tab, "mouseReleased", at);
}

export async function press(tab: Tab, name: string): Promise<void> {
  const key = KEYS.get(name);
  if (!key) {
    throw new RefusalError("key");
  }
  const { text: _, ...up } = key;
  await tab.call("Input.dispatchKeyEvent", { ...key, type: "keyDown" });
  await tab.call("Input.dispatchKeyEvent", { ...up, type: "keyUp" });
}

export async function write(tab: Tab, text: string): Promise<void> {
  await tab.call("Input.insertText", { text });
}

const on = (fraction: number, size: unknown): number =>
  Math.round(Math.min(Math.max(fraction, 0), 1) * number(size));

// A place given as fractions of the picture.
export async function placeOf(
  tab: Tab,
  at: { x: number; y: number }
): Promise<{ x: number; y: number }> {
  const { height, width } = record(await tab.run(SIZE));
  return { x: on(at.x, width), y: on(at.y, height) };
}

export async function scroll(
  tab: Tab,
  at: { x: number; y: number },
  down: number
): Promise<void> {
  await mouse(tab, "mouseWheel", {
    deltaX: 0,
    deltaY: Math.max(-MOST_SCROLL, Math.min(MOST_SCROLL, down)),
    ...(await placeOf(tab, at)),
  });
}
