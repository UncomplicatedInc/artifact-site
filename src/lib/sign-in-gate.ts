import "server-only";

// The "require sign-in" gate (setting `requireSignIn`, ARTIFACT_REQUIRE_SIGN_IN).
//
// With it on, a visitor without an account session gets only a sign-in prompt on the
// application's own pages — home, Explore, My artifacts, the agent guide, notifications and the
// other shell pages — and the shell drops its navigation. It is presentation and discovery only:
// it never authorizes anything. Who may create is still decided by the create policy
// (lib/auth.assertCanCreate) on every write path, and shared links (/s, /v) stay readable without
// an account, which is the point of sharing them.
import { headers } from "next/headers";
import { policy } from "@/lib/settings";
import { resolveSession } from "@/lib/session";
import { forwardedProto } from "@/lib/http";

/** True when `request` should get the sign-in prompt instead of an application page. */
export async function signInRequired(request: Request): Promise<boolean> {
  if (!policy.requireSignIn) return false;
  return !(await resolveSession(request));
}

/** The same decision for a server component, which has headers rather than a Request. Both
 *  cookie readers key off the scheme (`__Host-` on https), so the synthesized URL carries it. */
export async function signInRequiredForPage(): Promise<boolean> {
  if (!policy.requireSignIn) return false;
  const h = await headers();
  const proto = forwardedProto(h) === "https" ? "https" : "http";
  return signInRequired(new Request(`${proto}://x/`, { headers: { cookie: h.get("cookie") ?? "" } }));
}
