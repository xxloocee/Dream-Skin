import { createContext, useContext, useEffect, useState } from "react";
import type { ApplicationTarget } from "./ApplicationTarget";

export const NativeAppearanceContext = createContext<Partial<Record<ApplicationTarget, "light" | "dark" | undefined>>>({});

export function usePreviewDark(application: ApplicationTarget) {
  const nativeAppearance = useContext(NativeAppearanceContext)[application];
  const [systemDark, setSystemDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => setSystemDark(media.matches);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, []);
  return nativeAppearance ? nativeAppearance === "dark" : systemDark;
}
