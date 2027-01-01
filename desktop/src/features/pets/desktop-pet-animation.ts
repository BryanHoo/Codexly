type ScreenPosition = Readonly<{ x: number; y: number }>;

const PRIMARY_POINTER_BUTTON = 1;

export function isDesktopPetDragPointerActive(buttons: number): boolean {
  return (buttons & PRIMARY_POINTER_BUTTON) !== 0;
}

export function desktopPetDragPosition(
  origin: ScreenPosition,
  pointerOrigin: ScreenPosition,
  pointer: ScreenPosition,
  scaleFactor: number,
): ScreenPosition {
  return {
    x: Math.round(origin.x + (pointer.x - pointerOrigin.x) * scaleFactor),
    y: Math.round(origin.y + (pointer.y - pointerOrigin.y) * scaleFactor),
  };
}
