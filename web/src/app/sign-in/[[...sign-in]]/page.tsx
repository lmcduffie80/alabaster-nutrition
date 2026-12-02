import { SignIn } from "@clerk/nextjs";
import Link from "next/link";
import { Suspense } from "react";
import { Wordmark } from "@/components/ui";
import { currentKiosk } from "@/lib/server/session";
import { IdleNotice } from "./idle-notice";

export default async function SignInPage() {
  const kiosk = await currentKiosk();
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 px-4 py-10">
      <Wordmark size="lg" />
      {kiosk && (
        <div className="flex flex-col items-center gap-2">
          <Link
            href="/kiosk"
            className="rounded-xl bg-porcelain px-12 py-4 text-xl font-semibold text-white hover:bg-porcelain-dark"
          >
            Clock in
          </Link>
          <p className="text-xs text-ink/60">Staff: tap to clock in. The sign-in below is for managers.</p>
        </div>
      )}
      <Suspense>
        <IdleNotice>
          <SignIn fallbackRedirectUrl="/" signUpUrl="/sign-up" />
        </IdleNotice>
      </Suspense>
      <p className="max-w-sm text-center text-xs text-ink/50">
        First time? Use the email your manager added for you and choose &ldquo;Sign up&rdquo;. Owners: sign up, then
        set up your business.
      </p>
      <Link href="/privacy" className="text-xs text-ink/50 hover:underline">
        Privacy
      </Link>
    </main>
  );
}
