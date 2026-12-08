// What the application's own pages show a visitor without an account when "require sign-in" is
// on (lib/sign-in-gate). The only action is signing in, back to the page they asked for. It says
// shared links still open, so someone sent a link does not think it broke. Presentation only:
// the create policy still decides every write.
import { LogIn } from "lucide-react";
import HeroMotion from "@/components/hero-motion";
import { appPath } from "@/lib/app-path";
import { branding } from "@/lib/branding";
import { getT } from "@/lib/i18n-server";

export default async function SignInGate({ returnTo = "/" }: { returnTo?: string }) {
  const t = await getT();
  const { signInLabel } = branding();
  return (
    <section className="hero">
      <div className="hero-copy">
        <h1>{t("Sign in required")}</h1>
        <p className="deck">{t("Sign in with your company account to upload artifacts and see your work. Shared links still open without an account.")}</p>
        <a className="btn solid" href={appPath(`/api/auth/login?return_to=${encodeURIComponent(returnTo)}`)}>
          <LogIn size={14} /> {signInLabel || t("Sign in with your company account")}
        </a>
      </div>
      <HeroMotion />
    </section>
  );
}
