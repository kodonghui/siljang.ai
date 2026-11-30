// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "./App";

function CurrentPath() {
  return <output aria-label="현재 경로">{useLocation().pathname}</output>;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  [true, "/operator/shops", "영업 신고 확인 목록"],
  [false, "/operator/login", "운영자 로그인"],
])("/operator의 세션 유효 여부가 %s이면 %s로 이동한다", async (signedIn, path, heading) => {
  const fetch = vi.fn(async (url: string) => {
    if (url === "/api/operator/me") {
      return signedIn
        ? Response.json({ operatorId: "4dd22346-ea1b-4e58-8ab9-8e4ef86a5c61", displayName: "시연 운영자" })
        : new Response(null, { status: 401 });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  render(
    <MemoryRouter initialEntries={["/operator"]}>
      <App />
      <CurrentPath />
    </MemoryRouter>,
  );

  expect(await screen.findByRole("heading", { name: heading })).toBeTruthy();
  expect(screen.getByLabelText("현재 경로").textContent).toBe(path);
  expect(fetch.mock.calls.filter(([url]) => url === "/api/operator/me")).toHaveLength(1);
});
