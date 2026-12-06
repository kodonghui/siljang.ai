import { readFileSync, writeFileSync } from "node:fs";

const metadata = JSON.parse(readFileSync("dist/node-server.meta.json", "utf8"));
const packages = new Set();
for (const input of Object.keys(metadata.inputs)) {
  const marker = input.lastIndexOf("node_modules/");
  if (marker < 0) continue;
  const start = marker + "node_modules/".length;
  const parts = input.slice(start).split("/");
  const name = parts.slice(0, parts[0].startsWith("@") ? 2 : 1).join("/");
  packages.add(input.slice(0, start) + name);
}

const notices = ["Third-party licenses for the BMA Node bundle (generated from esbuild inputs)."];
for (const directory of [...packages].sort()) {
  const { name, version } = JSON.parse(readFileSync(`${directory}/package.json`, "utf8"));
  // 번들에 실제 포함된 패키지의 저작권과 라이선스 원문을 보존합니다.
  const license = readFileSync(`${directory}/LICENSE`, "utf8").replace(/\r\n/g, "\n").trimEnd();
  notices.push(`${name} @ ${version}\n${license}`);
}
writeFileSync("dist/THIRD_PARTY_NOTICES.txt", notices.join("\n\n") + "\n");
