import { unescape as decodePercent } from "node:querystring"
import { DesktopError } from "../ipc"
import { hostInput } from "./registry"

function privatePath(path: string) {
  const name = path.toLowerCase()
  if (/%[0-9a-f]{2}|&#|&(?:period|sol|bsol|lowbar);/.test(name)) return true
  if (
    /(?:^|\/)(?:\.config\/(?:omp|gh|git|gcloud)|\.github\/(?:workflows|actions))(?:\/|$)/.test(name)
  )
    return true
  return name
    .split("/")
    .some(
      (part) =>
        /^(?:\.(?:git|gitconfig|gitmodules|gitattributes|githooks|husky|omp|pi|claude|agents|codex|cursor|vscode|mcp|direnv|envrc)|(?:agents|claude|skill)\.md)(?:[.-]|$)/.test(
          part,
        ) ||
        /^(?:git~\d+|_netrc|desktop\.sqlite|\.htpasswd|\.(?:ssh|aws|azure|kube|docker|gnupg|netrc|npmrc|yarnrc|pypirc|pgpass|git-credentials))(?:[.~_-]|$)/.test(
          part,
        ) ||
        /(?:^|[._ -])(?:env|credentials?|secrets?|passw(?:or)?ds?|private|private[ _-]?key|api[ _-]?key|service[ _-]?account|id_(?:rsa|dsa|ecdsa|ed25519)|keystore|pem|pfx|p12|ppk|key|jks|kdbx)(?:[. ~_-]|$)/.test(
          part,
        ) ||
        /(?:^|[._ -])(?:auth|cookies?|keys|tokens?)(?:$|\.(?:json|ya?ml|txt|db|sqlite|ini|conf)(?:\.|$))/.test(
          part,
        ),
    )
}

function assignedSecret(text: string) {
  const field =
    /(?:passw(?:or)?d|passphrase|passcode|\bpwd|credentials?|secret|token|authorization|cookies?|session[._ -]?id|\bauth|\bkey|(?:api|access|private|secret|signing|session|account)[._ -]?key(?:[._ -]?id)?|비밀번호|암호|인증번호|개인키|비밀키|api키|토큰)["'`]?\s*(?::=?\s*|=(?![=>])[ \t]*)|\bbearer\s+(?=[\w-]{12})/gi
  // 값의 시작에서만 빈 입력·예시·환경 참조를 구분한다. 주석 안의 실제 값도 검사한다.
  const example =
    /(?:$|[\r\n]|# |\/\/ |(["'`])\1(?=$|[\s,;)}\]])|(["'`]?)(?:(?:bearer|basic)[ \t]+)?(?:<[\w .-]{1,64}>|\[redacted\]|redacted|placeholder|replace[_ -]?me|your[_ -](?:api[_ -]?)?(?:key|token|password|secret)(?:[_ -]here)?|\*{3,}|x{4,}|\.{3}|null|undefined|string|\$\{[\w.]+\}|\$\w+|process\.env\.\w+)\2(?=$|[\s,;)}\]]))/iy
  while (field.test(text)) {
    example.lastIndex = field.lastIndex
    if (!example.test(text)) return true
  }
  return false
}

function privateText(text: string) {
  return (
    /(?:^|[^a-z0-9])(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|akia|asia|aiza)[\w-]{12}/i.test(
      text,
    ) ||
    /(?:^|[^\w-])eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8}/.test(text) ||
    /-----BEGIN [a-z0-9 -]{0,40}PRIVATE KEY\b/i.test(text) ||
    /\/\/[^\s\\/?#]*@/.test(text) ||
    assignedSecret(text)
  )
}

function normalizedText(text: string) {
  // 정규화 전 한 번에 재정렬할 결합 문자 수를 제한한다.
  if (/\p{M}{64}/u.test(text)) throw new DesktopError("denied")
  return text.replace(/[⩵⩶]/g, "=").normalize("NFKC")
}

// 원본은 고치지 않고, 흔한 이스케이프와 유사 구분자를 해석한 표기도 검사한다.
function disguised(text: string) {
  if (!/[\\%&∶꞉ː∕⁄⧸≔]/.test(text)) return false
  const decoded = text
    .replace(/(?:%[\da-f]{2})+/gi, decodePercent)
    .replace(
      /\\x([\da-f]{2})|\\u([\da-f]{4})|\\u\{([\da-f]{1,4})\}|&#x([\da-f]{1,4});|&#(\d{1,5});/gi,
      (_, byte, unit, code, hex, decimal) =>
        String.fromCharCode(decimal ?? Number.parseInt(byte ?? unit ?? code ?? hex, 16)),
    )
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/\\(["'`])/g, "$1")
    .replace(/&colon;|[∶꞉ː≔]/gi, ":")
    .replace(/&equals;/gi, "=")
    .replace(/&commat;/gi, "@")
    .replace(/&lowbar;/gi, "_")
    .replace(/&sol;|\\\/|[∕⁄⧸]/gi, "/")
  return decoded !== text && privateText(normalizedText(decoded))
}

export function shareable(path: string, text: string): void {
  if (path.length > 1024 || /[／∕⁄⧸⧵∖]/.test(path)) throw new DesktopError("denied")
  const name = path.normalize("NFKC")
  // 읽은 원문도 변경 도구의 경로·크기·문자 제한을 통과해야 한다.
  if (
    !hostInput.safeParse({ toolName: "desk_change", args: { path: name, before: null, text } })
      .success ||
    path.split("/").some((part) => part.length > 255) ||
    privatePath(name) ||
    privateText(name)
  )
    throw new DesktopError("denied")
  const normalized = normalizedText(text)
  if (privateText(normalized) || disguised(normalized)) throw new DesktopError("denied")
}

export type ReadProof = { path: string; parentId: string; fileId: string; hash: string }

// 한 권한 세대 안에서 명시적으로 기억한 정규 파일만 대조한다.
export class RememberedReads {
  private readonly files = new Map<string, ReadProof>()
  get any() {
    return this.files.size > 0
  }

  remember(proof: ReadProof): void {
    this.files.set(proof.path, { ...proof })
  }

  allows({ path, parentId, fileId, hash }: ReadProof): boolean {
    const saved = this.files.get(path)
    if (!saved) return false
    if (saved.parentId === parentId && saved.fileId === fileId && saved.hash === hash) return true
    this.files.delete(path)
    return false
  }

  clear(): void {
    this.files.clear()
  }
}
