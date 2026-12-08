import "server-only";

// Operator branding: the name, logo and sign-in wording shown in the application chrome, page
// titles and the passcode pages (settings brandName / brandLogoUrl / signInLabel, or
// ARTIFACT_BRAND_NAME / _BRAND_LOGO_URL / _SIGN_IN_LABEL). Empty values fall back to the product's
// own name, its bundled wordmark and the stock sign-in wording, so a deployment that sets nothing
// looks exactly as before. Values are validated in lib/settings (single line, bounded length, and
// a logo address that is https or a path on this server), whichever layer they come from.
import { policy } from "@/lib/settings";
import { DEFAULT_BRAND_NAME, swapBrand } from "@/lib/brand-text";

export { DEFAULT_BRAND_NAME };

export interface Branding {
  /** What to call this deployment in the chrome and in titles. */
  name: string;
  /** True when an operator set the name (the shell then shows it as text instead of the bundled wordmark). */
  customName: boolean;
  /** An image to show instead of the wordmark; empty = none set. */
  logoUrl: string;
  /** Sign-in button wording; empty = the stock, translated wording. */
  signInLabel: string;
}

export function branding(): Branding {
  const { name, logoUrl, signInLabel } = policy.branding;
  return { name: name || DEFAULT_BRAND_NAME, customName: Boolean(name), logoUrl, signInLabel };
}

/** Replace the product name in an (already translated) title or label with the brand name. */
export function brandText(text: string): string {
  return swapBrand(text, branding().name);
}
