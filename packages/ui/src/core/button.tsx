import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui/slot";
import type { ComponentProps } from "react";

import { cn } from "../lib/utils.js";

// 仅用于独立交互按钮的克制按压缩放；embedded 与 link 保持静止以免引起行内布局晃动。
const pressScale = "active:scale-[0.975]";

const buttonVariants = cva(
  "inline-flex shrink-0 touch-manipulation items-center gap-1.5 whitespace-nowrap rounded-control text-body-small outline-none active:brightness-90 focus-visible:shadow-focus disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    defaultVariants: {
      contentAlign: "center",
      size: "default",
      variant: "default",
    },
    variants: {
      contentAlign: {
        center: "justify-center",
        start: "justify-start text-left",
      },
      size: {
        compact: "h-8 px-3 text-label",
        touch: "h-10 px-3 sm:h-8",
        row: "h-8 px-2",
        default: "h-8 px-3",
        embedded: "h-auto p-0",
        thumbnail: "size-40 max-w-full rounded-surface p-0",
        sm: "h-7 px-2 text-label",
        toolbar: "h-6 px-2 text-label [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 px-4 text-body",
        icon: "inline-grid size-9 place-items-center px-0",
        "icon-compact": "inline-grid size-8 place-items-center px-0",
        "icon-xs": "inline-grid size-5 place-items-center px-0",
        "icon-sm":
          "inline-grid size-7 place-items-center px-0 [&_svg:not([class*='size-'])]:size-3.5",
        "icon-touch":
          "inline-grid size-11 place-items-center px-0 sm:size-7 [&_svg:not([class*='size-'])]:size-3.5",
        "icon-toolbar":
          "inline-grid size-6 place-items-center px-0 [&_svg:not([class*='size-'])]:size-3",
        "icon-lg": "inline-grid size-10 place-items-center px-0",
      },
      variant: {
        default: `bg-brand font-medium text-white hover:bg-brand-strong ${pressScale}`,
        destructive: `bg-danger font-medium text-white hover:opacity-90 ${pressScale}`,
        embedded:
          "rounded-none bg-transparent text-inherit hover:bg-transparent hover:text-inherit focus-visible:shadow-none",
        ghost: `bg-transparent text-muted-foreground hover:bg-control-hover hover:text-foreground ${pressScale}`,
        inverse: `rounded-pill bg-foreground text-raised hover:bg-brand-strong disabled:bg-control-active disabled:text-muted-foreground ${pressScale}`,
        link: "h-auto px-0 text-brand underline-offset-4 hover:text-brand-strong hover:underline [&_svg:not([class*='size-'])]:size-3.5",
        outline: `border border-separator-strong bg-panel text-foreground hover:bg-control-hover hover:text-foreground ${pressScale}`,
        secondary: `bg-raised text-foreground shadow-sm hover:bg-control-hover ${pressScale}`,
      },
    },
  },
);

type ButtonProps = ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  };

function Button({
  asChild = false,
  className,
  contentAlign = "center",
  size = "default",
  variant = "default",
  ...props
}: ButtonProps) {
  const Component = asChild ? Slot : "button";

  // 共享层持有完整视觉契约，业务调用方只需选择语义变体和尺寸。
  return (
    <Component
      className={cn(buttonVariants({ className, contentAlign, size, variant }))}
      data-content-align={contentAlign}
      data-size={size}
      data-slot="button"
      data-variant={variant}
      {...props}
    />
  );
}

export { Button, buttonVariants, type ButtonProps };
