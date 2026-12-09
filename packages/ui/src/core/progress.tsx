import { Progress as Primitive } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "../lib/utils.js";
export function Progress({ value, className, ...props }: ComponentProps<typeof Primitive.Root>) {
  const percentage = value == null ? undefined : Math.min(100, Math.max(0, value));
  return (
    <Primitive.Root
      data-slot="progress"
      value={value ?? null}
      className={cn("relative h-1.5 w-full overflow-hidden rounded-pill bg-control", className)}
      {...props}
    >
      <Primitive.Indicator
        data-slot="progress-indicator"
        className="size-full bg-brand transition-transform data-[state=indeterminate]:w-1/3 motion-reduce:transition-none"
        style={
          percentage === undefined
            ? undefined
            : { transform: `translateX(-${String(100 - percentage)}%)` }
        }
      />
    </Primitive.Root>
  );
}
