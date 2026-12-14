import { expect, test } from "vitest"
import { DesktopError } from "../ipc"
import { type ReadProof, RememberedReads, shareable } from "./disclosure"

function denied(path: string, text = "") {
  expect(() => shareable(path, text)).toThrow(new DesktopError("denied"))
}

test("R05-AC2 본문이 비어도 인증 자료·도구 설정·Git 실행 경로를 공개하지 않는다", () => {
  for (const path of [
    ".env",
    "tmp/.ENV.local.bak",
    "dev.env",
    ".envrc",
    "설정/．ｅｎｖ",
    "sub/.sSh/config",
    ".aws/config",
    ".config/gh/hosts.yml",
    "a/.kube/config",
    ".netrc",
    ".npmrc",
    "a/id_ed25519",
    "cert/server.Key",
    "p/client.pem.old",
    "test.p12",
    "service-account.json",
    "db/credentials.production.json",
    "secrets/가.txt",
    "backup/client_secret.json",
    "auth.json",
    "cookies.txt",
    "tokens.yaml",
    "sub/.Ｏｍｐ/config.yml",
    ".pi/extensions/a.ts",
    ".config/omp/settings.json",
    ".omp-desktop/tmp",
    ".claude/settings.json",
    "rules/AGENTS.md",
    "skills/skill.md",
    ".mcp.json",
    ".git",
    "sub/.GiT/hooks/pre-commit",
    "sub\\.GiT\\hooks\\pre-commit",
    "sub／.git／config",
    ".gitmodules",
    ".gitconfig",
    ".gitattributes",
    ".github/workflows/build.yml",
    ".husky/pre-commit",
  ])
    denied(path)
  expect(shareable("src/token-count.ts", "")).toBeUndefined()
  expect(shareable("한글/공개 문서.md", "첫째\r\n\t둘째𠀀")).toBeUndefined()
})

test("R05-AC2 읽은 본문에도 변경 입력과 같은 UTF-8 한도와 표시 제한을 적용한다", () => {
  const full = `${"한".repeat(349525)}a`
  expect(shareable("글.txt", full)).toBeUndefined()
  denied("글.txt", `${full}a`)
  for (const control of [
    "\u0000",
    "\u001b",
    "\u0085",
    "\u200b",
    "\u202e",
    "\u2028",
    "\ud800",
    "\ufeff",
  ]) {
    denied(`보${control}기.md`)
    denied("보기.md", `가${control}나`)
  }
  for (const path of [
    "",
    "/file",
    "a/../b",
    "a//b",
    "a/",
    "a /b",
    "a/b.",
    "a/ＣＯＮ.txt",
    "a／b",
    "a∕b",
    "a⁄b",
    "a︙b.",
    "a:stream",
    "a%2fb",
    "%2eenv",
    "a".repeat(256),
    `${"a/".repeat(512)}b`,
  ])
    denied(path)
})

test("R05-AC2 설정값·헤더·주석에 남은 인증값을 차단하되 사용법과 참조는 구분한다", () => {
  const value = ["자료", "가"].join("-")
  for (const prefix of [
    "export OPENAI_API_KEY=",
    "AWS_SECRET_ACCESS_KEY = ",
    "AWS_ACCESS_KEY_ID=",
    "const apiKey = '",
    "X-API-Key: ",
    "CLIENT_SECRET=",
    "let refreshToken := `",
    "token = ",
    "GITHUB_TOKEN=",
    '"access_token":\n "',
    '{"private_key":"',
    "key=",
    "password = ",
    "userPassphrase: ",
    "# db_password=",
    "credentials: ",
    "비밀번호: ",
    "Authorization: Basic ",
    "proxy-authorization: ",
    "Cookie: session=",
    "Set-Cookie: id=",
    "?access_token=",
    "https://registry.invalid/:_authToken=",
    "ＡＰＩ＿ＫＥＹ＝",
  ])
    denied("src/index.ts", prefix + value)
  for (const text of [
    "const tokenCount = 100; const max_tokens = 50",
    "token: string; const token = process.env.SERVICE_TOKEN",
    "if (token === other) return tokens.map(token => token.value)",
    "# API key and password instructions\n// password: <password>\n# API_KEY=\n",
    `export API_KEY="\${MY_KEY}"`,
    "API_KEY=your-api-key-here",
    'const apiKey = ""',
    "Authorization: Bearer <token>",
    "# token: [REDACTED]",
    "한글 토큰 수: 10",
  ])
    expect(shareable("README.md", text)).toBeUndefined()
})

