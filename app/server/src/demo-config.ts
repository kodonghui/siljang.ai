export const DEMO_SCREEN = "/operator/demo";
export const DEMO_API = "/api/operator/demo";
export const DEMO_SHOP_ID = "de000000-0000-4000-8000-000000000001";
export const DEMO_SHOP = { id: DEMO_SHOP_ID, name: "[시연] 달빛 케이크" } as const;
// 배포된 0059 SQL도 같은 값을 사용합니다. 두 구현의 값은 회귀 시험에서 대조합니다.
export const DEMO_OWNER_ID = "de000000-0000-4000-8000-000000000002";
export const DEMO_KAKAO_ACCOUNT_ID = -990001;
export const DEMO_CONTACT_EMAIL = "siljang-demo@example.com";
export const DEMO_CHANNEL_ID = "de000000-0000-4000-8000-000000000003";
export const DEMO_BOT_ID = "de0000000000000000000001";
export const DEMO_API_ID = "API-085";
export const DEMO_MESSAGE_API_ID = "API-086";
export const DEMO_CARD_API_ID = "API-087";
export const DEMO_HANDOFF_API_ID = "API-088";
export const DEMO_ANSWER_API_ID = "API-089";
export const DEMO_AI_TRACE = "operator-demo-ai";
export const DEMO_ENABLED_HEADER = "Siljang-Operator-Demo";

export function demoEnabled(env: Readonly<Record<string, unknown>>): boolean {
  return env.APP_ENV === "staging" && env.ENABLE_OPERATOR_DEMO === "true";
}

export function demoPaidAiEnabled(env: Readonly<Record<string, unknown>>): boolean {
  return demoEnabled(env) && env.ENABLE_OPERATOR_DEMO_PAID_AI === "true";
}

export function demoPath(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/** 차단 판정에만 인코딩과 대소문자를 정규화한다. */
export function demoNamespace(path: string, root: string): boolean {
  const decoded = path.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  return demoPath(decoded.toLowerCase(), root);
}

const REFUND_DETAIL = "환불 기록";
const LEDGER_WRITE_DETAIL = "장부 쓰기 기록";
export const DEMO_AI_PENDING_DETAIL = "실제 AI 상담을 처리 중이에요. 처리가 끝난 뒤 상태를 다시 확인해 주세요.";
export const DEMO_AI_RESET_DETAIL = "실제 AI 상담의 비용 기록을 보존해야 해서 시연 자료를 초기화할 수 없어요.";
const RESET_BLOCK_DETAILS = [
  ["refund", REFUND_DETAIL],
  ["ledger_write", LEDGER_WRITE_DETAIL],
  ["refund_and_ledger_write", `${REFUND_DETAIL}, ${LEDGER_WRITE_DETAIL}`],
  ["ai_pending", DEMO_AI_PENDING_DETAIL],
  ["ai_calls", DEMO_AI_RESET_DETAIL],
] as const;

export function demoResetPrecheckDetail(refund: boolean, ledgerWrite: boolean): string {
  return [refund ? REFUND_DETAIL : null, ledgerWrite ? LEDGER_WRITE_DETAIL : null].filter(Boolean).join(", ");
}

export function demoResetBlockReason(detail: string | undefined): string | undefined {
  return RESET_BLOCK_DETAILS.find(([, message]) => message === detail)?.[0];
}

export function demoResetBlockDetail(reason: unknown): string | undefined {
  return RESET_BLOCK_DETAILS.find(([key]) => key === reason)?.[1];
}
