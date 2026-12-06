import { Switch as SwitchPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "../lib/utils.js";
/** 设置开关沿用项目的品牌色、尺寸和减少动态效果约定。 */
export function Switch({ className, ...props }: ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "group/switch inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-pill bg-control-hover p-0.5 outline-none transition-colors duration-(--ui-motion-fast) ease-(--ui-ease-out) hover:brightness-95 focus-visible:shadow-focus disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-brand motion-reduce:transition-none",
        className,
      )}
      {...props}
    >
      {/* 滑块按压微延展时将 checked 偏移回退 2px，保持严格贴合轨道右内边不溢出。 */}
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="block size-4 rounded-pill bg-brand-contrast shadow-sm transition-[transform,width] duration-200 ease-(--ui-ease-spring) group-active/switch:w-[1.125rem] data-[state=checked]:translate-x-4 group-active/switch:data-[state=checked]:translate-x-3.5 data-[state=unchecked]:translate-x-0 motion-reduce:transition-none motion-reduce:group-active/switch:w-4"
      />
    </SwitchPrimitive.Root>
  );
}
