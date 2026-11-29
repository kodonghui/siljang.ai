export const DEMO_SCREEN = "/operator/demo";
export const DEMO_API = "/api/operator/demo";
export const DEMO_SHOP_ID = "de000000-0000-4000-8000-000000000001";
export const DEMO_CHANNEL_ID = "de000000-0000-4000-8000-000000000003";
export const DEMO_BOT_ID = "de0000000000000000000001";
export const DEMO_API_ID = "API-085";

export function demoEnabled(env: Readonly<Record<string, unknown>>): boolean {
  return env.APP_ENV === "staging" && env.ENABLE_OPERATOR_DEMO === "true";
}

export function demoPath(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}
