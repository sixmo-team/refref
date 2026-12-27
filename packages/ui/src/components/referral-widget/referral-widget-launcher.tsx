import { forwardRef, type CSSProperties } from "react";
import { Gift, Heart, Star, X, Zap } from "lucide-react";
import { widgetDefaultLauncherText } from "@refref/types";
import type { WidgetDisplayConfig } from "./referral-widget-presentation.js";
import { NewRewardDot } from "@refref/ui/components/referral-widget/referral-widget-panel";
import { cn } from "@refref/ui/lib/utils";

const icons = { gift: Gift, heart: Heart, star: Star, zap: Zap };
const heights = { sm: 40, md: 48, lg: 56 };

export interface ReferralWidgetLauncherProps {
  launcher: WidgetDisplayConfig["launcher"];
  classic?: boolean;
  open: boolean;
  onClick: () => void;
  /** Below 640px: `launcher.mobile` applies. */
  phone?: boolean;
  /** In the Console preview: in the flow of the page, not fixed. */
  inPlace?: boolean;
  /** The text from the offer ("Get $50"), when the operator set none. */
  offerText?: string | null;
  /** A Reward that the participant has not seen. */
  dot?: boolean;
}

/** Where a fixed launcher sits: its corner or edge, with the offsets. */
function placement(launcher: WidgetDisplayConfig["launcher"], tab: boolean): CSSProperties {
  const side = launcher.position.endsWith("left") ? "left" : "right";
  const x = tab ? 0 : launcher.offsetX;
  if (launcher.position.startsWith("top"))
    return { [side]: x, top: launcher.offsetY };
  if (launcher.position.startsWith("edge"))
    return { [side]: x, top: "50%", transform: "translateY(-50%)" };
  return tab
    ? { [side]: 0, bottom: launcher.offsetY + 64 }
    : { [side]: x, bottom: launcher.offsetY };
}

/**
 * The floating button that opens the Widget: a pill with icon and text, a
 * round icon, or a tab on the side edge. It uses the `launcher` tokens and
 * the theme radius. `style: "none"` renders nothing.
 */
export const ReferralWidgetLauncher = forwardRef<
  HTMLButtonElement,
  ReferralWidgetLauncherProps
>(function ReferralWidgetLauncher(
  {
    launcher,
    classic = false,
    open,
    onClick,
    phone = false,
    inPlace = false,
    offerText,
    dot = false,
  },
  ref,
) {
  if (launcher.style === "none" || (phone && launcher.mobile === "hidden"))
    return null;
  const style =
    phone && launcher.mobile === "icon" && launcher.style === "pill"
      ? "icon"
      : launcher.style;
  const Icon = open && !classic
    ? X
    : launcher.icon === "none"
      ? undefined
      : icons[launcher.icon];
  const height = heights[launcher.size];
  const tab = style === "tab";
  const left = launcher.position.endsWith("left");
  const label = classic ? launcher.text : launcher.text || offerText || widgetDefaultLauncherText;

  return (
    <button
      ref={ref}
      type="button"
      data-testid="refref-widget-trigger"
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-label={
        classic ? "Open referral widget" : style === "pill" && !dot
          ? undefined
          : `${label}${dot ? ", new reward" : ""}`
      }
      onClick={onClick}
      style={{
        ...(inPlace ? {} : placement(launcher, tab)),
        ...(classic
          ? { minHeight: 40, maxWidth: "max(144px, calc(50vw - 25px))", borderRadius: "999px" }
          : tab ? { width: height - 8 } : { height }),
        ...(style === "icon" && { width: height }),
      }}
      className={cn(
        "group bg-(--launcher) text-(--launcher-foreground) z-[2147483000] inline-flex items-center justify-center gap-2 font-semibold whitespace-nowrap shadow-[0_2px_6px_rgb(0_0_0/0.12),0_8px_24px_-6px_rgb(0_0_0/0.3)] outline-none transition-[filter,transform] hover:brightness-110 active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-(--launcher) focus-visible:ring-offset-2 focus-visible:ring-offset-(--background) motion-reduce:transition-none",
        inPlace ? "relative" : "fixed",
        style === "pill" &&
          "rounded-[min(calc(var(--radius)*2),999px)] px-5 text-[15px]",
        classic && "py-2 whitespace-normal shadow-lg hover:shadow-xl [overflow-wrap:anywhere] [&>svg]:shrink-0",
        style === "icon" && "rounded-[min(calc(var(--radius)*2),999px)]",
        tab &&
          "rounded-[min(var(--radius),12px)] px-0 py-4 text-sm [writing-mode:vertical-rl]",
        // The tab's edge side is square; on the left it reads bottom to top.
        tab && "rounded-r-none",
        tab && left && "rotate-180",
      )}
    >
      {Icon && (
        <Icon
          className={style === "icon" ? "size-6" : "size-[18px]"}
          aria-hidden="true"
        />
      )}
      {style !== "icon" && <span>{label}</span>}
      {dot && !open && (
        <NewRewardDot
          ring="ring-(--launcher)"
          className={cn(style === "icon" && "absolute top-2 right-2")}
        />
      )}
    </button>
  );
});
