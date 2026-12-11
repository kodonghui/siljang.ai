// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { OwnerArea } from "./OwnerArea";

const shopId = "550e8400-e29b-41d4-a716-446655440023";
const profile = {
  owner: {
    ownerId: "550e8400-e29b-41d4-a716-446655440024",
    alertChannelFriend: true,
    createdAt: "2026-11-21T00:00:00Z",
  },
  shop: { shopId, name: "달빛케이크", licenseStatus: "verified" },
};
const json = (body: unknown) => new Response(JSON.stringify(body));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ["/owner/portfolio", { items: [], candidates: [] }, "포트폴리오에 올린 사진이 없어요"],
  ["/owner/reviews", { items: [], nextCursor: null }, "아직 받은 후기가 없어요"],
])("%s에서 가게 범위의 빈 목록을 표시한다", async (path, data, message) => {
  const fetchApi = vi.fn(async (url: string) => json(url === "/api/owner/me" ? profile : data));
  vi.stubGlobal("fetch", fetchApi);
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/owner/*" element={<OwnerArea />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByText(message)).toBeTruthy();
  expect(fetchApi).toHaveBeenCalledWith(
    `/api${path}`,
    expect.objectContaining({
      headers: expect.objectContaining({ "X-Expected-Shop-Id": shopId }),
    }),
  );
});

it("서명이 없는 사진 주소를 화면에서 사용하지 않는다", async () => {
  const unsafeUrl = "https://files.example.org/photo";
  const data = {
    items: [],
    candidates: [
      {
        source: "review_photo",
        photoId: "550e8400-e29b-41d4-a716-446655440025",
        url: unsafeUrl,
        order: null,
        consent: "consented",
      },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => json(url === "/api/owner/me" ? profile : data)),
  );
  render(
    <MemoryRouter initialEntries={["/owner/portfolio"]}>
      <Routes>
        <Route path="/owner/*" element={<OwnerArea />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByRole("heading", { name: "문제가 생겼어요. 다시 시도해 주세요" })).toBeTruthy();
  expect(document.querySelector(`img[src="${unsafeUrl}"]`)).toBeNull();
});
