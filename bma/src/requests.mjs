// 시연용 유한 메모리. 외부 텍스트나 서명된 JSON을 ID에 넣지 않습니다.
export const requestIdPattern = /^req_[0-9a-f]{32}$/;
export const requestIdLength = 36;
const defaultTtlMs = 60 * 60_000;
const defaultMaxEntries = 8192;

const decisions = Object.freeze({
  order: ["accepted", "ORDER_ACCEPTED"],
  outside_price_list: ["accepted", "QUOTE_REVIEW_ACCEPTED"],
  edibility: ["declined", "ALLERGY_CHECK_REQUIRED"],
  legal_medical: ["declined", "PROFESSIONAL_REVIEW_REQUIRED"],
});

function opaqueId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return "req_" + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function createRequestStore({ now = () => performance.now(), ttlMs = defaultTtlMs, maxEntries = defaultMaxEntries } = {}) {
  const entries = new Map();
  function prune() {
    const clock = now();
    // 같은 TTL의 삽입 순서이므로 만료된 앞쪽 항목만 제거합니다.
    for (const [id, entry] of entries) {
      if (entry.expires > clock) break;
      entries.delete(id);
    }
    return clock;
  }
  function issue(entry) {
    const clock = prune();
    // 진행 중인 항목을 임의로 지우지 않고 용량이 찬 경우 새 요청을 거절합니다.
    if (entries.size >= maxEntries) return null;
    let id;
    do { id = opaqueId(); } while (entries.has(id));
    entries.set(id, { id, ...entry, expires: clock + ttlMs, checks: 0 });
    return id;
  }
  function find(id) {
    prune();
    return typeof id === "string" && requestIdPattern.test(id) ? entries.get(id) : undefined;
  }
  return {
    issueHold({ date, time, as_of }) {
      return issue({ kind: "hold", date, time, as_of });
    },
    readHold(id) {
      const entry = find(id);
      if (entry?.kind !== "hold") return null;
      const { date, time, as_of } = entry;
      return { date, time, as_of };
    },
    issueOrder() {
      return issue({ kind: "order" });
    },
    issueHandoff(reason) {
      if (!Object.hasOwn(decisions, reason) || reason === "order") return null;
      return issue({ kind: "handoff", reason });
    },
    status(id) {
      const entry = find(id);
      if (!entry || entry.kind === "hold") return null;
      // 비동기 I/O 없이 한 번에 전이하며 결정은 두 번째 조회 이후 고정됩니다.
      entry.checks = Math.min(entry.checks + 1, 2);
      const [decision, answer_code] = entry.checks === 2
        ? decisions[entry.kind === "order" ? "order" : entry.reason]
        : ["pending", "PENDING_OWNER"];
      return { id: entry.id, kind: entry.kind, status: decision === "pending" ? "pending_owner" : decision, decision, answer_code };
    },
  };
}
