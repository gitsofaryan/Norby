"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";
import { loadPuter } from "@/lib/puter";

declare global {
  interface Window {
    puter: any;
  }
}

export type UserProfile = {
  id: string;
  username: string;
  avatar_url: string;
  handle: string;
  bio: string;
  projectDescription?: string;
  openTo?: string[];
  vibeEmoji: string;
  radarRange: number;
  hotspotRange?: number;
  bannerGradient?: number;
  selectedTags: string[];
  maskLocation: boolean;
  gender: "Male" | "Female" | "Non-binary" | "Prefer not to say" | "";
  age: number | "";
  blockedUsers: string[];
  isGhostMode?: boolean;
};

type AuthContextType = {
  isSignedIn: boolean;
  isLoading: boolean;
  user: any | null;
  profile: UserProfile | null;
  saveProfile: (partial: Partial<UserProfile>) => Promise<void>;
  blockUser: (targetUserId: string) => Promise<void>;
  unblockUser: (targetUserId: string) => Promise<void>;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
};

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// Generate a DiceBear avatar URL from a seed (username) — completely free & open source
export function getAvatarUrl(seed: string): string {
  const styles = [
    "adventurer",
    "adventurer-neutral",
    "avataaars",
    "avataaars-neutral",
    "big-ears",
    "big-ears-neutral",
    "big-smile",
    "bottts",
    "bottts-neutral",
    "croodles",
    "croodles-neutral",
    "dylan",
    "fun-emoji",
    "lorelei",
    "lorelei-neutral",
    "micah",
    "miniavs",
    "notionists",
    "notionists-neutral",
    "open-peeps",
    "personas",
    "pixel-art",
    "pixel-art-neutral",
    "toon-head"
  ];
  // Pick a style deterministically from the seed
  const idx = Math.abs(seed.split("").reduce((a, c) => a + c.charCodeAt(0), 0)) % styles.length;
  const style = styles[idx];
  return `https://api.dicebear.com/9.x/${style}/svg?seed=${encodeURIComponent(seed)}`;
}

/**
 * Puter keeps its session token in localStorage (and app deployments may use a
 * cookie). Reading it synchronously distinguishes a signed-out visitor from an
 * unknown one without downloading the SDK.
 */
const PUTER_TOKEN_KEYS = ["puter.auth.token", "puter.auth.token.v2"];

function hasStoredPuterSession(): boolean {
  if (typeof window === "undefined") return true;
  try {
    if (PUTER_TOKEN_KEYS.some((key) => Boolean(localStorage.getItem(key)))) return true;
    return /(?:^|;\s*)puter\.auth\.token(?:\.v2)?=/.test(document.cookie);
  } catch {
    // Storage can throw in private mode; keep the previous behaviour rather
    // than wrongly treating a signed-in person as signed out.
    return true;
  }
}

