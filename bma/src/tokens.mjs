import { fromBase64Url, toBase64Url, toHex } from "../../app/server/src/encoding.ts";

const encode = new TextEncoder();
const decode = new TextDecoder("utf-8", { fatal: true });
export const tokenMaxLength = 2048;

function decodePart(text) {
  const bytes = fromBase64Url(text);
  return bytes && toBase64Url(bytes) === text ? bytes : null;
}

export function createTokens(secret) {
  let signingKey;
  // 요청 간에는 완료된 CryptoKey만 공유합니다. 진행 중인 I/O Promise는 공유하지 않습니다.
  const key = async () => signingKey ??= await crypto.subtle.importKey(
    "raw", encode.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"],
  );

  async function sign(value) {
    return toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", await key(), encode.encode(value))));
  }

  async function seal(claims) {
    const body = toBase64Url(encode.encode(JSON.stringify(claims)));
    return { id: claims.id, token: `${body}.${await sign(`bma:v1:token:${body}`)}` };
  }

  return {
    seal,
    async issue(kind, data, privateInput = null) {
      // 원문과 원문의 비밀 없는 해시는 토큰에 싣지 않습니다.
      const commitment = await sign(`bma:v1:identity:${JSON.stringify([kind, data, privateInput])}`);
      const digest = await crypto.subtle.digest("SHA-256", encode.encode(commitment));
      const id = `${kind}_${toHex(new Uint8Array(digest)).slice(0, 32)}`;
      return seal({ v: 1, kind, id, ...data });
    },
    async read(token, allowedKinds) {
      if (token.length > tokenMaxLength) return null;
      const parts = token.split(".");
      if (parts.length !== 2) return null;
      const [body, signature] = parts;
      const bytes = decodePart(body);
      const mac = decodePart(signature);
      if (!bytes?.length || mac?.length !== 32) return null;
      if (!await crypto.subtle.verify("HMAC", await key(), mac, encode.encode(`bma:v1:token:${body}`))) return null;
      try {
        const claims = JSON.parse(decode.decode(bytes));
        return claims?.v === 1 && allowedKinds.includes(claims.kind) ? claims : null;
      } catch {
        return null;
      }
    },
  };
}
