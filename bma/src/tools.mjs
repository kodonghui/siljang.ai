import * as z from "zod";

export const specs = {
  get_server_time: {
    description: "서버 기준일 조회.",
    schema: z.strictObject({}),
  },
};

export const listedTools = Object.entries(specs).map(([name, { description, schema }]) => {
  const { $schema, ...inputSchema } = z.toJSONSchema(schema);
  return { name, description, inputSchema };
});

export function error(code, details = {}) {
  return { error: { code }, ...details };
}

export function createTools() {
  return {
    get_server_time() {
      return { ok: true, date: "2026-12-01" };
    },
  };
}
