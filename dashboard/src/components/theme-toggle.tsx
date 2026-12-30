"use client";

import { useSyncExternalStore } from "react";
import { Moon, Sun } from "lucide-react";
import { THEME_KEY } from "@/lib/theme";

const root = () => document.documentElement;

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(root(), { attributes: true, attributeFilter: ["class"] });
  // Đổi ở tab khác thì tab này đổi theo.
  const onStorage = (e: StorageEvent) => { if (e.key === THEME_KEY && e.newValue) root().classList.toggle("dark", e.newValue === "dark"); };
  window.addEventListener("storage", onStorage);
  return () => { observer.disconnect(); window.removeEventListener("storage", onStorage); };
}

export function ThemeToggle({ className }: { className?: string }) {
  const dark = useSyncExternalStore(subscribe, () => root().classList.contains("dark"), () => false);
  const toggle = () => {
    root().classList.toggle("dark", !dark);
    try { localStorage.setItem(THEME_KEY, dark ? "light" : "dark"); } catch { /* trình duyệt chặn lưu → chỉ đổi cho lần này */ }
  };
  return (
    <button type="button" onClick={toggle} className={className}>
      {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
      <span>{dark ? "Giao diện sáng" : "Giao diện tối"}</span>
    </button>
  );
}
