// Swap the product's name for an operator's brand name in a (translated) title or label. Pure and
// dependency-free so both server code (lib/branding) and client components (BrandProvider) use
// the same rule: whole word only, so "artifact-site-web" or an npm package name is left alone.
export const DEFAULT_BRAND_NAME = "artifact-site";

export function swapBrand(text: string, name: string): string {
  if (!name || name === DEFAULT_BRAND_NAME) return text;
  return text.replace(/(^|[^\w-])artifact-site(?![\w-])/g, (_match, lead: string) => `${lead}${name}`);
}
