/** 전용 입력 블록의 값만 검사하며 원문은 기록하거나 AI에 보내지 않는다. */
export function validateOrdererInput(name: unknown, phone: unknown): { name: string; phone: string } | null {
  if (typeof name !== "string" || !name.trim() || [...name].length > 30 || /[\p{Cc}\p{Cf}]/u.test(name)) return null;
  if (typeof phone !== "string" || !/^[0-9-]{8,14}$/.test(phone) || !/[0-9]/.test(phone)) return null;
  return { name, phone };
}
