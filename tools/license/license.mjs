#!/usr/bin/env node
// 구석메모 라이선스 키 발급 도구 (운영자 전용). 의존성 없음 — Node 내장 Ed25519.
//
//   node tools/license/license.mjs keygen --out <저장소 밖 폴더>
//   node tools/license/license.mjs issue  --key <개인키 경로> (--order <주문ID> | --email <주소>) [--plan pro|legacy]
//   node tools/license/license.mjs verify <키> [--pub <공개키 hex>]
//
// 개인 키는 저장소 밖 경로에서만 읽고 쓴다(--key 또는 GUSEOK_LICENSE_KEY). 경로가 이
// 저장소나 다른 git 작업 트리 안이면 거부한다. 키 형식·검증 규칙은 src-tauri/src/license.rs와 같다.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PRODUCT = "guseok-memo";
const KEY_SCHEMA = 1;
const KEY_PREFIX = "GSM1";
const SIGN_CONTEXT = Buffer.from("guseok-memo/license/v1\0", "utf8");
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");

function fail(msg) {
  console.error("error: " + msg);
  process.exit(1);
}

function b32encode(buf) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

// 앱(data-encoding BASE32_NOPAD)과 같은 엄격 규칙: 길이 나머지(mod 8)가 1·3·6이면 무효,
// 남는 꼬리 비트가 0이 아니면 무효 — 같은 바이트의 다른 표기를 받아들이지 않는다.
function b32decode(str) {
  if ([1, 3, 6].includes(str.length % 8)) throw new Error("base32 길이가 올바르지 않음");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of str) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error("base32 문자가 아님: " + ch);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) throw new Error("base32 꼬리 비트가 0이 아님(비정규 표기)");
  return Buffer.from(out);
}

// license.rs verify_key의 payload 검사와 같은 규칙. 문제 목록을 돌려준다(비면 유효).
export function payloadProblems(p) {
  const out = [];
  if (!p || typeof p !== "object") return ["payload가 JSON 객체가 아님"];
  if (!Number.isInteger(p.schema) || p.schema < 1 || p.schema > KEY_SCHEMA) out.push(`schema ${p.schema} 미지원`);
  if (p.product !== PRODUCT) out.push(`product ${p.product}`);
  if (p.plan !== "pro" && p.plan !== "legacy") out.push(`plan ${p.plan}`);
  const ref = typeof p.ref === "string" ? p.ref : "";
  if (ref.includes("@")) out.push("ref에 이메일 평문");
  else if (!/^e:[0-9a-f]{64}$/.test(ref) && !/^o:[A-Za-z0-9_.#-]{1,64}$/.test(ref)) out.push(`ref ${ref}`);
  const m = typeof p.issued === "string" ? p.issued.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  if (!m || +m[1] < 2024 || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) out.push(`issued ${p.issued}`);
  if (!Number.isInteger(p.seats) || p.seats < 1 || p.seats > 99) out.push(`seats ${p.seats}`);
  if (!Number.isInteger(p.max_major) || p.max_major < 0) out.push(`max_major ${p.max_major}`);
  return out;
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) opts[a.slice(2)] = true;
      else opts[a.slice(2)] = argv[++i];
    } else opts._.push(a);
  }
  return opts;
}

