import { memo, type ElementType, type HTMLAttributes, type ReactNode } from "react";

export type ShimmerProps = Omit<HTMLAttributes<HTMLElement>, "children"> & {
  active?: boolean;
  as?: ElementType;
  children: ReactNode;
  duration?: number;
};

export const Shimmer = memo(function Shimmer({
  active = true,
  as: Component = "p",
  children,
  className = "",
  duration,
  ...props
}: ShimmerProps) {
  if (!active)
    return (
      <Component className={className} {...props}>
        {children}
      </Component>
    );

  return (
    <Component
      className={`agent-shimmer inline-block ${className}`}
      data-agent-shimmer=""
      {...props}
    >
      <span
        className="agent-shimmer-mask"
        style={duration === undefined ? undefined : { animationDuration: `${String(duration)}s` }}
      >
        <span>{children}</span>
      </span>
    </Component>
  );
});

Shimmer.displayName = "Shimmer";
