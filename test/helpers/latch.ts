/** Something a test keeps waiting until it says so. */
export function latch(): { open: () => void; opened: Promise<void> } {
  let open: (() => void) | undefined;
  // oxlint-disable-next-line promise/avoid-new -- the only way to hold a promise until later
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    open: () => {
      open?.();
    },
    opened,
  };
}
