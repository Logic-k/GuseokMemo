// tools/license 발급 도구 테스트 — node --test tools/license/license.test.mjs
// 개인 키 경로 가드(이 저장소·다른 git 저장소 루트/하위·바깥), keygen/issue/verify 왕복,
// 이메일 해시, 앱(license.rs)과의 형식 일치를 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CliError,
  assertOutsideRepo,
  keygen,
  loadPrivateKey,
  issueKey,
  signKey,
  verifyKeyText,
  referenceFor,
  payloadProblems,
} from "./license.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function gitRepo() {
  const d = tmp("guseok-lic-git-");
  execFileSync("git", ["init", "-q", d]);
  return d;
}

const refuses = (fn) => assert.throws(fn, (e) => e instanceof CliError);

test("개인 키 경로: 이 저장소 안은 거부", () => {
  refuses(() => assertOutsideRepo(path.join(REPO_ROOT, "tools", "license", "keys", "k.pem")));
  refuses(() => assertOutsideRepo(REPO_ROOT));
  refuses(() => keygen({ out: path.join(REPO_ROOT, "tools", "license", "keys") }));
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, "tools", "license", "keys")));
});

test("개인 키 경로: 다른 git 저장소의 루트·하위·아직 없는 하위도 거부", () => {
  const repo = gitRepo();
  try {
    refuses(() => assertOutsideRepo(repo));
    refuses(() => assertOutsideRepo(path.join(repo, "k.pem")));
    refuses(() => assertOutsideRepo(path.join(repo, "a", "b", "k.pem")));
    // 리뷰 지적: --out 이 다른 저장소 루트 자체여도 키를 쓰지 않는다.
    refuses(() => keygen({ out: repo }));
    assert.ok(!fs.existsSync(path.join(repo, "guseok-license-private.pem")));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("개인 키 경로: 바깥 폴더는 허용, 없는 드라이브 루트는 거부(무한 루프 없음)", () => {
  const out = tmp("guseok-lic-out-");
  try {
    assert.equal(typeof assertOutsideRepo(path.join(out, "new", "k.pem")), "string");
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
  if (process.platform === "win32") {
    const free = "QRSTUVWXYZ".split("").find((l) => !fs.existsSync(l + ":\\"));
    if (free) refuses(() => assertOutsideRepo(`${free}:\\nope\\k.pem`));
  }
});

test("keygen → issue → verify 왕복, 덮어쓰기 거부", () => {
  const out = tmp("guseok-lic-kg-");
  try {
    const { keyPath, hex } = keygen({ out });
    assert.match(hex, /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(keyPath));
    refuses(() => keygen({ out }));

    const pk = loadPrivateKey({ key: keyPath });
    const { key, payload } = issueKey(pk, { order: "LS-100123", issued: "2026-11-30" });
    assert.equal(payload.ref, "o:LS-100123");
    assert.equal(payload.seats, 3);
    assert.equal(payload.max_major, 1);
    const r = verifyKeyText(key, hex);
    assert.ok(r.sigOk);
    assert.deepEqual(r.problems, []);
    // 붙여넣기 관용(소문자·줄바꿈·하이픈)
    assert.ok(verifyKeyText(key.toLowerCase().replace(/(.{40})/g, "$1\n"), hex).sigOk);

    // 다른 키쌍 공개 키로는 무효
    const other = keygen({ out: path.join(out, "other") });
    assert.equal(verifyKeyText(key, other.hex).sigOk, false);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("이메일은 평문 대신 소문자 정규화 sha256만 담긴다", () => {
  const ref = referenceFor({ email: "  Buyer@Example.COM " });
  const want = crypto.createHash("sha256").update("buyer@example.com").digest("hex");
  assert.equal(ref, "e:" + want);
  assert.ok(!ref.includes("@"));
  refuses(() => referenceFor({ email: "not-an-email" }));
  refuses(() => referenceFor({ order: "A", email: "a@b.c" }));
  refuses(() => referenceFor({ order: "bad id!" }));
  refuses(() => referenceFor({}));
});

test("verify는 변조·비정규 base32·앱이 거부할 payload를 잡는다", () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  const hex = der.subarray(der.length - 32).toString("hex");
  const good = { schema: 1, product: "guseok-memo", plan: "pro", ref: "o:A1", issued: "2026-11-30", max_major: 1, seats: 3 };

  // 꼬리 비트가 생기는 키를 골라 마지막 문자만 바꾼다(같은 바이트의 다른 표기).
  const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let key = null;
  for (let n = 1; n < 9 && !key; n++) {
    const k = signKey(privateKey, { ...good, ref: "o:" + "A".repeat(n) });
    if ((k.length - 5) % 8 !== 0) key = k;
  }
  const alt = key.slice(0, -1) + B32[B32.indexOf(key.at(-1)) ^ 1];
  refuses(() => verifyKeyText(alt, hex));

  // 서명 1비트 변조
  const tampered = key.slice(0, 20) + (key[20] === "A" ? "B" : "A") + key.slice(21);
  const t = (() => {
    try {
      return verifyKeyText(tampered, hex);
    } catch {
      return { sigOk: false };
    }
  })();
  assert.equal(t.sigOk, false);

  // 서명은 맞지만 앱 규칙 위반(이메일 평문 ref)
  const bad = verifyKeyText(signKey(privateKey, { ...good, ref: "e:a@b.c" }), hex);
  assert.ok(bad.sigOk);
  assert.ok(bad.problems.some((p) => p.includes("이메일")));
  assert.deepEqual(payloadProblems(good), []);
  assert.ok(payloadProblems({ ...good, schema: 2 }).length > 0);
});

test("도구 서명 결과가 앱 테스트 고정 키(license.rs NODE_ISSUED_KEY)와 같다", () => {
  // license.rs 테스트의 signer(7) = seed [7;32]. Ed25519는 결정적이라 같은 payload면 같은 키가 나온다.
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 7)]);
  const sk = crypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const ref = "e:" + crypto.createHash("sha256").update("buyer@example.com").digest("hex");
  const key = signKey(sk, { schema: 1, product: "guseok-memo", plan: "pro", ref, issued: "2026-11-29", max_major: 1, seats: 3 });
  const rs = fs.readFileSync(path.join(REPO_ROOT, "src-tauri", "src", "license.rs"), "utf8");
  const fixture = rs.match(/const NODE_ISSUED_KEY: &str = "(GSM1-[A-Z2-7]+)"/)[1];
  assert.equal(key, fixture);
});
