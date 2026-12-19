"use client";

import { ClerkProvider, useAuth } from "@clerk/nextjs";
import { ConvexReactClient } from "convex/react";
import { ConvexProviderWithClerk } from "convex/react-clerk";
import type { ReactNode } from "react";

import { EnsureUser } from "./ensure-user";

// Clerk wraps Convex, so Convex gets Clerk's token (docs.convex.dev/auth/clerk).
// Who may see what is decided in Convex, never here (guardrails §2).
const convexUrl = process.env.NEXT_PUBLIC_CONVEX_URL;
if (!convexUrl) throw new Error("NEXT_PUBLIC_CONVEX_URL is not set");
const convex = new ConvexReactClient(convexUrl);

// Clerk's own screens (sign-in, sign-up, the second-factor prompt, the account
// menu) in the desktop's layout v3 look (decisions §86.3): Figtree, links in
// #1a5fd0 (5.9:1 on white), the AA Azure gradient on the main button instead
// of Clerk's dark one (white reads at least 4.6:1 on every stop), and a card
// with a faint ring instead of a shadow.
const appearance = {
  variables: {
    colorPrimary: "#1a5fd0",
    colorForeground: "#1f1f1f",
    colorMutedForeground: "#5f6368",
    colorDanger: "#b3261e",
    fontFamily: "var(--font-figtree), Arial, Helvetica, sans-serif",
    borderRadius: "0.625rem",
  },
  elements: {
    cardBox: { borderRadius: "14px", boxShadow: "0 0 0 1px rgba(20, 20, 24, 0.08)" },
    formButtonPrimary: {
      backgroundColor: "#1f6ae0",
      backgroundImage: "linear-gradient(135deg, #2a6fe8 0%, #1f6ae0 50%, #0b78bf 100%)",
      color: "#ffffff",
      fontWeight: 600,
      boxShadow:
        "inset 0 1px 0 rgb(255 255 255 / 0.45), 0 0 0 1px rgb(26 95 208 / 0.35), 0 10px 24px -14px rgb(26 95 208 / 0.75)",
      "&:hover": { filter: "brightness(1.06)" },
    },
  },
};

export default function ConvexClerkProvider({ children }: { children: ReactNode }) {
  return (
    <ClerkProvider signInUrl="/sign-in" signUpUrl="/sign-up" appearance={appearance}>
      <ConvexProviderWithClerk client={convex} useAuth={useAuth}>
        <EnsureUser />
        {children}
      </ConvexProviderWithClerk>
    </ClerkProvider>
  );
}
