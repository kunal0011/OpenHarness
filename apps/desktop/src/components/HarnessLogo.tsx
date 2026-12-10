import React, { useId } from "react";

export interface HarnessLogoProps {
  size?: number;
  variant?: "app" | "badge" | "mark";
  className?: string;
}

/**
 * Geometric Harness brand emblem — intertwined precision rails & Veridian node,
 * paired with the rasterized macOS app icon when `variant="app"` is used.
 */
export function HarnessLogo({
  size = 18,
  variant = "mark",
  className = "",
}: HarnessLogoProps): React.JSX.Element {
  const gradId = useId();

  if (variant === "app") {
    return (
      <img
        src="./harness-logo.png"
        width={size}
        height={size}
        alt="Harness"
        className={`harness-logo-img ${className}`.trim()}
        draggable={false}
      />
    );
  }

  const svg = (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={variant === "mark" ? className : undefined}
    >
      <defs>
        <linearGradient id={gradId} x1="4" y1="3" x2="20" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#5EEAD4" />
          <stop offset="55%" stopColor="#14B8A6" />
          <stop offset="100%" stopColor="#0D9488" />
        </linearGradient>
      </defs>
      <path
        d="M5.5 4.25V19.75M8.75 4.25V12.6M15.25 11.4V19.75M18.5 4.25V19.75"
        stroke={`url(#${gradId})`}
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path
        d="M5.5 16.5C8.5 14.5 15.5 9.5 18.5 7.5"
        stroke={`url(#${gradId})`}
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <circle cx="12" cy="12" r="2.1" fill="#5EEAD4" />
    </svg>
  );

  if (variant === "badge") {
    return (
      <span
        className={`harness-logo-badge ${className}`.trim()}
        style={{ width: size + 6, height: size + 6 }}
        aria-hidden="true"
      >
        {svg}
      </span>
    );
  }

  return svg;
}
