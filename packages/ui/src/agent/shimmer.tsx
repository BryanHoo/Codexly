import { memo, type ElementType, type HTMLAttributes } from "react";

export type ShimmerProps = Omit<HTMLAttributes<HTMLElement>, "children"> & {
  as?: ElementType;
  children: string;
  duration?: number;
};

export const Shimmer = memo(function Shimmer({
  as: Component = "p",
  children,
  className = "",
  duration,
  style,
  ...props
}: ShimmerProps) {
  return (
    <Component
      className={`agent-shimmer inline-block ${className}`}
      data-agent-shimmer=""
      style={
        duration === undefined ? style : { animationDuration: `${String(duration)}s`, ...style }
      }
      {...props}
    >
      {children}
    </Component>
  );
});

Shimmer.displayName = "Shimmer";
