import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import { download, identify, readSignature, releaseRows } from "./github"

const api = "https://api.github.com"
const repo = `${api}/repos/Dongpeng2/omp-desktop`
const gh = { source: "gh", token: "synthetic-marker" } as const
const token = { source: "token", token: `github_pat_${"X".repeat(30)}` } as const
const signal = new AbortController().signal
const user = { id: 123, login: "release-reader" }
const owner = { id: 456, login: "Dongpeng2" }
const project = {
  id: 1495813601,
  owner,
  name: "omp-desktop",
  full_name: "Dongpeng2/omp-desktop",
  private: true,
  permissions: { pull: true },
}

function transport(...responses: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const next = responses.shift()
    if (!next) throw new Error("unexpected request")
    return next
  })
  vi.stubGlobal("fetch", fetch)
  return fetch
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

test("R17-AC1 새 로그인에서 다른 인증 방식과 공백·제어문자를 전송 전에 거부한다", async () => {
  const fetch = transport()
  for (const value of [
    `ghp_${"X".repeat(36)}`,
    `${token.token}\n`,
    `${token.token} `,
    "github_pat_short",
  ]) {
    await expect(identify({ source: "token", token: value }, signal)).rejects.toMatchObject({
      code: "invalid",
    })
  }
  expect(fetch).not.toHaveBeenCalled()
})

test("R17-AC1 지정한 CLI 계정으로 고정된 비공개 저장소의 읽기 권한만 확인한다", async () => {
  const fetch = transport(
    Response.json({ ...user, name: "private" }, { headers: { "X-OAuth-Scopes": "repo" } }),
    Response.json(project),
  )
  await expect(identify(gh, signal)).resolves.toEqual(user)
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([`${api}/user`, repo])
  for (const [, options] of fetch.mock.calls) {
    const headers = new Headers(options?.headers)
    expect(headers.get("Authorization")).toBe(`Bearer ${gh.token}`)
    expect(headers.get("User-Agent")).toBe("OMP-Desktop")
    expect(headers.get("Accept")).toBe("application/vnd.github+json")
    expect(options?.method ?? "GET").toBe("GET")
    expect(options?.credentials).toBe("omit")
    expect(options?.referrerPolicy).toBe("no-referrer")
    expect(options?.signal).toBeInstanceOf(AbortSignal)
    expect(options?.redirect).not.toBe("follow")
  }
  for (const change of [
    { id: 123 },
    { owner: { ...owner, login: "other" } },
    { owner: { ...owner, id: 0 } },
    { name: "other" },
    { full_name: "other/omp-desktop" },
    { private: false },
    { permissions: {} },
    { permissions: { pull: false } },
    { permissions: { pull: "true" } },
  ]) {
    transport(Response.json(user), Response.json({ ...project, ...change }))
    await expect(identify(gh, signal)).rejects.toMatchObject({ code: "denied" })
  }
})

test("R17-AC1 새 인증은 실제 소유자의 ID·이름이 모두 같고 OAuth 헤더가 없을 때만 허용한다", async () => {
  for (const untrusted of [user, { ...owner, id: 123 }, { ...owner, login: "other" }]) {
    transport(Response.json(untrusted), Response.json(project))
    await expect(identify(token, signal)).rejects.toMatchObject({ code: "denied" })
  }
  for (const [first, second] of [
    [true, false],
    [false, true],
  ]) {
    const scope = { headers: { "X-OAuth-Scopes": "" } }
    transport(Response.json(owner, first ? scope : {}), Response.json(project, second ? scope : {}))
    await expect(identify(token, signal)).rejects.toMatchObject({ code: "denied" })
  }
  const expires = (value: string) => ({
    headers: { "github-authentication-token-expiration": value },
  })
  transport(Response.json(owner), Response.json(project, expires("2099-01-02 12:34:56 UTC")))
  await expect(identify(token, signal)).resolves.toEqual({
    ...owner,
    expiresAt: Date.UTC(2099, 0, 2, 12, 34, 56),
  })
  transport(Response.json(owner, expires("2020-01-01 00:00:00 UTC")), Response.json(project))
  await expect(identify(token, signal)).rejects.toMatchObject({ code: "disconnected" })
  transport(Response.json(owner, expires("2099-02-30 12:34:56 UTC")), Response.json(project))
  await expect(identify(token, signal)).rejects.toMatchObject({ code: "denied" })
})

