import React from "react";
import type { LucideIcon, LucideProps } from "lucide-react";

export type IconSizePreset = "meta" | "ui" | "lg";

const ICON_SIZE_PX: Record<IconSizePreset, number> = {
  meta: 14,
  ui: 16,
  lg: 20,
};

export interface IconProps extends Omit<LucideProps, "size" | "strokeWidth"> {
  icon: LucideIcon;
  /** Numeric pixel size or semantic preset ("meta"=14, "ui"=16, "lg"=20). Defaults to 16. */
  size?: number | IconSizePreset;
  /** Standardized Lucide stroke width. Defaults to 1.5 per E08-S03. */
  strokeWidth?: number;
  /** Accessible label. When omitted, icon is treated as decorative (`aria-hidden="true"`). */
  label?: string;
}

/**
 * Standardized Lucide icon wrapper enforcing 1.5px stroke weight and 16px/14px sizing.
 */
export function Icon({
  icon: LucideComponent,
  size = "ui",
  strokeWidth = 1.5,
  label,
  className = "",
  ...rest
}: IconProps): React.JSX.Element {
  const px = typeof size === "number" ? size : ICON_SIZE_PX[size];
  return (
    <LucideComponent
      size={px}
      strokeWidth={strokeWidth}
      className={`ui-icon ${className}`.trim()}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? "img" : undefined}
      {...rest}
    />
  );
}

export interface IconButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> {
  icon: LucideIcon;
  /** Required accessible label (also used as tooltip when `tooltip` is omitted). */
  label: string;
  tooltip?: string;
  size?: number | IconSizePreset;
  strokeWidth?: number;
}

/**
 * Accessible icon-only button guaranteeing `aria-label`, tooltip, >= 24x24px hit target,
 * and 1.5px Lucide stroke weight.
 */
export function IconButton({
  icon,
  label,
  tooltip,
  size = "ui",
  strokeWidth = 1.5,
  className = "",
  type = "button",
  ...rest
}: IconButtonProps): React.JSX.Element {
  return (
    <button
      type={type}
      aria-label={label}
      title={tooltip ?? label}
      className={`icon-btn ${className}`.trim()}
      {...rest}
    >
      <Icon icon={icon} size={size} strokeWidth={strokeWidth} />
    </button>
  );
}
