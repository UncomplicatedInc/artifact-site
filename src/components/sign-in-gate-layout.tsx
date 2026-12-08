// A route layout for "require sign-in" (lib/sign-in-gate): with the setting on and no account
// session, the route's pages render the sign-in prompt instead of themselves. One component, used
// by each gated route's layout.tsx, so the list of gated routes is just the files that use it.
import type { ReactNode } from "react";
import AppShell from "@/components/app-shell";
import SignInGate from "@/components/sign-in-gate";
import { signInRequiredForPage } from "@/lib/sign-in-gate";

export default async function SignInGateLayout({ children }: { children: ReactNode }) {
  if (!(await signInRequiredForPage())) return children;
  return (
    <AppShell>
      <SignInGate />
    </AppShell>
  );
}
