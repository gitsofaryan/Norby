import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useRoute } from "../../src/hooks/useRoute";
import { fetchOSRMRoute } from "../../src/lib/routing";

vi.mock("../../src/lib/routing", () => ({ fetchOSRMRoute: vi.fn() }));

it("refetches on mode and destination changes but ignores GPS jitter", async () => {
  const route = { coordinates: [], durationSeconds: 120, distanceMeters: 160 };
  const fetchRoute = vi.mocked(fetchOSRMRoute).mockResolvedValue(route);
  const toast = vi.fn();
  const { result, rerender } = renderHook(
    (lat) => useRoute({ lat, lng: 72 }, toast),
    { initialProps: 19 },
  );
  const target = { lat: 20, lng: 73, name: "Park" };
  act(() => result.current.setRoutingTarget(target));
  await waitFor(() => expect(result.current.activeRoute).toBe(route));
  rerender(19.00001);
  expect(fetchRoute).toHaveBeenCalledTimes(1);

  act(() => result.current.setActiveRouteMode("bicycle"));
  expect(fetchRoute).toHaveBeenLastCalledWith(19.00001, 72, 20, 73, "bicycle");
  await waitFor(() => expect(result.current.isLoadingRoute).toBe(false));

  act(() => result.current.setRoutingTarget({ ...target, lng: 74 }));
  expect(fetchRoute).toHaveBeenLastCalledWith(19.00001, 72, 20, 74, "bicycle");
  await waitFor(() => expect(result.current.isLoadingRoute).toBe(false));
  rerender(19.001);
  expect(fetchRoute).toHaveBeenCalledTimes(4);
  await waitFor(() => expect(result.current.isLoadingRoute).toBe(false));
});