test("R05-AC2 파일 이름과 본문의 키 형식, 사용자 정보가 있는 URI와 숨긴 구분자를 차단한다", () => {
  const part = "xy".repeat(6)
  for (const prefix of [
    "ghp_",
    "github_pat_",
    "sk-",
    "sk-ant-",
    "glpat-",
    "xoxb-",
    "AKIA",
    "AIza",
  ]) {
    denied("memo.txt", prefix + part)
    denied(`tmp/${prefix}${part}.txt`)
  }
  for (const text of [
    `Bearer ${part}`,
    `-----BEGIN ${"OPENSSH PRIVATE"} KEY-----`,
    `-----BEGIN ${"ENCRYPTED PRIVATE"} KEY-----`,
    "postgres://name:info@host.invalid/db",
    "//name@host.invalid/path",
    "https://name%40host.invalid",
    "https%3A%2F%2Fname%3Ainfo%40host.invalid",
    String.raw`https:\/\/name@host.invalid`,
    "a=https:∕∕name＠host.invalid",
    "a=ftp://name@host.invalid",
    "token%3dsample",
    "api%5Fkey%3Asample",
    "aPI_key&#x3D;sample",
    "password&#61;sample",
    "token&colon;sample",
    String.raw`{"api\u005fkey": "한글"}`,
    String.raw`token\x3dsample`,
    String.raw`token\u003dsample`,
    "ＰＡＳＳＷＯＲＤ∶sample",
    "authorization꞉sample",
    "TOKEN﹦sample",
    "access_token＝sample",
    "api\u200bkey: sample",
    `token=${" ".repeat(20000)}sample`,
  ])
    denied("README.md", text)
  expect(
    shareable("README.md", "https://host.invalid/a@b?q=x%20y\n// @see docs\n# private key format"),
  ).toBeUndefined()
})

test("R05-AC2 별칭·인코딩과 백업본으로도 사용자 자료와 실행 설정을 공개하지 않는다", () => {
  for (const path of [
    ".env.production~",
    "id_rsa~",
    "_netrc",
    "keys.json",
    ".htpasswd",
    "cert/private.asc",
    "backup/desktop.sqlite-wal",
    "GIT~1/hooks/post-checkout",
    "&#46;env",
    "％２ｅenv",
    "config/.git∕hooks/post-checkout",
  ])
    denied(path)
  for (const text of [
    'password = """합성"""',
    String.raw`token\u{3d}합성`,
    "api_key%EF%BC%9D합성",
    String.raw`api\u200bkey=합성`,
    "token%e2%80%8b=합성",
    "cookie&#x200B;: 합성",
    'JSON: {\\"password\\":\\"합성\\"}',
    "api_key≔합성",
    "api_key⩵합성",
    "session_id=합성",
    "pwd: 합성",
    "database_url: postgres://name@host.invalid",
    `eyJ${"x".repeat(10)}.eyJ${"y".repeat(10)}.${"z".repeat(12)}`,
  ])
    denied("notes.md", text)
  expect(
    shareable("README.md", "API_KEY= # 예시\n// token count: 20\nTOKEN=***\nTOKEN=...\n"),
  ).toBeUndefined()
})

test("R05-AC2 설명용 표식 뒤의 다른 대입과 정규화가 과도한 문자열을 구분한다", () => {
  const guide =
    "# TOKEN=placeholder\nAuthorization: Bearer YOUR_TOKEN_HERE\nAPI_KEY: // example\npassword=REPLACE_ME"
  expect(shareable("README.md", guide)).toBeUndefined()
  denied("README.md", `${guide}\nTOKEN = 합성`)
  denied("README.md", `a${"\u0300\u0316".repeat(64)}`)
  expect(shareable("README.md", "eyJ-".repeat(1024))).toBeUndefined()
})

test("R05-AC2·4 읽기 기억은 원래 파일 한 건에만 남고 정체나 내용이 바뀌면 되살아나지 않는다", () => {
  const proof: ReadProof = { path: "글/가.txt", parentId: "p", fileId: "a", hash: "01".repeat(32) }
  const sibling = { ...proof, path: "글/나.txt" }
  const reads = new RememberedReads()
  expect(reads.allows(proof)).toBe(false)
  const original = { ...proof }
  reads.remember(original)
  original.hash = "02".repeat(32)
  expect(reads.allows(proof)).toBe(true)
  expect(reads.allows(sibling)).toBe(false)
  expect(reads.allows({ ...proof, path: "글" })).toBe(false)
  expect(new RememberedReads().allows(proof)).toBe(false)
  reads.remember(sibling)
  for (const changed of [{ parentId: "q" }, { fileId: "b" }, { hash: original.hash }]) {
    reads.remember(proof)
    expect(reads.allows({ ...proof, ...changed })).toBe(false)
    expect(reads.allows(proof)).toBe(false)
    expect(reads.allows(sibling)).toBe(true)
  }
  reads.remember(proof)
  reads.clear()
  expect(reads.allows(sibling)).toBe(false)
  expect(reads.allows(proof)).toBe(false)
})
