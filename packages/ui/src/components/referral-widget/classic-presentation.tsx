import { useMemo, useState, type CSSProperties } from "react";
import {
  defaultWidgetConfig,
  validClassicVariable,
  type LegacyWidgetConfig,
} from "@refref/types";
import { widgetThemeStyle } from "@refref/ui/lib/widget-theme";
import {
  ReferralWidgetPresentation,
  type WidgetDisplayConfig,
} from "./referral-widget-presentation.js";
import { widgetImageUrl } from "./referral-widget-panel.js";

type Channel = keyof LegacyWidgetConfig["enabledPlatforms"];

function displayConfig(config: LegacyWidgetConfig, preview: boolean): WidgetDisplayConfig {
  const { enabledPlatforms, title, subtitle, shareMessage, referralLink } = config;
  const channels = Object.keys(enabledPlatforms) as Channel[];
  return {
    classic: true,
    title, subtitle, shareMessage,
    referralLink: preview ? "" : referralLink,
    launcher: {
      ...defaultWidgetConfig.launcher,
      position: config.position,
      icon: config.icon,
      text: config.triggerText,
    },
    share: {
      iconStyle: "color",
      platforms: channels.filter((key) => enabledPlatforms[key]).map((key) => key === "twitter" ? "x" : key),
    },
  };
}

function classicStyle(variables: LegacyWidgetConfig["cssVariables"]) {
  const style: CSSProperties & Record<`--${string}`, string> = {
    ...widgetThemeStyle(defaultWidgetConfig.theme, "light"),
    "--card": "var(--background)",
    "--card-foreground": "var(--foreground)",
    "--launcher": "var(--primary)",
    "--launcher-foreground": "var(--primary-foreground)",
    fontFamily: "var(--font-sans, system-ui)",
    letterSpacing: "var(--tracking-normal, normal)",
  };
  // React DOM applies custom properties with style.setProperty, including
  // removal on the next render. Never interpolate wire values into a sheet.
  for (const [name, value] of Object.entries(variables ?? {})) {
    if (!validClassicVariable(name, value)) continue;
    if (name === "--widget-primary" && !Object.hasOwn(variables!, "--primary"))
      style["--primary"] = value;
    style[name as `--${string}`] = value;
  }
  return style;
}

/** No widget global, store or network client: the host page and Console use
 * the same controlled launcher and Share panel. */
export function ClassicPresentation({ config, isOpen, onOpenChange, preview = false }: {
  config: LegacyWidgetConfig;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  preview?: boolean;
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const style = useMemo(() => classicStyle(config.cssVariables), [config.cssVariables]);
  const display = useMemo(() => displayConfig(config, preview), [config, preview]);
  return (
    <div style={style}>
      {preview && <>
        {config.logoUrl && !widgetImageUrl(config.logoUrl) && (
          <p role="status">The logo is blocked. Use an image from this installation’s assets.</p>
        )}
        {Object.entries(config.cssVariables ?? {}).map(([name, value]) =>
          !validClassicVariable(name, value) && <p key={name} role="status">Unsupported style: {name}</p>,
        )}
      </>}
      {container && <ReferralWidgetPresentation
        config={display}
        brand={{ name: config.productName, logoUrl: config.logoUrl, logoDarkUrl: null, iconUrl: null, color: null }}
        dark={false}
        mode="floating"
        isOpen={isOpen}
        onOpenChange={onOpenChange}
        onLauncherClick={() => onOpenChange(true)}
        container={container}
        showBranding={false}
      />}
      <div ref={setContainer} data-refref-portal="" />
    </div>
  );
}
