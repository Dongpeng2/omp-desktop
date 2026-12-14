import { generateKeyPairSync, sign } from "node:crypto"
import { expect, test } from "vitest"
import { DesktopError } from "../ipc"
import { candidate, verifiedManifest } from "./releases"

function row(id: number, version: string) {
  const assets = ["Installed", "Portable"].flatMap((target, index) => {
    const name = `OMP-Desktop-${version}-${target}-x64.exe`
    const assetId = id * 10 + index * 2
    return [
      { id: assetId, state: "uploaded", name, size: 12345, url: "https://invalid.example" },
      { id: assetId + 1, state: "uploaded", name: `${name}.sig.json`, size: 850 },
    ]
  })
  return {
    id,
    tag_name: `v${version}`,
    prerelease: version.includes("-beta."),
    draft: false,
    body: "변경 사항 <b>1</b>",
    assets,
  }
}

test("R17-AC2 채널과 실행본 기준으로 순서와 무관하게 가장 높은 새 버전만 제안한다", () => {
  const rows = [row(3, "1.10.0-beta.10"), row(1, "1.9.1"), row(2, "1.10.0-beta.2"), row(4, "1.9.0")]
  expect(candidate(rows, "v1.9.0", "beta", "Portable")).toStrictEqual({
    id: 3,
    version: "1.10.0-beta.10",
    channel: "beta",
    target: "Portable",
    notes: "변경 사항 <b>1</b>",
    binary: { id: 32, name: "OMP-Desktop-1.10.0-beta.10-Portable-x64.exe", size: 12345 },
    signature: { id: 33, name: "OMP-Desktop-1.10.0-beta.10-Portable-x64.exe.sig.json", size: 850 },
  })
  expect(candidate(rows, "1.9.0", "stable", "Installed")).toMatchObject({
    version: "1.9.1",
    channel: "stable",
    binary: { id: 10 },
  })
  expect(candidate(rows, "1.9.1", "stable", "Installed")).toBeUndefined()
  expect(candidate(rows, "1.10.0-beta.10", "beta", "Installed")).toBeUndefined()
  rows.push(row(5, "1.10.0"))
  expect(candidate(rows, "1.10.0-beta.10", "beta", "Portable")).toMatchObject({
    version: "1.10.0",
    channel: "stable",
  })
  expect(candidate(rows, "1.10.0", "beta", "Portable")).toBeUndefined()
})

test("R17-AC2 초안·타 태그·이미 설치한 버전은 후보가 아니며 정확한 숫자만 비교한다", () => {
  const others = [
    { draft: true },
    { draft: false, tag_name: "v1.0.0" },
    ...[
      "2.0.0",
      "vv2.0.0",
      "v2.0.0-rc.1",
      "v2.0.0+build",
      "v02.0.0",
      "v2.00.0",
      "v2.0.00",
      "v2.0.0-beta.01",
      "v2.0.0-beta",
      "v2.0.0\n",
      "v9007199254740992.0.0",
      "v2.0.0-beta.9007199254740992",
    ].map((tag_name) => ({ draft: false, tag_name })),
  ]
  expect(candidate(others, "1.0.0", "beta", "Installed")).toBeUndefined()
  const beta = row(8, "2.0.0-beta.0")
  expect(candidate([...others, beta], "1.0.0", "beta", "Installed")?.id).toBe(8)
  for (const current of ["", "1.0", "2.0.0-alpha.0", "1.00.0", "v9007199254740992.0.0"]) {
    expect(() => candidate([beta], current, "beta", "Portable")).toThrow(/^unsupported$/)
  }
})

test("R17-AC2 유효 후보의 중복·식별 불가·태그와 시험판 표시 불일치를 거부한다", () => {
  const first = row(1, "2.0.0")
  for (const bad of [
    null,
    { ...first, id: 2 },
    row(1, "3.0.0"),
    { ...row(2, "3.0.0"), id: 0 },
    { ...row(2, "3.0.0"), id: 2 ** 53 },
    { ...row(2, "3.0.0"), prerelease: true },
    { ...row(2, "3.0.0-beta.1"), prerelease: false },
    { ...row(2, "3.0.0"), draft: undefined },
  ]) {
    expect(() => candidate([first, bad], "1.0.0", "beta", "Installed")).toThrow(/^unsupported$/)
  }
})

test("R17-AC2 최신판의 자산·변경 내역이 모호하거나 잘못되면 낮은 버전으로 대체하지 않는다", () => {
  const latest = row(2, "2.0.0")
  const binary = latest.assets[0]
  const signature = latest.assets[1]
  if (!binary || !signature) throw new Error("missing assets")
  const select = (changes: object) =>
    candidate([row(1, "1.0.1"), { ...latest, ...changes }], "1.0.0", "stable", "Installed")
  for (const assets of [
    [],
    [binary],
    [signature],
    [binary, signature, { ...binary, id: 50 }],
    [binary, signature, { ...signature, id: 51, state: "starter" }],
    [binary, { ...signature, id: binary.id }],
    [binary, signature, { ...binary, name: "other.exe" }],
    [binary, { ...signature, state: "starter" }],
    [{ ...binary, name: `dir/${binary.name}` }, signature],
    [{ ...binary, id: 0 }, signature],
    [binary, { ...signature, id: 2 ** 53 }],
    [{ ...binary, size: 2.5 }, signature],
    [{ ...binary, size: 0 }, signature],
    [binary, { ...signature, size: 0 }],
    [{ ...binary, size: 2 ** 30 + 1 }, signature],
    [binary, { ...signature, size: 16_385 }],
  ]) {
    expect(() => select({ assets })).toThrow(/^unsupported$/)
  }
  for (const body of [false, "가".repeat(65_537)]) {
    expect(() => select({ body })).toThrow(/^unsupported$/)
  }
  const assets = [
    { ...binary, size: 2 ** 30 },
    { ...signature, size: 16_384 },
  ]
  expect(select({ assets, body: null })?.notes).toBe("")
  expect(select({ body: undefined })?.notes).toBe("")
  expect(select({ body: "가".repeat(65_536) })?.notes).toHaveLength(65_536)
})

