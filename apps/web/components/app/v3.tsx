/**
 * The desktop app's layout v3 (decisions §86.3) for the pages it opens on the
 * website: the grey frame, a white card in the middle, and an icon tile. The
 * classes live in app/(app)/globals.css (v3-*). Icons are Lucide (ISC).
 */
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

/** The small TITAN117 wordmark over the card. */
export function Wordmark() {
  return <p className="v3-wordmark">TITAN117</p>;
}

/** A page with one card in the middle of the grey frame, as the desktop's sign-in screens. */
export function CenterCard({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return (
    <main className="v3-frame flex flex-col items-center justify-center gap-5 px-4 py-10">
      <Wordmark />
      <div
        className={`v3-card flex w-full flex-col items-center gap-4 px-6 py-8 text-center sm:px-8 ${wide ? "max-w-[520px]" : "max-w-[440px]"}`}
      >
        {children}
      </div>
    </main>
  );
}

/** The icon tile at the top of a card. Decorative: the heading under it says what it means. */
export function IconTile({ icon: Icon, size = 44 }: { icon: LucideIcon; size?: number }) {
  return (
    <span className="v3-tile" style={{ width: size, height: size }}>
      <Icon size={size >= 40 ? 18 : 16} strokeWidth={1.75} aria-hidden="true" />
    </span>
  );
}