function realish(p) {
  // 아직 없는 파일은 가장 가까운 존재하는 부모를 실경로로 풀어 붙인다(심볼릭 링크·대소문자 우회 방지).
  let cur = path.resolve(p);
  const rest = [];
  while (!fs.existsSync(cur)) {
    rest.unshift(path.basename(cur));
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return path.join(fs.realpathSync.native(cur), ...rest);
}

function isInside(child, parent) {
  const norm = (s) => (process.platform === "win32" ? s.toLowerCase() : s);
  const rel = path.relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function gitTopLevel(dir) {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

// 개인 키 경로 검사 — 이 저장소 안이거나 어떤 git 작업 트리 안이면 거부한다.
export function assertOutsideRepo(p) {
  const abs = realish(p);
  if (isInside(abs, realish(REPO_ROOT))) {
    fail(`개인 키 경로가 저장소 안에 있습니다: ${abs}\n저장소 밖 폴더(예: %USERPROFILE%\\.guseok-license)를 쓰세요.`);
  }
  let probe = path.dirname(abs);
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const top = gitTopLevel(probe);
  if (top) fail(`개인 키 경로가 git 작업 트리(${top}) 안에 있습니다: ${abs}`);
  return abs;
}

function publicHex(publicKey) {
  // SPKI DER의 마지막 32바이트가 raw Ed25519 공개 키다.
  const der = publicKey.export({ type: "spki", format: "der" });
  return der.subarray(der.length - 32).toString("hex");
}

function keygen(opts) {
  if (!opts.out || opts.out === true) fail("--out <저장소 밖 폴더>가 필요합니다");
  const dir = assertOutsideRepo(opts.out);
  const keyPath = path.join(dir, "guseok-license-private.pem");
  if (fs.existsSync(keyPath)) fail(`이미 개인 키가 있습니다(덮어쓰지 않음): ${keyPath}`);
  fs.mkdirSync(dir, { recursive: true });
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  const hex = publicHex(publicKey);
  fs.writeFileSync(path.join(dir, "guseok-license-public.hex"), hex + "\n");
  console.log("개인 키: " + keyPath + "  ← 백업하고 절대 커밋하지 마세요");
  console.log("공개 키(hex): " + hex);
  console.log('src-tauri/src/license.rs 의 PUBLIC_KEY_HEX 를 위 값으로 바꾸세요.');
}

function loadPrivateKey(opts) {
  const p = opts.key && opts.key !== true ? opts.key : process.env.GUSEOK_LICENSE_KEY;
  if (!p) fail("--key <개인 키 경로> 또는 GUSEOK_LICENSE_KEY 가 필요합니다");
  const abs = assertOutsideRepo(p);
  return crypto.createPrivateKey(fs.readFileSync(abs));
}

function today() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function referenceFor({ order, email }) {
  if (order && email) fail("--order 와 --email 중 하나만 주세요");
  if (order && order !== true) {
    if (!/^[A-Za-z0-9_.#-]{1,64}$/.test(order)) fail("주문 ID는 영숫자와 - _ . # 만, 64자 이내");
    return "o:" + order;
  }
  if (email && email !== true) {
    const norm = String(email).trim().toLowerCase();
    if (!norm.includes("@")) fail("이메일 형식이 아닙니다");
    // 이메일 평문은 키에 넣지 않는다 — 소문자 정규화 후 sha256만 담는다.
    return "e:" + crypto.createHash("sha256").update(norm, "utf8").digest("hex");
  }
  fail("--order <주문ID> 또는 --email <주소> 가 필요합니다");
}

export function signKey(privateKey, payload) {
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  const sig = crypto.sign(null, Buffer.concat([SIGN_CONTEXT, bytes]), privateKey);
  return `${KEY_PREFIX}-${b32encode(Buffer.concat([bytes, sig]))}`;
}

function issue(opts) {
  const privateKey = loadPrivateKey(opts);
  const plan = opts.plan && opts.plan !== true ? opts.plan : "pro";
  if (plan !== "pro" && plan !== "legacy") fail("--plan 은 pro 또는 legacy");
  const issued = opts.issued && opts.issued !== true ? opts.issued : today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(issued)) fail("--issued 는 YYYY-MM-DD");
  const payload = {
    schema: KEY_SCHEMA,
    product: PRODUCT,
    plan,
    ref: referenceFor(opts),
    issued,
    max_major: Number(opts["max-major"] && opts["max-major"] !== true ? opts["max-major"] : 1),
    seats: Number(opts.seats && opts.seats !== true ? opts.seats : 3),
  };
  if (!Number.isInteger(payload.max_major) || payload.max_major < 0) fail("--max-major 는 0 이상 정수");
  if (!Number.isInteger(payload.seats) || payload.seats < 1 || payload.seats > 99) fail("--seats 는 1~99");
  const key = signKey(privateKey, payload);
  console.error(JSON.stringify(payload));
  console.log(key);
}

function embeddedPublicHex() {
  const src = fs.readFileSync(path.join(REPO_ROOT, "src-tauri", "src", "license.rs"), "utf8");
  const m = src.match(/const PUBLIC_KEY_HEX: &str = "([0-9a-f]{64})"/);
  if (!m) fail("license.rs 에서 PUBLIC_KEY_HEX 를 찾지 못했습니다");
  return m[1];
}

function verify(opts) {
  const text = opts._[1];
  if (!text) fail("verify <키>");
  const hex = opts.pub && opts.pub !== true ? opts.pub : embeddedPublicHex();
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(hex, "hex")]);
  const pub = crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
  const body = text.replace(/[\s-]/g, "").toUpperCase();
  if (!body.startsWith(KEY_PREFIX)) fail("GSM1 키가 아닙니다");
  let raw;
  try {
    raw = b32decode(body.slice(KEY_PREFIX.length));
  } catch (e) {
    fail(e.message);
  }
  if (raw.length <= 64 || raw.length > 1024) fail("키 길이가 올바르지 않습니다");
  const payload = raw.subarray(0, raw.length - 64);
  const sig = raw.subarray(raw.length - 64);
  const ok = crypto.verify(null, Buffer.concat([SIGN_CONTEXT, payload]), pub, sig);
  console.log(ok ? "서명 유효" : "서명 무효");
  console.log(payload.toString("utf8"));
  if (!ok) process.exit(2);
  // 서명이 맞아도 앱이 거부할 payload면 실패로 본다(앱 검증과 같은 규칙).
  let parsed = null;
  try {
    parsed = JSON.parse(payload.toString("utf8"));
  } catch {}
  const problems = payloadProblems(parsed);
  if (problems.length) {
    console.log("payload 무효: " + problems.join(", "));
    process.exit(3);
  }
  console.log("payload 유효");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts._[0];
  if (cmd === "keygen") keygen(opts);
  else if (cmd === "issue") issue(opts);
  else if (cmd === "verify") verify(opts);
  else {
    console.log("usage: license.mjs keygen --out <dir> | issue --key <pem> (--order <id>|--email <addr>) [--plan pro|legacy] [--issued YYYY-MM-DD] [--max-major 1] [--seats 3] | verify <key> [--pub <hex>]");
    process.exit(cmd ? 1 : 0);
  }
}