test("R17-AC1 응답·토큰을 오류에 담지 않고 계정 바꿔치기·인증 실패·권한 부족을 거절한다", async () => {
  for (const invalid of [{ id: 0 }, { id: 2 ** 53 }, { login: ".other" }, { login: "login\n" }]) {
    const fetch = transport(Response.json({ ...user, ...invalid }))
    await expect(identify(gh, signal)).rejects.toMatchObject({ code: "denied" })
    expect(fetch).toHaveBeenCalledTimes(1)
  }
  for (const [status, code] of [
    [401, "disconnected"],
    [403, "denied"],
    [404, "denied"],
    [302, "denied"],
    [500, "io"],
  ] as const) {
    const fetch = transport(
      new Response(gh.token, {
        status,
        headers: { location: "https://objects.githubusercontent.com/private" },
      }),
    )
    await expect(identify(gh, signal)).rejects.toMatchObject({ code, message: code })
    expect(fetch).toHaveBeenCalledTimes(1)
  }
  transport().mockRejectedValueOnce(new Error(`private ${gh.token}`))
  await expect(identify(gh, signal)).rejects.toMatchObject({ code: "io", message: "io" })
})

test("R17-AC2 자동 조회는 Link 주소를 따르지 않고 고정 API에서 모든 페이지의 정보만 가져온다", async () => {
  const first = Array.from({ length: 100 }, (_, id) => ({ id, assets: [{ id: 1234 }] }))
  const second = [{ id: 100 }]
  const fetch = transport(
    Response.json(first, { headers: { link: '<https://example.org/private>; rel="next"' } }),
    Response.json(second, { headers: { link: '<https://example.org/first>; rel="prev"' } }),
  )
  await expect(releaseRows(gh, signal)).resolves.toEqual([...first, ...second])
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    `${repo}/releases?per_page=100&page=1`,
    `${repo}/releases?per_page=100&page=2`,
  ])
  for (const [, options] of fetch.mock.calls) {
    expect(new Headers(options?.headers).get("Accept")).toBe("application/vnd.github+json")
  }
})

test("R17-AC2 불완전한 페이지·응답 상한·형식 오류를 최신으로 판단하지 않는다", async () => {
  for (const row of [{}, Array.from({ length: 101 }, () => ({}))]) {
    transport(Response.json(row))
    await expect(releaseRows(gh, signal)).rejects.toMatchObject({ code: "unsupported" })
  }
  const cancel = vi.fn()
  transport(
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(512 * 1024))
        },
        cancel,
      }),
    ),
  )
  await expect(releaseRows(gh, signal)).rejects.toMatchObject({ code: "unsupported" })
  expect(cancel).toHaveBeenCalledOnce()
  const fetch = transport(
    ...Array.from({ length: 10 }, () =>
      Response.json([{ id: 1 }], { headers: { link: '<https://example.org/>; rel="next"' } }),
    ),
  )
  await expect(releaseRows(gh, signal)).rejects.toMatchObject({ code: "unsupported" })
  expect(fetch).toHaveBeenCalledTimes(10)
})

test("R17-AC2 조회 중 취소와 페이지·전체 제한 시간을 구분하고 다음 페이지를 요청하지 않는다", async () => {
  const controller = new AbortController()
  const fetch = transport(Response.json([]))
  controller.abort(new Error(gh.token))
  await expect(releaseRows(gh, controller.signal)).rejects.toMatchObject({
    code: "cancelled",
    message: "cancelled",
  })
  expect(fetch).not.toHaveBeenCalled()
  for (const timer of [0, 1]) {
    const clocks: AbortController[] = []
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const clock = new AbortController()
      clocks.push(clock)
      return clock.signal
    })
    const fetch = transport().mockImplementationOnce(async () => {
      clocks[timer]?.abort()
      return Response.json([])
    })
    await expect(releaseRows(gh, signal)).rejects.toMatchObject({ code: "timeout" })
    expect(fetch).toHaveBeenCalledTimes(1)
  }
})

