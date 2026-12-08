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
import { branding } from "@/lib/branding";

const STOCK_TITLE = "Sign in required";
const STOCK_MESSAGE = "Sign in with your company account to upload artifacts and see your work. Shared links still open without an account.";

/** The prompt's heading and message: the operator's wording (settings signInTitle / signInMessage,
 *  ARTIFACT_SIGN_IN_TITLE / _MESSAGE) when set, otherwise the stock wording in the visitor's
 *  language. `{brand}` in either is the brand name. The operator's text is rendered as text, never
 *  as markup. `t` is the request's translator, passed in so this stays testable. */
export function signInGateCopy(t: (english: string) => string): { title: string; message: string } {
  const { title, message } = policy.signInPrompt;
  const name = branding().name;
  const fill = (text: string) => text.replaceAll("{brand}", name);
  return { title: title ? fill(title) : t(STOCK_TITLE), message: message ? fill(message) : t(STOCK_MESSAGE) };
}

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
