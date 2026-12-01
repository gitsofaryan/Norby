import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ThemeProvider,
  THEME_INIT_SCRIPT,
  useTheme,
} from "../../src/components/providers/ThemeProvider";
import ProfilePage from "../../src/app/profile/page";
import type { UserProfile } from "../../src/hooks/useAuth";

const STORAGE_KEY = "norby_theme";

const profile: UserProfile = {
  id: "u1",
  username: "arien",
  avatar_url: "https://api.dicebear.com/9.x/adventurer/svg?seed=arien",
  handle: "Arien",
  bio: "Coffee first.",
  projectDescription: "",
  openTo: [],
  vibeEmoji: "☕",
  radarRange: 15,
  hotspotRange: 15,
  selectedTags: [],
  maskLocation: true,
  gender: "Male",
  age: 24,
  blockedUsers: [],
  isGhostMode: false,
};

const authState = vi.hoisted(() => ({ signedIn: true }));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    isSignedIn: authState.signedIn,
    isLoading: false,
    user: authState.signedIn ? { username: "arien" } : null,
    profile,
    saveProfile: vi.fn().mockResolvedValue(undefined),
    blockUser: vi.fn(),
    unblockUser: vi.fn(),
    signIn: vi.fn(),
    signOut: vi.fn(),
  }),
  getAvatarUrl: (seed: string) => `https://api.dicebear.com/9.x/adventurer/svg?seed=${seed}`,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

function setSystemDark(dark: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: dark && query.includes("dark"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

/** Runs the inline <head> script exactly as the browser would before paint. */
function runPrePaintScript() {
  new Function(THEME_INIT_SCRIPT)();
}

function themeColor() {
  return document.querySelector('meta[name="theme-color"]')?.getAttribute("content") ?? null;
}

function Probe() {
  const { theme, resolvedTheme, setTheme } = useTheme();
  return (
    <div>
      <span data-testid="choice">{theme}</span>
      <span data-testid="resolved">{resolvedTheme}</span>
      <button onClick={() => setTheme("dark")}>dark</button>
      <button onClick={() => setTheme("light")}>light</button>
      <button onClick={() => setTheme("system")}>system</button>
    </div>
  );
}

beforeEach(() => {
  authState.signedIn = true;
  localStorage.clear();
  document.documentElement.className = "";
  document.documentElement.removeAttribute("style");
  document.head.innerHTML = '<meta name="theme-color" content="#ffffff" />';
  setSystemDark(false);
});

describe("pre-paint theme script", () => {
  it("applies a persisted dark choice to the document before React runs", () => {
    localStorage.setItem(STORAGE_KEY, "dark");

    runPrePaintScript();

    expect(document.documentElement).toHaveClass("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
    expect(themeColor()).toBe("#09090b");
  });

  it("keeps a persisted light choice even when the device prefers dark", () => {
    localStorage.setItem(STORAGE_KEY, "light");
    setSystemDark(true);

    runPrePaintScript();

    expect(document.documentElement).not.toHaveClass("dark");
    expect(document.documentElement.style.colorScheme).toBe("light");
    expect(themeColor()).toBe("#ffffff");
  });

  it("follows the device when the user has not chosen", () => {
    setSystemDark(true);

    runPrePaintScript();

    expect(document.documentElement).toHaveClass("dark");
  });
});

describe("ThemeProvider", () => {
  it("hydrates from storage without clearing the class the head script set", async () => {
    localStorage.setItem(STORAGE_KEY, "dark");
    runPrePaintScript();
    const classAfterScript = document.documentElement.className;

    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("choice")).toHaveTextContent("dark"));
    expect(screen.getByTestId("resolved")).toHaveTextContent("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(document.documentElement.className).toBe(classAfterScript);
  });

  it("persists a change and applies it to the whole document, not just its own state", async () => {
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("choice")).toHaveTextContent("system"));

    act(() => screen.getByRole("button", { name: "dark" }).click());

    expect(localStorage.getItem(STORAGE_KEY)).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(themeColor()).toBe("#09090b");
    expect(screen.getByTestId("resolved")).toHaveTextContent("dark");

    act(() => screen.getByRole("button", { name: "light" }).click());

    expect(localStorage.getItem(STORAGE_KEY)).toBe("light");
    expect(document.documentElement).not.toHaveClass("dark");
  });

  it("re-applies a saved choice on a simulated reload", async () => {
    // Reload: a brand new document, but the same persisted choice.
    document.documentElement.className = "";
    localStorage.setItem(STORAGE_KEY, "dark");
    runPrePaintScript();
    expect(document.documentElement).toHaveClass("dark");

    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("resolved")).toHaveTextContent("dark"));
    expect(document.documentElement).toHaveClass("dark");
  });
});

describe("Profile appearance toggle", () => {
  it("switches the document to dark from the profile screen", async () => {
    render(
      <ThemeProvider>
        <ProfilePage />
      </ThemeProvider>,
    );

    const dark = await screen.findByRole("button", { name: /dark/i });

    act(() => dark.click());

    expect(document.documentElement).toHaveClass("dark");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("dark");
    expect(dark).toHaveAttribute("aria-pressed", "true");
  });

  it("offers the same toggle on the signed-out profile screen", async () => {
    authState.signedIn = false;

    render(
      <ThemeProvider>
        <ProfilePage />
      </ThemeProvider>,
    );

    const dark = await screen.findByRole("button", { name: /dark/i });
    act(() => dark.click());

    expect(document.documentElement).toHaveClass("dark");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("dark");
  });

  it("switches back to light and keeps the choice for the next load", async () => {
    localStorage.setItem(STORAGE_KEY, "dark");
    runPrePaintScript();

    render(
      <ThemeProvider>
        <ProfilePage />
      </ThemeProvider>,
    );

    const light = await screen.findByRole("button", { name: /light/i });
    act(() => light.click());

    expect(document.documentElement).not.toHaveClass("dark");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("light");
  });
});
