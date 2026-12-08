// What the application's own pages show a visitor without an account when "require sign-in" is
// on (lib/sign-in-gate). The heading and message are configurable (signInGateCopy). The only action is signing in, back to the page they asked for. It says
// shared links still open, so someone sent a link does not think it broke. Presentation only:
// the create policy still decides every write.
import { LogIn } from "lucide-react";
import HeroMotion from "@/components/hero-motion";
import { appPath } from "@/lib/app-path";
import { branding } from "@/lib/branding";
import { getT } from "@/lib/i18n-server";
import { signInGateCopy } from "@/lib/sign-in-gate";

export default async function SignInGate({ returnTo = "/" }: { returnTo?: string }) {
  const t = await getT();
  const { signInLabel } = branding();
  const { title, message } = signInGateCopy(t);
  return (
    <section className="hero">
      <div className="hero-copy">
        <h1>{title}</h1>
        <p className="deck">{message}</p>
        <a className="btn solid" href={appPath(`/api/auth/login?return_to=${encodeURIComponent(returnTo)}`)}>
          <LogIn size={14} /> {signInLabel || t("Sign in with your company account")}
        </a>
      </div>
      <HeroMotion />
    </section>
  );
}
