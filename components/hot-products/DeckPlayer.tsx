"use client";

import { Children, useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";

const noSubscription = () => () => {};

/** The deck, full window. Arrows, space or a click to move; F for full screen; Escape to leave. */
export default function DeckPlayer({ children }: { children: ReactNode }) {
  const slides = Children.toArray(children);
  const [index, setIndex] = useState(0);
  const router = useRouter();
  const last = slides.length - 1;
  const go = useCallback((step: number) => setIndex((i) => Math.min(last, Math.max(0, i + step))), [last]);

  // Nothing of the page underneath shows, its scrollbar included.
  useEffect(() => {
    const before = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    return () => {
      document.documentElement.style.overflow = before;
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (["ArrowRight", "ArrowDown", "PageDown", " "].includes(e.key)) {
        e.preventDefault();
        go(1);
      } else if (["ArrowLeft", "ArrowUp", "PageUp"].includes(e.key)) {
        e.preventDefault();
        go(-1);
      } else if (e.key === "Home") setIndex(0);
      else if (e.key === "End") setIndex(last);
      else if (e.key.toLowerCase() === "f") void document.documentElement.requestFullscreen?.();
      // In full screen, Escape belongs to the browser; the deck stays open.
      else if (e.key === "Escape" && !document.fullscreenElement) router.push("/admin/hot-products");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, last, router]);

  // On the body, above the site header: inside the page, the page's own fade-in
  // makes `fixed` relative to it and the header sits on top of the first slide.
  const inBrowser = useSyncExternalStore(noSubscription, () => true, () => false);
  if (!inBrowser) return null;

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black" onClick={() => go(1)}>
      {/* Every slide stays mounted so its photo is loaded before its turn. */}
      {slides.map((slide, i) => (
        <div key={i} className={i === index ? "" : "hidden"} style={{ width: "min(100vw, calc(100vh * 16 / 9))" }}>
          {slide}
        </div>
      ))}
    </div>,
    document.body
  );
}
