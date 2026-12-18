import { useState } from "react"
import type { FileTarget } from "../shared/files"
import { explanations, failure, value } from "./useSessions"

type Snapshot = { names: string[]; hidden: number; at: Date }

export function ProjectSkills({
  ko,
  target,
  project,
  worktree,
}: {
  ko: boolean
  target?: FileTarget
  project?: string
  worktree: boolean
}) {
  const [result, setResult] = useState<Snapshot | "busy" | { error: string }>()
  const [query, setQuery] = useState("")
  const snapshot = typeof result === "object" && "names" in result ? result : undefined
  const error = typeof result === "object" && "error" in result ? result.error : undefined
  const search = query.trim().toLowerCase()
  const names = search ? snapshot?.names.filter((n) => n.includes(search)) : snapshot?.names
  const label = ko ? "Skill 이름 필터" : "Filter Skill names"
  async function inspect() {
    if (!target || result === "busy") return
    setResult("busy")
    setQuery("")
    try {
      const folders = await value(window.desktop.files.skills(target))
      setResult({ ...folders, at: new Date() })
    } catch (reason) {
      const code = failure(reason)
      setResult({
        error:
          code === "unsupported"
            ? ko
              ? "폴더 항목 수나 문서 크기가 확인 한도를 넘었습니다."
              : "Too many entries or Skill files too large to inspect."
            : code === "denied" || code === "stale"
              ? explanations[code][ko ? 0 : 1]
              : ko
                ? "목록을 확인하지 못했습니다. 폴더 구성을 확인한 뒤 다시 시도하세요."
                : "Could not inspect Skills. Check the folder structure and try again.",
      })
    }
  }
  return (
    <div className="min-w-0 wrap-anywhere break-keep">
      <div className="actions justify-between">
        <h2>
          {project ? (
            <>
              <bdi>{project}</bdi> · {worktree ? "Worktree" : "Local"}
            </>
          ) : ko ? (
            "현재 프로젝트"
          ) : (
            "Current project"
          )}
        </h2>
        <button
          type="button"
          className={snapshot ? "secondary" : "primary"}
          disabled={!target}
          aria-disabled={result === "busy"}
          onClick={inspect}
        >
          {snapshot
            ? ko
              ? "다시 확인"
              : "Inspect again"
            : error
              ? ko
                ? "다시 시도"
                : "Try again"
              : ko
                ? "파일 확인"
                : "Inspect files"}
        </button>
      </div>
      {!target ? (
        <p className="hint mt-1">
          {ko ? "신뢰한 프로젝트를 열어 주세요." : "Open a trusted project first."}
        </p>
      ) : (
        <>
          <p className="hint mt-1">
            {ko
              ? ".agents/skills 바로 아래에서 SKILL.md가 있는 폴더를 확인합니다. OMP 적용 여부는 알 수 없습니다."
              : "Folders under .agents/skills containing SKILL.md. This does not confirm OMP uses them."}
          </p>
          {error && (
            <p role="alert" className="feedback mt-2">
              {error}
            </p>
          )}
          {result === "busy" && (
            <p role="status" className="hint mt-3">
              {ko ? "파일 확인 중…" : "Inspecting files…"}
            </p>
          )}
          {snapshot && names && (
            <>
              <div className="setting-row mt-2">
                <p className="hint" role="status">
                  {ko ? "확인 " : "Checked "}
                  <time dateTime={snapshot.at.toISOString()}>
                    {snapshot.at.toLocaleString(ko ? "ko-KR" : "en-US", {
                      dateStyle: "short",
                      timeStyle: "medium",
                    })}
                  </time>
                  {snapshot.hidden > 0 &&
                    (ko
                      ? ` · 이름 제외 ${snapshot.hidden}개`
                      : ` · Names omitted: ${snapshot.hidden}`)}
                </p>
                {snapshot.names.length > 0 && (
                  <input
                    type="search"
                    className="min-w-0 max-w-full"
                    aria-label={label}
                    placeholder={label}
                    value={query}
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(e) => setQuery(e.target.value)}
                  />
                )}
              </div>
              {names.length ? (
                <ul
                  className="divide-y divide-(--line)"
                  aria-label={ko ? "Skill 폴더" : "Skill folders"}
                >
                  {names.map((n) => (
                    <li key={n} className="py-2">
                      <bdi>{n}</bdi>
                    </li>
                  ))}
                </ul>
              ) : (
                <p role="status" className="hint py-2">
                  {search
                    ? ko
                      ? "일치하는 이름이 없습니다."
                      : "No matching names."
                    : snapshot.hidden
                      ? ko
                        ? "표시할 수 있는 이름이 없습니다."
                        : "No names can be displayed."
                      : ko
                        ? "Skill 문서가 없습니다."
                        : "No Skill files found."}
                </p>
              )}
            </>
          )}
          <details className="hint mt-3">
            <summary>{ko ? "확인 범위" : "Inspection scope"}</summary>
            <p className="mt-1">
              {ko
                ? "상위 폴더, 사용자 프로필, 다른 도구, 플러그인, 사용자 지정 경로와 관리형 설치는 제외합니다."
                : "Excludes parent folders, user profiles, other tools, plugins, custom paths and managed installations."}
            </p>
          </details>
        </>
      )}
    </div>
  )
}