const signing = generateKeyPairSync("ed25519")
const key = signing.publicKey.export({ type: "spki", format: "pem" }).toString()
const hashes = { sha256: "a0".repeat(32), inventorySha256: "b1".repeat(32) }
const payload = {
  schemaVersion: 1,
  repositoryId: 1495813601,
  version: "2.0.0",
  channel: "stable",
  target: "Installed",
  platform: "win32-x64",
  name: "OMP-Desktop-2.0.0-Installed-x64.exe",
  size: 12345,
  ...hashes,
}

function signed(text: string, privateKey = signing.privateKey) {
  const bytes = Buffer.from(text)
  return {
    payload: bytes.toString("base64"),
    signature: sign(null, bytes, privateKey).toString("base64"),
  }
}

function verify(text: string, publicKey = key) {
  const envelope = Buffer.from(text)
  const release = candidate([row(1, "2.0.0")], "1.0.0", "beta", "Installed")
  if (!release) throw new Error("missing release")
  release.signature.size = envelope.byteLength
  return verifiedManifest(envelope, publicKey, release)
}

test("R17-AC3 Beta 선택으로 받은 정식판도 고정한 Ed25519 공개키와 정식 서명으로만 검증한다", () => {
  const original = JSON.stringify(payload)
  const envelope = signed(original)
  const text = JSON.stringify(envelope)
  expect(verify(text)).toStrictEqual(hashes)
  expect(verify(text, key.replaceAll("\n", "\r\n"))).toStrictEqual(hashes)
  const other = generateKeyPairSync("ed25519")
  const ed448 = generateKeyPairSync("ed448")
  for (const publicKey of [
    "",
    "invalid",
    key + key,
    other.publicKey.export({ type: "spki", format: "pem" }).toString(),
    signing.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  ]) {
    expect(() => verify(text, publicKey)).toThrow(new DesktopError("unsupported"))
  }
  expect(() =>
    verify(
      JSON.stringify(signed(original, ed448.privateKey)),
      ed448.publicKey.export({ type: "spki", format: "pem" }).toString(),
    ),
  ).toThrow(/^unsupported$/)
  const changed = signed(original.replace(hashes.sha256, "c".repeat(64)))
  expect(() => verify(JSON.stringify({ ...envelope, signature: changed.signature }))).toThrow(
    /^unsupported$/,
  )
})

test("R17-AC3 서명된 모든 필드가 선택한 배포판과 일치해야 하며 해시 둘 다 필수다", () => {
  for (const change of [
    { schemaVersion: 2 },
    { repositoryId: 1495813602 },
    { platform: "win32-arm64" },
    { version: "2.1.0" },
    { channel: "beta" },
    { target: "Portable" },
    { name: "other.exe" },
    { size: 12346 },
    { sha256: "A".repeat(64) },
    { inventorySha256: "b".repeat(63) },
    { sha256: undefined },
    { inventorySha256: undefined },
    { url: "https://invalid.example" },
  ]) {
    const envelope = signed(JSON.stringify({ ...payload, ...change }))
    expect(() => verify(JSON.stringify(envelope))).toThrow(/^unsupported$/)
  }
  const version = "2.0.0-beta.1"
  const release = candidate([row(1, version)], "1.9.0", "beta", "Portable")
  if (!release) throw new Error("missing beta")
  const beta = {
    ...payload,
    version,
    channel: "beta",
    target: "Portable",
    name: "OMP-Desktop-2.0.0-beta.1-Portable-x64.exe",
  }
  const text = JSON.stringify(signed(JSON.stringify(beta)))
  const bytes = new TextEncoder().encode(`!${text}!`).subarray(1, -1)
  release.signature.size = bytes.byteLength
  expect(verifiedManifest(bytes, key, release)).toEqual(hashes)
  release.signature.size++
  expect(() => verifiedManifest(bytes, key, release)).toThrow(/^unsupported$/)
})

test("R17-AC3 서명이 유효해도 서명 목록과 본문의 비표준 바이트·중복 필드를 거부한다", () => {
  const original = JSON.stringify(payload)
  const envelope = signed(original)
  const text = JSON.stringify(envelope)
  for (const malformed of [
    "not-json",
    "{}",
    `\ufeff${text}`,
    `${text}\n`,
    text.replace("{", '{"payload":"",'),
    JSON.stringify({ signature: envelope.signature, payload: envelope.payload }),
    JSON.stringify({ ...envelope, extra: true }),
    JSON.stringify({ ...envelope, payload: ` ${envelope.payload}` }),
    JSON.stringify({ ...envelope, signature: envelope.signature.slice(0, -2) }),
    JSON.stringify({ ...envelope, signature: `${envelope.signature}=` }),
  ]) {
    expect(() => verify(malformed)).toThrow(/^unsupported$/)
  }
  for (const malformed of [
    "not-json",
    ` ${original}`,
    `${original}\n`,
    original.replace("{", '{"size":1,'),
    original.replace("12345", "12345.0"),
    original.replace("stable", "\\u0073table"),
    JSON.stringify(Object.fromEntries(Object.entries(payload).reverse())),
  ]) {
    expect(() => verify(JSON.stringify(signed(malformed)))).toThrow(/^unsupported$/)
  }
})