const asset = { id: 1234, size: 3 }
const cdn = "release-assets.githubusercontent.com"
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } })

test("R17-AC3 서명 원문만 자산 ID로 받고 승인된 CDN 두 곳에는 인증 정보를 보내지 않는다", async () => {
  for (const host of [cdn, "objects.githubusercontent.com"]) {
    const location = `https://${host}/file?sig=temporary`
    const fetch = transport(redirect(location), new Response(new Uint8Array([255, 0, 128])))
    await expect(readSignature(gh, asset, signal)).resolves.toEqual(new Uint8Array([255, 0, 128]))
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      `${repo}/releases/assets/1234`,
      location,
    ])
    const initial = fetch.mock.calls[0]?.[1]
    expect(initial?.redirect).toBe("manual")
    expect(new Headers(initial?.headers).get("Authorization")).toBe(`Bearer ${gh.token}`)
    expect(new Headers(initial?.headers).get("Accept")).toBe("application/octet-stream")
    const next = fetch.mock.calls[1]?.[1]
    expect(next?.credentials).toBe("omit")
    expect(next?.referrerPolicy).toBe("no-referrer")
    expect(next?.redirect).not.toBe("follow")
    for (const key of ["Authorization", "Cookie", "Referer"])
      expect(new Headers(next?.headers).has(key)).toBe(false)
  }
})

test("R17-AC3 외부·모호한 주소, 인증 정보가 든 주소와 두 번째 이동을 차단한다", async () => {
  for (const location of [
    `http://${cdn}/file`,
    `https://${cdn}:444/file`,
    `https://${cdn}.example.org/file`,
    `https://user@${cdn}/file`,
    `https://@${cdn}/file`,
    `https://${cdn}/file#`,
    `https://${cdn}/file?key=${gh.token}`,
    `https://127.0.0.1/file`,
    `/relative`,
  ]) {
    const fetch = transport(redirect(location))
    await expect(readSignature(gh, asset, signal)).rejects.toMatchObject({ code: "denied" })
    expect(fetch).toHaveBeenCalledTimes(1)
  }
  const fetch = transport(redirect(`https://${cdn}/file`), redirect(`https://${cdn}/other`))
  await expect(readSignature(gh, asset, signal)).rejects.toMatchObject({ code: "denied" })
  expect(fetch).toHaveBeenCalledTimes(2)
})

test("R17-AC3 서명 크기·식별자·헤더 및 실제 수신량을 모두 검사한다", async () => {
  const fetch = transport()
  for (const invalid of [
    { size: 16 * 1024 + 1 },
    { size: 0 },
    { size: 2.5 },
    { id: 0 },
    { id: 2 ** 53 },
  ]) {
    await expect(readSignature(gh, { ...asset, ...invalid }, signal)).rejects.toMatchObject({
      code: "invalid",
    })
  }
  expect(fetch).not.toHaveBeenCalled()
  for (const body of [
    new Response("ab"),
    new Response("abcd"),
    new Response("abc", { headers: { "Content-Length": "2" } }),
  ]) {
    transport(body)
    await expect(readSignature(gh, asset, signal)).rejects.toMatchObject({ code: "conflict" })
  }
  const controller = new AbortController()
  const cancel = vi.fn()
  transport(
    new Response(
      new ReadableStream(
        {
          pull() {
            controller.abort(new Error(gh.token))
          },
          cancel,
        },
        { highWaterMark: 0 },
      ),
    ),
  )
  await expect(readSignature(gh, asset, controller.signal)).rejects.toMatchObject({
    code: "cancelled",
    message: "cancelled",
  })
  expect(cancel).toHaveBeenCalledOnce()
})

const digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"

function staging() {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-updates-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, "candidate.exe")
}

function prepare(path = staging()) {
  writeFileSync(path, "", { flag: "wx" })
  const { dev, ino } = statSync(path, { bigint: true })
  return { path, dev, ino }
}

test("R17-AC3 launcher가 준비한 파일이 바뀌면 첫 바이트도 요청하거나 쓰지 않는다", async () => {
  const fetch = transport(new Response("abc"))
  const file = prepare()
  renameSync(file.path, `${file.path}.ours`)
  writeFileSync(file.path, "")
  await expect(download(gh, asset, digest, file, signal)).rejects.toMatchObject({
    code: "conflict",
  })
  expect(fetch).not.toHaveBeenCalled()
  expect(readFileSync(file.path, "utf8")).toBe("")
})

