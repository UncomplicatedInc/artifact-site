import "server-only";

// The home page's optional sign-in gate (setting `homeRequiresSignIn`, ARTIFACT_HOME_REQUIRES_SIGN_IN).
//
// With it on, a visitor without an account session sees a sign-in prompt on `/` instead of the
// upload controls and recent shelf. It is presentation only: it never authorizes anything. Who may
// create is still decided by the create policy (lib/auth.assertCanCreate) on every write path, and
// reading a shared link stays anonymous — only the home page changes.
import { policy } from "@/lib/settings";
import { resolveSession } from "@/lib/session";

/** True when `request` should get the sign-in prompt instead of the home page. */
export async function homeSignInRequired(request: Request): Promise<boolean> {
  if (!policy.homeRequiresSignIn) return false;
  return !(await resolveSession(request));
}
