import { z } from "zod"
import { entry } from "../protection/types"

const { sha256 } = entry.shape
const identity = entry.shape.identity.regex(/^(0|[1-9]\d*):[1-9]\d*$/)
const roles = ["default", "smol", "slow", "plan", "advisor"] as const
const phases = ["pending", "ready", "prepared", "detached", "published"] as const

export const roleIntent = z
  .strictObject({
    id: z.uuid(),
    createdAt: z.int().positive(),
    scope: z.literal("project"),
    role: z.enum(roles),
    phase: z.enum(phases),
    projectId: z.uuid(),
    projectRevision: z.int().positive(),
    trustedIdentity: identity,
    workspaceId: z.uuid(),
    sessionId: z.uuid(),
    generation: z.uuid(),
    home: identity,
    cwd: identity,
    agent: identity,
    project: identity,
    originalId: identity,
    originalHash: sha256,
    acceptedHash: sha256,
    otherId: identity,
    otherHash: sha256,
    profileHash: sha256,
    modelsHash: sha256,
    stagedId: identity.nullable(),
    completion: z.enum(["accepted", "held-kept"]).nullable(),
    done: z.literal([0, 1]),
    verifiedHash: sha256.nullable(),
  })
  .refine((row) => {
    if ((row.phase === "pending") !== (row.stagedId === null) || row.stagedId === row.originalId)
      return false
    return row.completion === null
      ? row.done === 0 && row.verifiedHash === null
      : row.phase === "published" &&
          row.done === 1 &&
          !!row.verifiedHash &&
          row.verifiedHash !== row.profileHash
  })
export type RoleIntent = z.infer<typeof roleIntent>

function uuid(column: string) {
  return `CHECK (${column} GLOB '????????-????-4???-[89ab]???-????????????'
    AND length(replace(${column},'-',''))=32
    AND replace(${column},'-','') NOT GLOB '*[^0-9a-f]*')`
}

function digest(column: string) {
  return `CHECK (length(${column})=64 AND ${column} NOT GLOB '*[^0-9a-f]*')`
}

function fileId(column: string) {
  return `CHECK (${column} GLOB '[0-9]*:[1-9]*' AND ${column} NOT GLOB '*[^0-9:]*'
    AND ${column} NOT GLOB '*:*:*' AND ${column} NOT GLOB '0[0-9]*')`
}

// 합성 DB에서만 사용한다. 전역 설정은 대조용이며 예약 키에 포함하지 않는다.
export const roleLedger = `CREATE TABLE roleIntents (
  id TEXT PRIMARY KEY ${uuid("id")},
  createdAt INTEGER NOT NULL CHECK (createdAt > 0),
  scope TEXT NOT NULL CHECK (scope='project'),
  role TEXT NOT NULL CHECK (role IN ('${roles.join("','")}')),
  phase TEXT NOT NULL CHECK (phase IN ('${phases.join("','")}')),
  projectId TEXT NOT NULL REFERENCES projects(id),
  projectRevision INTEGER NOT NULL CHECK (projectRevision > 0),
  trustedIdentity TEXT NOT NULL ${fileId("trustedIdentity")},
  workspaceId TEXT NOT NULL REFERENCES workspaces(id),
  sessionId TEXT NOT NULL REFERENCES sessions(id),
  generation TEXT NOT NULL ${uuid("generation")},
  home TEXT NOT NULL ${fileId("home")},
  cwd TEXT NOT NULL ${fileId("cwd")},
  agent TEXT NOT NULL ${fileId("agent")},
  project TEXT NOT NULL ${fileId("project")},
  originalId TEXT NOT NULL ${fileId("originalId")},
  originalHash TEXT NOT NULL ${digest("originalHash")},
  acceptedHash TEXT NOT NULL ${digest("acceptedHash")},
  otherId TEXT NOT NULL ${fileId("otherId")},
  otherHash TEXT NOT NULL ${digest("otherHash")},
  profileHash TEXT NOT NULL ${digest("profileHash")},
  modelsHash TEXT NOT NULL ${digest("modelsHash")},
  stagedId TEXT ${fileId("stagedId")},
  completion TEXT,
  done INTEGER NOT NULL DEFAULT 0,
  verifiedHash TEXT ${digest("verifiedHash")},
  CHECK ((phase='pending') = (stagedId IS NULL) AND stagedId IS NOT originalId),
  CHECK ((completion IS NULL AND done=0 AND verifiedHash IS NULL) OR
    (completion IS NOT NULL AND completion IN ('accepted','held-kept') AND phase='published'
     AND done=1 AND verifiedHash IS NOT NULL AND verifiedHash<>profileHash))
) STRICT;
CREATE UNIQUE INDEX reservedRoleTarget ON roleIntents(project) WHERE completion IS NOT 'accepted';`