export const AuthProvider = ({ children }: { children: React.ReactNode }) => {
  const [isSignedIn, setIsSignedIn] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [user, setUser] = useState<any | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);

  const loadProfile = async (u: any) => {
    try {
      const raw = await window.puter.kv.get(`profile_v2_${u.username}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        let rRange = parsed.radarRange;
        if (typeof rRange !== "number" || rRange < 10) rRange = 15;
        if (rRange > 50) rRange = 50;

        let hRange = parsed.hotspotRange;
        if (typeof hRange !== "number" || hRange < 10) hRange = 15;
        if (hRange > 50) hRange = 50;

        setProfile({
          gender: "",
          age: "",
          blockedUsers: [],
          ...parsed,
          projectDescription: typeof parsed.projectDescription === "string" ? parsed.projectDescription.slice(0, 200) : "",
          openTo: Array.isArray(parsed.openTo) ? parsed.openTo.filter((value: unknown): value is string => typeof value === "string").slice(0, 9) : [],
          radarRange: rRange,
          hotspotRange: hRange,
        });
      } else {
        // First-time defaults (15km default range)
        const defaultProfile: UserProfile = {
          id: u.id || u.username,
          username: u.username,
          avatar_url: getAvatarUrl(u.username),
          handle: u.username,
          bio: "",
          projectDescription: "",
          openTo: [],
          vibeEmoji: "☕",
          radarRange: 15,
          hotspotRange: 15,
          selectedTags: [],
          maskLocation: true,
          gender: "",
          age: "",
          blockedUsers: [],
          isGhostMode: false,
        };
        setProfile(defaultProfile);
        await window.puter.kv.set(`profile_v2_${u.username}`, JSON.stringify(defaultProfile));
      }
    } catch (e) {
      console.error("Failed to load profile", e);
    }
  };

  useEffect(() => {
    const checkAuth = async () => {
      try {
        // Rendering a signed-out visitor must not wait for the 172 KB SDK.
        // Puter persists its session under these keys, so an absent token is a
        // definitive "signed out": show the app now and fetch the SDK only if
        // the person actually signs in.
        if (!hasStoredPuterSession()) return;

        const api = await loadPuter();
        if (api) {
          const signedIn = window.puter.auth.isSignedIn();
          setIsSignedIn(signedIn);
          if (signedIn) {
            const userData = await window.puter.auth.getUser();
            setUser(userData);
            await loadProfile(userData);
          }
        }
      } catch (error) {
        console.error("Auth check failed:", error);
      } finally {
        setIsLoading(false);
      }
    };
    checkAuth();
  }, []);

  // Reload profile from cloud KV on tab focus (debounced to avoid spam)
  const lastFocusLoadRef = useRef(0);
  useEffect(() => {
    if (!user) return;
    const handleFocus = () => {
      const now = Date.now();
      if (now - lastFocusLoadRef.current < 2000) return;
      lastFocusLoadRef.current = now;
      loadProfile(user);
    };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [user]);

  const saveProfile = async (partial: Partial<UserProfile>) => {
    if (!user || !profile) return;
    const updated = { ...profile, ...partial };
    setProfile(updated);
    await window.puter.kv.set(`profile_v2_${user.username}`, JSON.stringify(updated));
  };

  const blockUser = async (targetUserId: string) => {
    if (!profile) return;
    const currentBlocks = profile.blockedUsers || [];
    if (currentBlocks.includes(targetUserId)) return;
    const updatedBlocks = [...currentBlocks, targetUserId];
    await saveProfile({ blockedUsers: updatedBlocks });
  };

  const unblockUser = async (targetUserId: string) => {
    if (!profile) return;
    const currentBlocks = profile.blockedUsers || [];
    if (!currentBlocks.includes(targetUserId)) {
      // Even if not in profile, check local storage (fallback for sync)
      if (typeof window !== "undefined") {
        try {
          const local = JSON.parse(localStorage.getItem("norby_local_blocks") || "[]");
          const filtered = local.filter((id: string) => id !== targetUserId);
          localStorage.setItem("norby_local_blocks", JSON.stringify(filtered));
          // Trigger a storage event for other tabs/components
          window.dispatchEvent(new Event("storage"));
        } catch (e) { }
      }
      return;
    }
    const updatedBlocks = currentBlocks.filter((id) => id !== targetUserId);
    await saveProfile({ blockedUsers: updatedBlocks });

    // Also clear from local storage if present
    if (typeof window !== "undefined") {
      try {
        const local = JSON.parse(localStorage.getItem("norby_local_blocks") || "[]");
        const filtered = local.filter((id: string) => id !== targetUserId);
        localStorage.setItem("norby_local_blocks", JSON.stringify(filtered));
        window.dispatchEvent(new Event("storage"));
      } catch (e) { }
    }
  };

  const signIn = async () => {
    if (!(await loadPuter())) return;
    setIsLoading(true);
    try {
      await window.puter.auth.signIn();
      setIsSignedIn(true);
      const userData = await window.puter.auth.getUser();
      setUser(userData);
      await loadProfile(userData);
    } catch (error) {
      console.error("Sign in failed:", error);
    } finally {
      setIsLoading(false);
    }
  };

  const signOut = async () => {
    if (!window.puter) return;
    window.puter.auth.signOut();
    setIsSignedIn(false);
    setUser(null);
    setProfile(null);
  };

  return (
    <AuthContext.Provider value={{ isSignedIn, isLoading, user, profile, saveProfile, blockUser, unblockUser, signIn, signOut }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
