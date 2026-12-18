import { FilePenLine } from "lucide-react"
import { useState } from "react"
import type { FileTarget } from "../shared/files"
import { explanations, failure, value } from "./useSessions"

type Snapshot = { names: string[]; hidden: number; at: Date; inspectionId?: string }
type Result = Snapshot | "busy" | "cancelled" | { error: string } | undefined

function snapshotOf(result: Result) {
  return typeof result === "object" && "names" in result ? result : undefined
}

type Project = {
  target?: FileTarget
  project?: string
  worktree: boolean
  openSkill?: (name: string, inspectionId: string) => void
}

export function ProjectSkills({
  ko,
  connected,
  ...project
}: Project & { ko: boolean; connected: boolean }) {
  const local = useState<Result>()
  const profile = useState<Result>()
  return (
    <>
      <SkillFolders ko={ko} {...project} state={local} other={snapshotOf(profile[0])} />
      <SkillFolders ko={ko} connected={connected} state={profile} other={snapshotOf(local[0])} />
    </>
  )
}

function SkillFolders(
  props: {
    ko: boolean
    state: [Result, (next: Result) => void]
    other?: Snapshot
  } & (Project | { connected: boolean }),
) {
  const { ko } = props
  const profile = "connected" in props
  const openLabel = ko ? "편집기에서 열기" : "Open in editor"
  const target = profile ? props.connected && "profile" : props.target
  const [result, setResult] = props.state
  const [query, setQuery] = useState("")
  const snapshot = snapshotOf(result)
  const inspectionId = snapshot?.inspectionId
  const error = typeof result === "object" && "error" in result ? result.error : undefined
  const search = query.trim().toLowerCase()
  const names = search ? snapshot?.names.filter((n) => n.includes(search)) : snapshot?.names
  const label = profile
    ? ko
      ? "프로필 Skill 이름 필터"
      : "Filter profile Skill names"
    : ko
      ? "Skill 이름 필터"
      : "Filter Skill names"
  const title = profile
    ? ko
      ? "사용자 프로필"
      : "User profile"
    : ko
      ? "현재 프로젝트"
      : "Current project"
  const action = snapshot
    ? profile
      ? ["프로필 다시 확인", "Inspect profile again"]
      : ["다시 확인", "Inspect again"]
    : error
      ? profile
        ? ["프로필 다시 시도", "Retry profile inspection"]
        : ["다시 시도", "Try again"]
      : profile
        ? ["프로필 확인", "Inspect profile"]
        : ["파일 확인", "Inspect files"]
  async function inspect() {
    if (!target || result === "busy") return
    setResult("busy")
    setQuery("")
    try {
      const files = window.desktop.files
      const folders = await value(
        target === "profile" ? files.profileSkills({}) : files.skills(target),
      )
      setResult({ ...folders, at: new Date() })
    } catch (reason) {
      const code = failure(reason)
      if (code === "cancelled") {
        setResult("cancelled")
        return
      }
      if (profile) {
        const message: [string, string] =
          code === "stale"
            ? [
                "설치본이나 폴더가 바뀌었습니다. 경로를 다시 확인하세요.",
                "The installation or folder changed. Check the paths again.",
              ]
            : code === "disconnected"
              ? ["OMP 준비에서 다시 연결하세요.", "Reconnect in Set up OMP."]
              : [
                  "프로필을 확인하지 못했습니다. OMP 연결과 폴더 구성·접근 권한을 확인한 뒤 다시 시도하세요.",
                  "Could not inspect the profile. Check the OMP connection, folders and permissions, then try again.",
                ]
        setResult({ error: message[ko ? 0 : 1] })
        return
      }
      setResult({
        error:
          code === "unsupported"
            ? ko
              ? "폴더 항목 수나 문서 크기가 확인 한도를 넘었습니다."
              : "Too many entries or Skill files too large to inspect."
            : code === "denied" || code === "stale" || code === "profile"
              ? explanations[code][ko ? 0 : 1]
              : ko
                ? "목록을 확인하지 못했습니다. 폴더 구성을 확인한 뒤 다시 시도하세요."
                : "Could not inspect Skills. Check the folder structure and try again.",
      })
    }
  }
  return (
    <section className="min-w-0 wrap-anywhere break-keep" aria-label={title}>
      <div className="actions justify-between">
        <h2>
          {!profile && props.project ? (
            <>
              <bdi>{props.project}</bdi> · {props.worktree ? "Worktree" : "Local"}
            </>
          ) : (
            title
          )}
        </h2>
        <button
          type="button"
          className={snapshot || profile ? "secondary" : "primary"}
          disabled={!target}
          aria-disabled={result === "busy"}
          aria-haspopup={profile ? "dialog" : undefined}
          onClick={inspect}
        >
          {action[ko ? 0 : 1]}
        </button>
      </div>
      {!target ? (
        <p className="hint mt-1">
          {profile
            ? ko
              ? "OMP 준비에서 먼저 연결해 주세요."
              : "Connect first in Set up OMP."
            : ko
              ? "신뢰한 프로젝트를 열어 주세요."
              : "Open a trusted project first."}
        </p>
      ) : (
        <>
          <p className="hint mt-1">
            {profile ? "~\\.agents\\skills" : ".agents/skills"}
            {ko
              ? " 바로 아래 SKILL.md가 있는 폴더만 확인합니다. 폴더명은 Skill 이름과 다를 수 있고 활성·적용 여부는 알 수 없습니다."
              : " — only direct folders with SKILL.md. Folder names can differ from Skill names. This does not show whether Skills are active or applied."}
          </p>
          {result === "cancelled" && (
            <p role="status" className="hint mt-2">
              {explanations.cancelled[ko ? 0 : 1]}
            </p>
          )}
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
                  aria-label={
                    profile
                      ? ko
                        ? "프로필 Skill 폴더"
                        : "Profile Skill folders"
                      : ko
                        ? "Skill 폴더"
                        : "Skill folders"
                  }
                >
                  {names.map((n) => (
                    <li key={n} className="flex items-center justify-between gap-2 py-2">
                      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                        <bdi className="min-w-0">{n}</bdi>
                        {props.other?.names.includes(n) && (
                          <span className="hint">
                            {profile
                              ? ko
                                ? "프로젝트에도 있음"
                                : "Also in project"
                              : ko
                                ? "프로필에도 있음"
                                : "Also in profile"}
                          </span>
                        )}
                      </div>
                      {!profile && inspectionId && (
                        <button
                          className="icon-button shrink-0"
                          type="button"
                          title={openLabel}
                          aria-label={`${openLabel}: ${n}`}
                          disabled={!props.openSkill}
                          onClick={() => props.openSkill?.(n, inspectionId)}
                        >
                          <FilePenLine aria-hidden="true" />
                        </button>
                      )}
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
          {profile ? (
            <p className="hint mt-3">
              {ko
                ? ".agent/skills, .omp/agent/skills, 플러그인과 관리형 Skill은 제외합니다."
                : "Excludes .agent/skills, .omp/agent/skills, plugins and managed Skills."}
            </p>
          ) : (
            <details className="hint mt-3">
              <summary>{ko ? "확인 범위" : "Inspection scope"}</summary>
              <p className="mt-1">
                {ko
                  ? "상위 폴더, 사용자 프로필, 다른 도구, 플러그인, 사용자 지정 경로와 관리형 설치는 제외합니다."
                  : "Excludes parent folders, user profiles, other tools, plugins, custom paths and managed installations."}
              </p>
            </details>
          )}
        </>
      )}
    </section>
  )
}
