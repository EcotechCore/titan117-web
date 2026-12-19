import { SignUp } from "@clerk/nextjs";
import { Suspense } from "react";

import { Wordmark } from "@/components/app/v3";

// Clerk reads the URL, so it renders inside Suspense (Next's cacheComponents).
export default function SignUpPage() {
  return (
    <main className="v3-frame flex flex-col items-center justify-center gap-5 px-4 py-10">
      <Wordmark />
      <Suspense>
        <SignUp />
      </Suspense>
    </main>
  );
}
