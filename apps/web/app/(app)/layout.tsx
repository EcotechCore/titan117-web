import type { Metadata } from "next";
import { Figtree, Geist_Mono } from "next/font/google";

import ConvexClerkProvider from "./providers/convex-clerk-provider";
import "./globals.css";

// Figtree, as on the website and in the desktop app (decisions §86.3). Self-hosted at build time.
const figtree = Figtree({
  variable: "--font-figtree",
  subsets: ["latin", "latin-ext"],
  weight: ["400", "500", "600"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Titan117",
  description: "A local-first AI team for small companies.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${figtree.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <ConvexClerkProvider>{children}</ConvexClerkProvider>
      </body>
    </html>
  );
}
