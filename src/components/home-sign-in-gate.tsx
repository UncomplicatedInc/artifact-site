// What `/` shows a visitor without an account when the home-page sign-in gate is on
// (lib/home-gate). Presentation only: the create policy still decides every write, and shared
// links stay readable without an account, which the copy says so nobody thinks a link broke.
import { LogIn } from "lucide-react";
import HeroMotion from "@/components/hero-motion";
import { appPath } from "@/lib/app-path";
import { getT } from "@/lib/i18n-server";

export default async function HomeSignInGate() {
  const t = await getT();
  return (
    <section className="hero">
      <div className="hero-copy">
        <h1>{t("Sign in required")}</h1>
        <p className="deck">{t("Sign in with your company account to upload artifacts and see your work. Shared links still open without an account.")}</p>
        <a className="btn solid" href={appPath(`/api/auth/login?return_to=${encodeURIComponent("/")}`)}>
          <LogIn size={14} /> {t("Sign in with your company account")}
        </a>
      </div>
      <HeroMotion />
    </section>
  );
}
