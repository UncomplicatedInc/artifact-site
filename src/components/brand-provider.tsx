"use client";

// Branding and the sign-in requirement, handed from the root layout (which reads the settings on
// the server) to client chrome: the shell header, the viewer header, the sign-in dialog. Display
// only — nothing here is authorization; the gated pages decide on the server (lib/sign-in-gate).
import { appPath } from "@/lib/app-path";
import { createContext, useContext, type ReactNode } from "react";
import { DEFAULT_BRAND_NAME, swapBrand } from "@/lib/brand-text";

export interface BrandValue {
  name: string;
  customName: boolean;
  logoUrl: string;
  signInLabel: string;
  requireSignIn: boolean;
}

const Brand = createContext<BrandValue>({ name: DEFAULT_BRAND_NAME, customName: false, logoUrl: "", signInLabel: "", requireSignIn: false });

export function BrandProvider({ value, children }: { value: BrandValue; children: ReactNode }) {
  return <Brand.Provider value={value}>{children}</Brand.Provider>;
}

export function useBrand(): BrandValue & { brandText: (text: string) => string } {
  const value = useContext(Brand);
  return { ...value, brandText: (text: string) => swapBrand(text, value.name) };
}

/**
 * The brand in the chrome: the operator's logo when one is set; otherwise their name as a text
 * wordmark when they set a name (the bundled bitmap says "artifact-site", which would contradict
 * it); otherwise the bundled wordmark. `size` picks the slot: the shell header or the viewer's.
 */
export function BrandMark({ size = "shell" }: { size?: "shell" | "viewer" }) {
  const { name, customName, logoUrl } = useBrand();
  const [width, height] = size === "shell" ? [205, 68] : [123, 41];
  if (logoUrl) {
    // eslint-disable-next-line @next/next/no-img-element -- an operator-supplied image, served as is
    return <img className="brand-logo-custom" src={logoUrl.startsWith("/") ? appPath(logoUrl) : logoUrl} alt={name} height={height} style={{ height: size === "shell" ? 34 : 24, width: "auto" }} />;
  }
  if (customName) return <strong className={`brand-wordmark brand-wordmark-${size}`}>{name}</strong>;
  // eslint-disable-next-line @next/next/no-img-element -- a static wordmark, served as is
  return <img src={appPath("/brand/logo.png")} alt={name} width={width} height={height} />;
}