test("R17-AC3 파일 수신 도중 취소하면 연결을 닫고 남은 바이트를 쓰지 않는다", async () => {
  const path = staging()
  const controller = new AbortController()
  const cancel = vi.fn()
  let sent = false
  transport(
    new Response(
      new ReadableStream(
        {
          pull(stream) {
            if (sent) {
              controller.abort(gh.token)
              return
            }
            stream.enqueue(Buffer.from("a"))
            sent = true
          },
          cancel,
        },
        { highWaterMark: 0 },
      ),
    ),
  )
  await expect(download(gh, asset, digest, prepare(path), controller.signal)).rejects.toMatchObject(
    {
      code: "cancelled",
      message: "cancelled",
    },
  )
  expect(cancel).toHaveBeenCalledOnce()
  expect(readFileSync(path, "utf8")).toBe("a")
})

test("R17-AC3 승인한 크기와 해시의 스트림을 새 파일에만 기록한다", async () => {
  const path = staging()
  const fetch = transport(
    redirect(`https://${cdn}:443/asset`),
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from("a"))
          controller.enqueue(Buffer.from("bc"))
          controller.close()
        },
      }),
    ),
  )
  const file = prepare(path)
  await download(gh, asset, digest, file, signal)
  expect(readFileSync(path, "utf8")).toBe("abc")
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    `${repo}/releases/assets/1234`,
    `https://${cdn}:443/asset`,
  ])
  writeFileSync(path, "unrelated")
  await expect(download(gh, asset, digest, file, signal)).rejects.toMatchObject({
    code: "conflict",
  })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(readFileSync(path, "utf8")).toBe("unrelated")
})

test("R17-AC3 크기·해시·접근·전송 중단 오류를 구분하고 저장 위치나 인증 정보를 노출하지 않는다", async () => {
  const path = staging()
  const missing = { path, dev: 0n, ino: 0n }
  const fetch = transport()
  for (const size of [0, 1024 ** 3 + 1]) {
    await expect(download(gh, { ...asset, size }, digest, missing, signal)).rejects.toMatchObject({
      code: "invalid",
    })
  }
  await expect(download(gh, asset, "invalid", missing, signal)).rejects.toMatchObject({
    code: "invalid",
  })
  await expect(download(gh, asset, digest, missing, AbortSignal.abort())).rejects.toMatchObject({
    code: "cancelled",
  })
  expect(existsSync(path)).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
  const interrupted = new ReadableStream({
    pull(controller) {
      controller.error(new Error(`${gh.token} ${path}`))
    },
  })
  for (const [response, code] of [
    [new Response("ab"), "conflict"],
    [new Response("abcd"), "conflict"],
    [new Response("bad"), "conflict"],
    [new Response(gh.token, { status: 403 }), "denied"],
    [new Response(interrupted), "io"],
  ] as const) {
    transport(response)
    await expect(download(gh, asset, digest, prepare(), signal)).rejects.toMatchObject({
      code,
      message: code,
    })
  }
})

test("R17-AC3 전송 후 같은 크기의 변조·열린 파일 교체·하드 링크를 검출하고 다른 파일을 지우지 않는다", async () => {
  for (const change of ["content", "identity", "link"]) {
    const path = staging()
    let sent = false
    transport(
      new Response(
        new ReadableStream(
          {
            pull(controller) {
              if (!sent) {
                sent = true
                controller.enqueue(Buffer.from("abc"))
                return
              }
              if (change === "content") writeFileSync(path, "xyz")
              if (change === "identity") {
                renameSync(path, `${path}.moved`)
                writeFileSync(path, "abc")
              }
              if (change === "link") linkSync(path, `${path}.extra`)
              controller.close()
            },
          },
          { highWaterMark: 0 },
        ),
      ),
    )
    await expect(download(gh, asset, digest, prepare(path), signal)).rejects.toMatchObject({
      code: "conflict",
    })
    expect(readFileSync(path, "utf8")).toBe(change === "content" ? "xyz" : "abc")
  }
})
