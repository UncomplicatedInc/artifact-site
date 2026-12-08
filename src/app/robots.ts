import type { MetadataRoute } from "next";
import { headers } from "next/headers";
import { resolvePublicBase } from "@/lib/publish-skill";
import { policy } from "@/lib/settings";

export const dynamic = "force-dynamic";

export default async function robots(): Promise<MetadataRoute.Robots> {
  // A deployment that requires sign-in has nothing for a crawler: its pages are a sign-in prompt,
  // and a bare login page on a young domain is exactly what phishing classifiers look for.
  if (policy.requireSignIn) return { rules: { userAgent: "*", disallow: "/" } };
  const base = resolvePublicBase(await headers());
  return {
    rules: {
      userAgent: "*",
      allow: ["/", "/explore", "/for-agents"],
      disallow: [
        "/me",
        "/admin",
        "/notifications",
        "/tenants",
        "/activate",
        "/api/",
        "/oauth/",
      ],
    },
    sitemap: `${base}/sitemap.xml`,
  };
}
